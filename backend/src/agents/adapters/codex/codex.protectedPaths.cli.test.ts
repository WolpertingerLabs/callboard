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
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Codex } from "@openai/codex-sdk";
import type { DefaultPermissions } from "shared/types/index.js";
import { translateCodexOptions } from "./optionsAdapter.js";
import { dropProtectedWritableRoots } from "../../../services/provider-session-options.js";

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

interface Scripted {
  item: Record<string, unknown>;
}
const api = { next: null as Scripted | null, bodies: [] as string[], url: "", close: () => {} };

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
        const hasOutput = /function_call_output|custom_tool_call_output/.test(body);
        const item =
          !hasOutput && api.next
            ? api.next.item
            : { type: "message", role: "assistant", id: "msg_1", content: [{ type: "output_text", text: "ok", annotations: [] }] };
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
  item: Record<string, unknown>,
  profile: boolean,
  opts: { permissions?: DefaultPermissions; cap?: "workspace-write"; userNetworkAccess?: boolean; userWritableRoots?: string[] } = {},
): Promise<string> {
  api.next = { item };
  api.bodies = [];
  // The user's [sandbox_workspace_write] as the route probe reports it, through
  // the same filter buildCodexExtras applies (here against this test's data dir).
  const rawWw =
    opts.userNetworkAccess === undefined && !opts.userWritableRoots
      ? null
      : {
          ...(opts.userNetworkAccess !== undefined && { networkAccess: opts.userNetworkAccess }),
          ...(opts.userWritableRoots && { writableRoots: opts.userWritableRoots }),
        };
  const ww = dropProtectedWritableRoots(rawWw, { dataDir, home, settings: null, env: {} });
  const { codexOpts, threadOptions } = translateCodexOptions({
    cwd,
    codex: {
      permissions: opts.permissions ?? PERMS,
      ...(opts.cap && { sandboxMode: opts.cap }),
      ...(profile && {
        protectedPaths: { paths: [join(dataDir, "operator"), join(dataDir, "chats")], readablePaths: [join(dataDir, "custom-skills")], workspaceWrite: ww },
      }),
    },
  });
  if (!profile && opts.userNetworkAccess !== undefined)
    codexOpts.config = { ...codexOpts.config, "sandbox_workspace_write.network_access": opts.userNetworkAccess };
  if (!profile && opts.userWritableRoots) codexOpts.config = { ...codexOpts.config, "sandbox_workspace_write.writable_roots": opts.userWritableRoots };
  const codex = new Codex({
    ...codexOpts,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, CODEX_HOME: codexHome, MOCK_API_KEY: "sk-invalid" },
    config: {
      ...codexOpts.config,
      model_provider: "mock",
      model_providers: { mock: { name: "mock", base_url: api.url, env_key: "MOCK_API_KEY", wire_api: "responses", supports_websockets: false } },
    },
  });
  const thread = codex.startThread({ ...threadOptions, model: "mock-model" });
  try {
    await thread.run("go");
  } catch (err) {
    return `RUN-ERROR ${err instanceof Error ? err.message : String(err)}`;
  }
  return api.bodies.slice(1).join("\n");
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
