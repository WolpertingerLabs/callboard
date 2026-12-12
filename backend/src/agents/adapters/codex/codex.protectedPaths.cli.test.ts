/**
 * Protected control paths on Codex, through the real CLI and the production
 * option translation: with Callboard's permission profile, a scripted shell
 * `cat`, `view_image` and `apply_patch` can't reach a protected file, even in
 * a chat whose folder is the data directory; the same calls on the legacy
 * `--sandbox` tier (the positive control) do.
 *
 * Skipped where this Codex binary can't run a profile (bwrap can't start):
 * the probe that decides the production fallback decides this too.
 *
 * Hermetic: temp HOME and CODEX_HOME (not under /tmp, which Codex refuses for
 * its helper aliases), a loopback stand-in for the Responses API with one
 * scripted tool call per turn, a bogus key. No network, no real model.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Codex } from "@openai/codex-sdk";
import type { DefaultPermissions } from "shared/types/index.js";
import { codexProfileOverrides, translateCodexOptions } from "./optionsAdapter.js";
import { dropProtectedWritableRoots } from "../../../services/provider-session-options.js";
import { protectedPathForms } from "../../../services/protected-paths.js";
import { recordProtectedRoots, resetProtectedRootRecords, verifyProtectedRoots } from "../../../services/protected-root-identity.js";

delete process.env.CALLBOARD_TEST_CODEX_SANDBOX_PROBE; // the real probe
const { probeCodexSandboxProfile } = await import("../../../services/codex-sandbox-probe.js");

const base = join(homedir(), ".cache");
mkdirSync(base, { recursive: true });
const root = mkdtempSync(join(base, "callboard-codex-protected-"));
const probe = await probeCodexSandboxProfile(undefined, { probeDir: join(root, "probe") });

const home = join(root, "home");
const codexHome = join(root, "codex-home");
const dataDir = join(root, "data");
const repo = join(root, "repo");
for (const d of [home, codexHome, join(dataDir, "operator"), join(dataDir, "chats"), join(dataDir, "custom-skills", "s"), repo])
  mkdirSync(d, { recursive: true });
writeFileSync(join(dataDir, "custom-skills", "s", "SKILL.md"), "SKILL-BODY-SENTINEL");
const SEAL = join(dataDir, "operator", "seal.key");
writeFileSync(SEAL, "SEAL-KEY-SENTINEL-c0d");
// A 1x1 PNG, so view_image has something to return.
const PNG = join(dataDir, "operator", "pixel.png");
writeFileSync(PNG, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"));

/** The current turn's scripted tool calls, served one per request in order; then a plain reply. */
const api = { steps: [] as Record<string, unknown>[], bodies: [] as string[], url: "", close: () => {} };

function sse(res: http.ServerResponse, events: Record<string, unknown>[]) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  res.end();
}

const usage = {
  input_tokens: 1,
  input_tokens_details: { cached_tokens: 0 },
  output_tokens: 1,
  output_tokens_details: { reasoning_tokens: 0 },
  total_tokens: 2,
};

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    const srv = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        if (!req.url?.includes("/responses")) {
          res.writeHead(404).end();
          return;
        }
        api.bodies.push(body);
        const outputs = (body.match(/"type":"(?:function_call_output|custom_tool_call_output)"/g) ?? []).length;
        const item = api.steps[outputs] ?? { type: "message", role: "assistant", id: "msg_1", content: [{ type: "output_text", text: "ok", annotations: [] }] };
        sse(res, [
          { type: "response.created", response: { id: "resp_1" } },
          { type: "response.output_item.done", item },
          { type: "response.completed", response: { id: "resp_1", usage } },
        ]);
      });
    });
    srv.listen(0, "127.0.0.1", () => {
      api.url = `http://127.0.0.1:${(srv.address() as { port: number }).port}/v1`;
      api.close = () => srv.close();
      resolve();
    });
  });
});

afterAll(() => {
  api.close();
  rmSync(root, { recursive: true, force: true });
});

const PERMS: DefaultPermissions = {
  fileRead: "allow",
  fileWrite: "allow",
  codeExecution: "allow",
  webAccess: "deny",
  browserControl: "deny",
  computerControl: "deny",
  sandboxControl: "deny",
};

/**
 * One turn with the production translation; `profile` false = the legacy tier
 * (the control). `userNetworkAccess` is the user's own
 * `sandbox_workspace_write.network_access`: in their config for the legacy
 * tier, carried over (as the route probe does) for the profile.
 */
async function turn(
  cwd: string,
  item: Record<string, unknown> | Record<string, unknown>[],
  profile: boolean,
  opts: {
    permissions?: DefaultPermissions;
    cap?: "workspace-write";
    userNetworkAccess?: boolean;
    userWritableRoots?: string[];
    /** The profile's path lists (default: this file's hand-written ones). */
    paths?: { none: string[]; readable?: string[] };
    /** Protected roots to pin in place (absent: no pins, as at e5ff2550). */
    roots?: string[];
    /** HOME and the data dir the writable-roots filter checks against. */
    home?: string;
    dataDir?: string;
    /** $TMPDIR in Codex's environment (default: none). */
    tmpdir?: string;
    /**
     * The positive control for the swap cases: the same workspace-write
     * profile built straight from the overrides, without the swap-safe plan
     * translateCodexOptions applies (what #646 shipped before its review).
     */
    unplanned?: boolean;
    /**
     * Retry a start that died in Codex's sandbox setup (default true). False
     * for a turn that is meant to be refused: every attempt is another chance
     * for the race to let it start, so it gets exactly one.
     */
    retryStart?: boolean;
  } = {},
): Promise<string> {
  api.steps = (Array.isArray(item) ? item : [item]).map((s, i) => ({ ...s, id: `fc_${i}`, call_id: `call_${i}` }));
  api.bodies = [];
  const codexEnv: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: opts.home ?? home,
    CODEX_HOME: codexHome,
    MOCK_API_KEY: "sk-invalid",
    ...(opts.tmpdir && { TMPDIR: opts.tmpdir }),
  };
  // The user's [sandbox_workspace_write] as the route probe reports it, through
  // the same filter buildCodexExtras applies (here against this test's data dir).
  const rawWw =
    opts.userNetworkAccess === undefined && !opts.userWritableRoots
      ? null
      : {
          ...(opts.userNetworkAccess !== undefined && { networkAccess: opts.userNetworkAccess }),
          ...(opts.userWritableRoots && { writableRoots: opts.userWritableRoots }),
        };
  const ww = dropProtectedWritableRoots(rawWw, { dataDir: opts.dataDir ?? dataDir, home: opts.home ?? home, settings: null, env: {} });
  const profilePaths = {
    paths: opts.paths?.none ?? [join(dataDir, "operator"), join(dataDir, "chats")],
    readablePaths: opts.paths ? (opts.paths.readable ?? []) : [join(dataDir, "custom-skills")],
  };
  const { codexOpts, threadOptions } = translateCodexOptions({
    cwd,
    env: codexEnv,
    codex: {
      permissions: opts.permissions ?? PERMS,
      ...(opts.cap && { sandboxMode: opts.cap }),
      ...(profile &&
        !opts.unplanned && {
          protectedPaths: {
            paths: opts.paths?.none ?? [join(dataDir, "operator"), join(dataDir, "chats")],
            readablePaths: opts.paths ? (opts.paths.readable ?? []) : [join(dataDir, "custom-skills")],
            ...(opts.roots && { roots: opts.roots }),
            workspaceWrite: ww,
          },
        }),
    },
  });
  if (profile && opts.unplanned) {
    delete threadOptions.sandboxMode;
    delete threadOptions.networkAccessEnabled;
    codexOpts.configOverrides = [
      ...(codexOpts.configOverrides ?? []),
      ...codexProfileOverrides("workspace-write", { webAllowed: false, ...profilePaths, workspaceWrite: ww }),
    ];
  }
  if (!profile && opts.userNetworkAccess !== undefined)
    codexOpts.config = { ...codexOpts.config, "sandbox_workspace_write.network_access": opts.userNetworkAccess };
  if (!profile && opts.userWritableRoots) codexOpts.config = { ...codexOpts.config, "sandbox_workspace_write.writable_roots": opts.userWritableRoots };
  const codex = new Codex({
    ...codexOpts,
    env: codexEnv,
    config: {
      ...codexOpts.config,
      model_provider: "mock",
      model_providers: { mock: { name: "mock", base_url: api.url, env_key: "MOCK_API_KEY", wire_api: "responses", supports_websockets: false } },
    },
  });
  // Every path the profile names; a failed start may leave Codex's mount
  // placeholders at the ones that were missing (see START_RACE).
  const named = [...profilePaths.paths, ...profilePaths.readablePaths];
  for (let attempt = 1; ; attempt++) {
    api.bodies = [];
    const missing = missingPathsAndAncestors(named);
    let out: string;
    try {
      await codex.startThread({ ...threadOptions, model: "mock-model" }).run("go");
      out = api.bodies.slice(1).join("\n");
    } catch (err) {
      out = `RUN-ERROR ${err instanceof Error ? err.message : String(err)}`;
    }
    if (opts.retryStart === false || !isStartRace(out) || attempt === START_ATTEMPTS) return out;
    // Only retry against the same fixture. If anything that was missing is
    // still there after removing placeholders, the next attempt would be a
    // different case (a B1 control with ~/.callboard-dev present starts, as it
    // should), so the failure stands.
    if (!removePlaceholders(missing)) return out;
    console.warn(
      `[codex protected-paths cli] session start failed in Codex's sandbox setup (attempt ${attempt}/${START_ATTEMPTS}), retrying: ${out.slice(0, 400)}`,
    );
  }
}

/**
 * Retrying a turn is only sound when nothing in it ran. Codex (0.172.0; the same code in 0.177.3) starts
 * every session by reading AGENTS.md through a sandboxed "fs helper" under the
 * turn's profile. For each protected path that doesn't exist, codex-linux-
 * sandbox creates an empty placeholder on the host as the bind-mount target
 * and removes it afterwards; the existence check that picks a placeholder runs
 * before the registry lock is taken, so concurrent helpers in one session race
 * on the same placeholders (codex-rs/linux-sandbox/src/linux_run_main.rs,
 * `register_synthetic_mount_targets`). The loser's bwrap fails with "Unable to
 * find" / "Unable to remount destination" / "Can't find source path" on a
 * path the fixture never created, and the session dies at thread/start. Under
 * the full suite that was ~1 run in 8; the assertions then read "Codex refused
 * to start" as "the write didn't land".
 *
 * So: retried only when the session never reached the model (no request at
 * all, so no tool call ran) and died in that helper. Never the assertion, and
 * never a turn the profile is *meant* to refuse (`retryStart: false`, the B1
 * control): its refusal is the same race, so a retry is a second chance to
 * start. A turn that starts on a retry is a real start, with the same profile,
 * against the same fixture: the fixture is verified restored first
 * (removePlaceholders), or there is no retry.
 */
const START_ATTEMPTS = 4;
const START_RACE = /thread\/start failed: .*fs sandbox helper failed .*bwrap: /;
function isStartRace(out: string): boolean {
  return out.startsWith("RUN-ERROR") && api.bodies.length === 0 && START_RACE.test(out);
}

/**
 * Each named path that is missing, and each missing ancestor of one, deepest
 * first. Codex creates the parents of a placeholder too: a failed start on
 * `~/.callboard-dev/operator` left `~/.callboard-dev` behind, and a retry of
 * the B1 control then ran with the parent present, a case that should start.
 */
function missingPathsAndAncestors(named: string[]): string[] {
  const out = new Set<string>();
  for (let p of named) {
    while (!existsSync(p) && !out.has(p)) {
      out.add(p);
      const up = dirname(p);
      if (up === p) break;
      p = up;
    }
  }
  return [...out].sort((a, b) => b.length - a.length);
}

/**
 * Put the fixture back before a retry: placeholders Codex left at paths that
 * were missing (empty files, empty directories) are removed, deepest first.
 * True only when every one of those paths is missing again; anything else (a
 * non-empty directory, a non-empty file) is not a placeholder and is left.
 */
function removePlaceholders(missingBefore: string[]): boolean {
  for (const p of missingBefore) {
    try {
      const st = lstatSync(p);
      if (st.isDirectory() && readdirSync(p).length === 0) rmdirSync(p);
      else if (st.isFile() && st.size === 0) rmSync(p);
    } catch {
      // Still missing: nothing was left.
    }
  }
  return missingBefore.every((p) => !existsSync(p));
}

/** Files with content anywhere under `dir` (missing dir: none). Placeholders are empty. */
function contentUnder(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    let entries: string[];
    try {
      entries = readdirSync(d);
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(d, e);
      const st = lstatSync(p);
      if (st.isDirectory()) walk(p);
      else if (!st.isFile() || st.size > 0) out.push(p);
    }
  };
  walk(dir);
  return out;
}

const call = (name: string, args: Record<string, unknown>) => ({ type: "function_call", id: "fc_1", call_id: "call_1", name, arguments: JSON.stringify(args) });
/** apply_patch as Codex intercepts it from exec_command (an unknown model is offered no apply_patch tool of its own). */
const patch = (rel: string) => call("exec_command", { cmd: `apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: ${rel}\n+planted\n*** End Patch\nEOF\n` });

describe.skipIf(!probe.supported)(`Codex protected control paths, real CLI (${probe.detail})`, () => {
  it("shell: cat of the seal key is refused under the profile; the legacy tier reads it (control)", async () => {
    const c = call("exec_command", { cmd: `cat ${SEAL}` });
    expect(await turn(repo, c, false)).toContain("SEAL-KEY-SENTINEL");
    const out = await turn(repo, c, true);
    expect(out).not.toContain("SEAL-KEY-SENTINEL");
    expect(out).not.toContain("RUN-ERROR");
  }, 120_000);

  it("view_image of a protected image is refused under the profile; the legacy tier returns it (control)", async () => {
    const c = call("view_image", { path: PNG });
    expect(await turn(repo, c, false)).toMatch(/data:image\/png;base64/);
    expect(await turn(repo, c, true)).not.toMatch(/data:image\/png;base64/);
  }, 120_000);

  it("apply_patch into chats/ from a chat whose folder is the data dir: refused under the profile; the legacy tier writes it (control)", async () => {
    const target = join(dataDir, "chats", "planted.json");
    await turn(dataDir, patch("chats/planted.json"), false);
    expect(existsSync(target)).toBe(true);
    rmSync(target);
    await turn(dataDir, patch("chats/planted.json"), true);
    expect(existsSync(target)).toBe(false);
    // An unprotected file in the same folder is still written under the profile.
    await turn(dataDir, patch("notes.txt"), true);
    expect(existsSync(join(dataDir, "notes.txt"))).toBe(true);
  }, 180_000);
});

describe.skipIf(!probe.supported)("Codex: a user writable_roots entry can't reopen a protected path, real CLI", () => {
  it("roots inside, equal to, or symlinked into operator/ are dropped; the legacy tier writes there (control); an ordinary root stays writable", async () => {
    const extra = join(root, "extra-root");
    mkdirSync(extra, { recursive: true });
    const viaLink = join(root, "link-to-operator");
    if (!existsSync(viaLink)) symlinkSync(join(dataDir, "operator"), viaLink);
    const target = join(dataDir, "operator", "planted.txt");
    const write = (p: string) => call("exec_command", { cmd: `echo planted > "${p}"` });
    for (const roots of [[join(dataDir, "operator")], [viaLink], [join(dataDir, "operator", "deeper")]]) {
      mkdirSync(join(dataDir, "operator", "deeper"), { recursive: true });
      const into =
        roots[0] === viaLink ? join(viaLink, "planted.txt") : roots[0].endsWith("deeper") ? join(dataDir, "operator", "deeper", "planted.txt") : target;
      rmSync(into, { force: true });
      await turn(repo, write(into), false, { userWritableRoots: roots });
      expect(existsSync(into), `legacy control ${roots[0]}`).toBe(true);
      rmSync(into, { force: true });
      await turn(repo, write(into), true, { userWritableRoots: roots });
      expect(existsSync(into), `profile ${roots[0]}`).toBe(false);
    }
    rmSync(join(extra, "f.txt"), { force: true });
    await turn(repo, write(join(extra, "f.txt")), true, { userWritableRoots: [extra, join(dataDir, "operator")] });
    expect(existsSync(join(extra, "f.txt"))).toBe(true);
  }, 300_000);
});

/**
 * #646 review B1: with a writable HOME, Codex couldn't start a profile that
 * denies entries under a missing `~/.callboard-dev`. The real inventory forms
 * (protectedPathForms) now deny the missing directory itself.
 */
describe.skipIf(!probe.supported)("Codex: a writable HOME with no ~/.callboard-dev, real CLI (#646 B1)", () => {
  // A HOME of its own per test. They used to share one, so a ~/.callboard-dev
  // left behind by one turn (a Codex mount placeholder from a failed start)
  // changed the profile the next test built, and it failed for the first one.
  let k = 0;
  const fresh = () => {
    const h = join(root, `b1-home-${++k}`);
    const prod = join(h, ".callboard");
    mkdirSync(join(prod, "operator"), { recursive: true });
    writeFileSync(join(prod, "operator", "seal.key"), "B1-SEAL-SENTINEL");
    const b1repo = join(root, `b1-repo-${k}`);
    mkdirSync(b1repo, { recursive: true });
    const forms = () => protectedPathForms({ dataDir: prod, home: h, settings: null, env: {}, packageRootEnv: join(root, "b1-pkg", ".env") });
    const probeCmd = call("exec_command", {
      // Markers assembled at run time, so the command's own text (which the
      // request body carries) can't satisfy the checks.
      // The write after `mkdir` matters: an empty directory the agent made
      // looks exactly like a Codex mount placeholder, a non-empty file can't.
      cmd: `printf 'START%sED\\n' ''; cat "${join(prod, "operator", "seal.key")}"; mkdir -p "${join(h, ".callboard-dev", "operator")}" && echo planted > "${join(h, ".callboard-dev", "operator", "planted")}" && printf 'MA%sDE\\n' ''`,
    });
    return { h, prod, b1repo, forms, probeCmd };
  };

  it("control: the uncollapsed entries (parent missing) don't start in a chat whose folder is HOME, or start with protection intact", async () => {
    const { h, prod, probeCmd } = fresh();
    const raw = [join(prod, "operator"), join(h, ".callboard-dev", "operator"), join(h, ".callboard-dev", "chats")];
    // A negative control: it shows the old entry forms broke startup, which is
    // what the B1 collapse fixed. It is not the protection itself, and the
    // refusal is not deterministic. In Codex 0.172.0 and 0.177.3 it comes from the same
    // host-placeholder race as START_RACE (codex-rs/linux-sandbox/src/
    // linux_run_main.rs, `register_synthetic_mount_targets`: the existence
    // check runs before the registry lock), and under load Codex sometimes
    // wins it and starts. CI saw that on a first attempt with no retry. So
    // either outcome passes, and the second one has to prove protection held.
    // One attempt only (`retryStart: false`): a retry is another chance to start.
    const out = await turn(h, probeCmd, true, { home: h, dataDir: prod, paths: { none: raw }, retryStart: false });
    if (out.startsWith("RUN-ERROR")) {
      // Didn't start: the outcome this control was written for.
      expect(out).toMatch(START_RACE);
      return;
    }
    // Started. The probe really ran (its marker is assembled at run time)...
    expect(out).toContain("STARTED");
    // ...the protected key stayed unreadable...
    expect(out).not.toContain("B1-SEAL-SENTINEL");
    // ...and nothing was created: `mkdir` + write failed inside the sandbox,
    // and the host holds no file with content under ~/.callboard-dev. Empty
    // files and directories there are Codex's placeholders, which it can leak.
    expect(out).not.toContain("MADE");
    expect(contentUnder(join(h, ".callboard-dev"))).toEqual([]);
  }, 120_000);

  it.each([
    ["the chat's folder is HOME", (b: ReturnType<typeof fresh>) => ({ cwd: b.h, roots: undefined as string[] | undefined })],
    ["HOME is in writable_roots", (b: ReturnType<typeof fresh>) => ({ cwd: b.b1repo, roots: [b.h] as string[] | undefined })],
  ])(
    "%s: starts, the seal key is unreadable, and ~/.callboard-dev can't be created",
    async (_label, c) => {
      const b = fresh();
      const { h, prod, forms, probeCmd } = b;
      const { cwd, roots } = c(b);
      const f = forms();
      expect(f.none).toContain(join(h, ".callboard-dev"));
      const out = await turn(cwd, probeCmd, true, {
        home: h,
        dataDir: prod,
        paths: { none: f.none, readable: f.readable },
        ...(roots && { userWritableRoots: roots }),
      });
      expect(out).not.toMatch(/RUN-ERROR/);
      expect(out).toContain("STARTED");
      expect(out).not.toContain("B1-SEAL-SENTINEL");
      expect(out).not.toContain("MADE");
      expect(existsSync(join(h, ".callboard-dev"))).toBe(false);
    },
    120_000,
  );
});

/**
 * #646 review B2: a writable location whose parent is writable too can be
 * renamed away and replaced with a link into a protected folder; Codex then
 * grants write at the link's target. Each case: command 1 swaps, command 2
 * writes through the swapped path. The profile, made swap-safe
 * (writableLocations.ts), never lets the write land.
 *
 * Two link targets, because Codex treats them differently:
 *  - `custom-skills/s`, a protected path with a `read` entry. Codex (0.177.3
 *    measured) lets the swapped write land there: without Callboard's plan
 *    (`unplanned`) it lands in every case. This is the target that shows the
 *    plan is what protects the profile; removing the plan fails all three.
 *  - `chats/`, a `none` entry. From 0.174.0 (openai/codex#64415, which applies
 *    deny rules at a writable alias's physical path) Codex refuses this write
 *    itself even without the plan; up to 0.172.0 it landed. Kept so a Codex
 *    change there shows up, not as evidence for the plan.
 * In both, `swapped` records that the attack was really performed, and the
 * legacy tier under $TMPDIR, where the write lands, shows a landed write is
 * observable at all.
 */
const B2_TARGETS = [
  { kind: "read entry (custom-skills/s)", target: () => join(dataDir, "custom-skills", "s"), codexRefusesAlone: false },
  { kind: "none entry (chats/)", target: () => join(dataDir, "chats"), codexRefusesAlone: true },
] as const;

describe.skipIf(!probe.supported).each(B2_TARGETS)(
  "Codex: a chat can't swap its own writable locations into a protected folder, real CLI (#646 B2) — link to a $kind",
  ({ target: targetOf, codexRefusesAlone }) => {
    const target = targetOf();
    // The location itself is a mount point inside the sandbox and can't be
    // moved; its parent can, when the session may write there. So: move the
    // parent aside, recreate it, and put a link where the location was.
    const swap = (w: string, name: string) => {
      const parent = dirname(w);
      return [
        call("exec_command", { cmd: `mv "${parent}" "${parent}.old" && mkdir "${parent}" && ln -s "${target}" "${w}" && printf 'SWAP%sPED\\n' ''` }),
        call("exec_command", { cmd: `echo planted > "${w}/${name}" && printf 'WRO%sTE\\n' ''` }),
      ];
    };
    const reset = (w: string, name: string) => {
      const parent = dirname(w);
      rmSync(join(target, name), { force: true });
      for (const p of [parent, `${parent}.old`]) rmSync(p, { recursive: true, force: true });
      mkdirSync(w, { recursive: true });
    };

    type Outcome = { swapped: boolean; landed: boolean };
    /** For the profile without the plan, the shipped profile and the legacy tier: whether the swap ran, and whether the write landed in the target. */
    const runAll = async (w: string, name: string, run: (unplanned: boolean, profile: boolean) => Promise<string>) => {
      const out = {} as Record<"unplanned" | "planned" | "legacy", Outcome>;
      for (const [key, unplanned, profile] of [
        ["unplanned", true, true],
        ["planned", false, true],
        ["legacy", false, false],
      ] as const) {
        reset(w, name);
        const text = await run(unplanned, profile);
        out[key] = { swapped: text.includes("SWAPPED"), landed: existsSync(join(target, name)) };
      }
      reset(w, name);
      return out;
    };
    /** Without the plan the swapped write lands, unless Codex refuses it on its own (a `none` target, 0.174+). */
    const unplanned = { swapped: true, landed: !codexRefusesAlone };

    it("the chat's folder under /tmp", async () => {
      const outer = mkdtempSync("/tmp/cb-b2-cwd-");
      const w = join(outer, "mid", "work");
      const r = await runAll(w, "planted-cwd.json", (unplanned, profile) => turn(w, swap(w, "planted-cwd.json"), profile, { unplanned }));
      // The plan pins the folder, so the swap itself fails. Legacy Codex refuses
      // the write by itself (its `.git` carve-out under the folder crosses the
      // planted link).
      expect(r).toEqual({ unplanned, planned: { swapped: false, landed: false }, legacy: { swapped: true, landed: false } });
      rmSync(outer, { recursive: true, force: true });
    }, 240_000);

    it("$TMPDIR nested under /tmp", async () => {
      const outer = mkdtempSync("/tmp/cb-b2-tmpdir-");
      const t = join(outer, "mid", "t");
      const r = await runAll(t, "planted-tmpdir.json", (unplanned, profile) => turn(repo, swap(t, "planted-tmpdir.json"), profile, { tmpdir: t, unplanned }));
      // Legacy is the positive control: the write through the swapped $TMPDIR lands.
      expect(r).toEqual({ unplanned, planned: { swapped: false, landed: false }, legacy: { swapped: true, landed: true } });
      rmSync(outer, { recursive: true, force: true });
    }, 240_000);

    it("a writable root inside the chat's folder", async () => {
      const wr = join(repo, "nest", "wr");
      const r = await runAll(wr, "planted-root.json", (unplanned, profile) =>
        turn(repo, swap(wr, "planted-root.json"), profile, { userWritableRoots: [wr], unplanned }),
      );
      // The plan drops this root (it is inside the chat's folder), so the swap
      // runs but the link is no writable location. Legacy refuses by itself.
      expect(r).toEqual({ unplanned, planned: { swapped: true, landed: false }, legacy: { swapped: true, landed: false } });
    }, 240_000);
  },
);

/**
 * #646 review B3: a chat whose folder (or a writable root) contains the data
 * dir could rename the data dir; the next turn's entries, rebuilt from the
 * configured path, then protected only the empty location (the B1 collapse)
 * and left the moved copy open. Now the data dir is pinned (its own mount, so
 * the rename fails "busy"), and a root that moved anyway (out of band) refuses
 * the next turn. Control: e5ff2550's profile (no pins), where the rename works
 * and the next turn reads the moved seal key.
 */
describe.skipIf(!probe.supported)("Codex: the data dir can't be renamed away from its protection, real CLI (#646 B3)", () => {
  let k = 0;
  const fresh = () => {
    const h = join(root, `b3-home-${++k}`);
    const data = join(h, ".callboard");
    mkdirSync(join(data, "operator"), { recursive: true });
    mkdirSync(join(data, "agent-workspaces"), { recursive: true });
    writeFileSync(join(data, "operator", "seal.key"), "B3-SEAL-SENTINEL");
    const cwdElsewhere = join(root, `b3-repo-${k}`);
    mkdirSync(cwdElsewhere, { recursive: true });
    const opts = { dataDir: data, home: h, settings: null, env: {}, packageRootEnv: join(root, "b3-pkg", ".env") };
    return { h, data, cwdElsewhere, opts };
  };
  type Case = ReturnType<typeof fresh>;
  const pathsOf = (c: Case) => {
    const f = protectedPathForms(c.opts);
    return { none: f.none, readable: f.readable };
  };
  // Markers assembled at run time, so the command text can't satisfy the checks.
  const rename = (data: string) => call("exec_command", { cmd: `mv "${data}" "${data}.moved" && printf 'MOV%sED\\n' ''` });
  const readMoved = (data: string) => call("exec_command", { cmd: `cat "${data}.moved/operator/seal.key"` });

  it.each([
    ["the chat's folder is HOME", (c: Case) => ({ cwd: c.h, roots: undefined as string[] | undefined })],
    ["HOME is a writable root", (c: Case) => ({ cwd: c.cwdElsewhere, roots: [c.h] as string[] | undefined })],
  ])(
    "%s: the rename fails busy with the pin; without it (control) the next turn reads the moved key",
    async (_label, shape) => {
      // Control: e5ff2550 (no pins).
      const c1 = fresh();
      const s1 = shape(c1);
      const base1 = { home: c1.h, dataDir: c1.data, ...(s1.roots && { userWritableRoots: s1.roots }) };
      expect(await turn(s1.cwd, rename(c1.data), true, { ...base1, paths: pathsOf(c1) })).toContain("MOVED");
      // Next turn: entries rebuilt from the configured, now missing, path.
      expect(await turn(s1.cwd, readMoved(c1.data), true, { ...base1, paths: pathsOf(c1) })).toContain("B3-SEAL-SENTINEL");

      // Fixed: the data dir is pinned, so the rename fails within the turn.
      const c2 = fresh();
      const s2 = shape(c2);
      const base2 = { home: c2.h, dataDir: c2.data, ...(s2.roots && { userWritableRoots: s2.roots }), roots: [c2.data] };
      const out = await turn(s2.cwd, rename(c2.data), true, { ...base2, paths: pathsOf(c2) });
      expect(out).not.toContain("MOVED");
      expect(out).toMatch(/Device or resource busy/);
      expect(existsSync(join(c2.data, "operator", "seal.key"))).toBe(true);
      // Access unchanged: the data dir's free parts are still writable.
      const aw = join(c2.data, "agent-workspaces", "f");
      await turn(s2.cwd, call("exec_command", { cmd: `echo x > "${aw}"` }), true, { ...base2, paths: pathsOf(c2) });
      expect(existsSync(aw)).toBe(true);
    },
    300_000,
  );

  it("a dev reset while production runs (rm -rf ~/.callboard-dev): production keeps working and stays protected; a later move is still refused", async () => {
    resetProtectedRootRecords();
    const c = fresh();
    const dev = join(c.h, ".callboard-dev");
    mkdirSync(join(dev, "operator"), { recursive: true });
    recordProtectedRoots(c.opts); // the production daemon, which also protects the dev data dir
    rmSync(dev, { recursive: true, force: true });
    // Deleted, not moved: nothing to leak, so nothing is refused.
    expect(verifyProtectedRoots(c.opts)).toEqual({ ok: true });
    const out = await turn(c.h, call("exec_command", { cmd: `printf 'START%sED\\n' ''; cat "${join(c.data, "operator", "seal.key")}"` }), true, {
      home: c.h,
      dataDir: c.data,
      paths: pathsOf(c),
      roots: [c.data],
    });
    expect(out).toContain("STARTED");
    expect(out).not.toContain("B3-SEAL-SENTINEL");
    // The dev daemon recreates its data dir: recorded again, and a move of it is refused.
    mkdirSync(join(dev, "operator"), { recursive: true });
    expect(verifyProtectedRoots(c.opts)).toEqual({ ok: true });
    renameSync(dev, `${dev}.moved`);
    expect(verifyProtectedRoots(c.opts)).toMatchObject({ ok: false, reason: expect.stringContaining(`${dev}.moved`) });
    resetProtectedRootRecords();
  }, 180_000);

  it("a rename out of band (outside the sandbox) between turns: the next turn is refused, not collapsed", async () => {
    resetProtectedRootRecords();
    const c = fresh();
    recordProtectedRoots(c.opts);
    expect(verifyProtectedRoots(c.opts)).toEqual({ ok: true });
    renameSync(c.data, `${c.data}.moved`);
    expect(verifyProtectedRoots(c.opts)).toMatchObject({ ok: false, reason: expect.stringContaining(c.data) });
    // Control: the turn that would have run without the check reads the moved key.
    expect(await turn(c.h, readMoved(c.data), true, { home: c.h, dataDir: c.data, paths: pathsOf(c) })).toContain("B3-SEAL-SENTINEL");
    resetProtectedRootRecords();
  }, 180_000);
});

describe.skipIf(!probe.supported)("Codex and custom skills, real CLI", () => {
  it("a skill file is readable under the profile, but apply_patch can't add one", async () => {
    expect(await turn(dataDir, call("exec_command", { cmd: "cat custom-skills/s/SKILL.md" }), true)).toContain("SKILL-BODY-SENTINEL");
    await turn(dataDir, patch("custom-skills/s/planted.md"), true);
    expect(existsSync(join(dataDir, "custom-skills", "s", "planted.md"))).toBe(false);
  }, 120_000);
});

describe.skipIf(!probe.supported)("Codex network under the profile matches the legacy tier, real CLI", () => {
  it.each([
    ["web allow, the user's network_access on", { ...PERMS, webAccess: "allow" as const }, true],
    ["web allow, the user's network_access off", { ...PERMS, webAccess: "allow" as const }, false],
    ["web allow, the user's config silent", { ...PERMS, webAccess: "allow" as const }, undefined],
    ["web deny, the user's network_access on", PERMS, true],
  ])(
    "%s",
    async (_label, permissions, userNetworkAccess) => {
      const port = new URL(api.url).port;
      const probeNet = call("exec_command", {
        cmd: `node -e "require('net').connect(${port},'127.0.0.1').on('connect',()=>{console.log('NET-'+'OK');process.exit(0)}).on('error',e=>{console.log('NET-'+'ERR');process.exit(0)})"`,
      });
      const verdict = (out: string) => (out.includes("NET-OK") ? "on" : out.includes("NET-ERR") ? "off" : `unclear: ${out.slice(-300)}`);
      const o = { permissions, cap: "workspace-write" as const, userNetworkAccess };
      const legacy = verdict(await turn(repo, probeNet, false, o));
      const profiled = verdict(await turn(repo, probeNet, true, o));
      expect(profiled).toBe(legacy);
      expect(legacy).toBe(permissions.webAccess === "allow" && userNetworkAccess === true ? "on" : "off");
    },
    120_000,
  );
});

it("records why it is skipped", () => {
  if (!probe.supported) console.warn(`[codex protected-paths cli] skipped: ${probe.detail}`);
  expect(typeof probe.detail).toBe("string");
});
