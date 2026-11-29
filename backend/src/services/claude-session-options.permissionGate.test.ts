/**
 * App-plugin PermissionRequest hooks (M-08) at the gate seam: callboard runs
 * them inside canUseTool (`buildPermissionRequestGate`), not through the SDK,
 * whose race with canUseTool let a fast policy answer win over a hook's deny.
 *
 * - Under the default (no `onFailure`), every failure mode denies.
 * - `"continue"` lets a failure through to callboard's policy; `"block"` denies.
 * - Exit 2, a JSON deny, legacy `decision: "block"` and `continue: false` deny.
 * - A hook's allow is no decision (hooks narrow, never widen).
 * - Matchers follow Claude Code's rules; hooks run in parallel and any deny wins.
 *
 * A real `app-plugins.json` in a temp data dir; real `bash` commands.
 */
import { afterAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const dataDir = mkdtempSync(join(tmpdir(), "callboard-permgate-data-"));
process.env.CALLBOARD_DATA_DIR = dataDir;
const workDir = realpathSync(mkdtempSync(join(tmpdir(), "callboard-permgate-work-")));
const pluginRoot = mkdtempSync(join(tmpdir(), "callboard-permgate-plugins-"));

const { buildPermissionRequestGate, buildHookOptions, hookMatcherSelects, effectiveOnFailure, hookTimeoutSeconds } =
  await import("./claude-session-options.js");

type Matcher = { matcher?: unknown; hooks: { type: string; command?: string; timeout?: number }[]; timeout?: number; onFailure?: unknown };

/** Write `app-plugins.json`: one enabled plugin per entry, each with these PermissionRequest matchers. */
function writePlugins(...plugins: Matcher[][]): void {
  const records = plugins.map((matchers, i) => {
    const pluginPath = join(pluginRoot, `p${i}`);
    mkdirSync(pluginPath, { recursive: true });
    return {
      id: `p${i}`,
      pluginPath,
      marketplacePath: join(pluginRoot, "marketplace.json"),
      scanRoot: pluginRoot,
      manifest: { name: `plugin-${i}` },
      commands: [],
      enabled: true,
      hooksConfig: { hooks: { PermissionRequest: matchers } },
    };
  });
  writeFileSync(join(dataDir, "app-plugins.json"), JSON.stringify({ scanRoots: [], plugins: records }));
}

const cmd = (command: string, extra: Partial<Matcher> = {}): Matcher[] => [{ matcher: "Bash", hooks: [{ type: "command", command }], ...extra }];

async function gateFor(matchers: Matcher[], tool = "Bash", signal = new AbortController().signal, cwd = workDir) {
  writePlugins(matchers);
  const gate = buildPermissionRequestGate({ cwd });
  expect(gate).toBeDefined();
  return gate!(tool, { command: "ls" }, { signal, toolUseID: "toolu_1" });
}

afterAll(() => {
  for (const dir of [dataDir, workDir, pluginRoot]) rmSync(dir, { recursive: true, force: true });
});

describe("PermissionRequest hooks are not SDK hooks", () => {
  it("buildHookOptions leaves them out; the gate has them", () => {
    writePlugins(cmd("true"));
    expect(buildHookOptions({ cwd: workDir })).toBeUndefined();
    expect(buildPermissionRequestGate({ cwd: workDir })).toBeDefined();
  });

  it("no PermissionRequest hook ⇒ no gate", () => {
    writeFileSync(join(dataDir, "app-plugins.json"), JSON.stringify({ scanRoots: [], plugins: [] }));
    expect(buildPermissionRequestGate({ cwd: workDir })).toBeUndefined();
  });

  it("onFailure resolves to block when absent or unknown, for both guarding events", () => {
    for (const event of ["PreToolUse", "PermissionRequest"]) {
      expect(effectiveOnFailure(event, undefined, "x")).toBe("block");
      expect(effectiveOnFailure(event, "block", "x")).toBe("block");
      expect(effectiveOnFailure(event, "continue", "x")).toBe("continue");
      expect(effectiveOnFailure(event, "explode", "x")).toBe("block");
    }
    expect(effectiveOnFailure("PostToolUse", undefined, "x")).toBeUndefined();
    expect(effectiveOnFailure("UserPromptSubmit", undefined, "x")).toBeUndefined();
    expect(effectiveOnFailure("PostToolUse", "block", "x")).toBe("block");
  });
});

describe("a failing hook denies by default", () => {
  it.each([
    ["a non-zero exit", "exit 1", /exited with code 1/],
    ["malformed JSON", "echo '{bad'", /malformed output/],
    ["over the output buffer", "head -c 2000000 /dev/zero | tr '\\0' a", /more output than callboard reads/],
    ["a command bash cannot even be handed (NUL byte)", "true\0false", /could not run/],
  ])("%s", async (_what, command, reason) => {
    const r = await gateFor(cmd(command));
    expect(r).toMatchObject({ behavior: "deny", interrupt: false });
    expect(r!.message).toMatch(/^Plugin hook plugin-0\/PermissionRequest failed \(/);
    expect(r!.message).toMatch(reason);
    expect(r!.message).not.toContain(command); // never the command text
  });

  it("a timeout", async () => {
    const r = await gateFor([{ matcher: "Bash", hooks: [{ type: "command", command: "sleep 5", timeout: 0.3 }] }]);
    expect(r).toMatchObject({ behavior: "deny" });
    expect(r!.message).toMatch(/timed out/);
  }, 15_000);

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, "5", null])(
    'a hook timeout of %j is unset, not "never"',
    async (bad) => {
      // The entry's bad value falls back to the matcher's 0.3 s, which then kills the hook.
      const r = await gateFor([{ matcher: "Bash", timeout: 0.3, hooks: [{ type: "command", command: "sleep 5", timeout: bad as never }] }]);
      expect(r!.message).toMatch(/timed out/);
    },
    15_000,
  );

  it("an abort, already signalled or during the run", async () => {
    const already = new AbortController();
    already.abort();
    expect((await gateFor(cmd("true"), "Bash", already.signal))!.message).toMatch(/aborted/);
    const later = new AbortController();
    const pending = gateFor(cmd("sleep 5"), "Bash", later.signal);
    setTimeout(() => later.abort(), 100);
    expect((await pending)!.message).toMatch(/aborted/);
  }, 15_000);

  it("a spawn error (the folder is gone)", async () => {
    const r = await gateFor(cmd("true"), "Bash", undefined, join(workDir, "missing"));
    expect(r!.message).toMatch(/could not run/);
  });

  it.each([
    ["hookSpecificOutput is not an object", `{"hookSpecificOutput":"deny"}`],
    ["the wrong hookEventName", `{"hookSpecificOutput":{"hookEventName":"PreToolUse","decision":{"behavior":"allow"}}}`],
    ["an unknown behavior", `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"maybe"}}}`],
    ["an unknown legacy decision", `{"decision":"perhaps"}`],
    ["a non-boolean continue", `{"continue":"no"}`],
  ])("output of the wrong shape: %s", async (_what, json) => {
    const r = await gateFor(cmd(`printf '%s' '${json}'`));
    expect(r!.message).toMatch(/wrong shape/);
  });

  it('explicit "block" denies too', async () => {
    expect(await gateFor(cmd("exit 1", { onFailure: "block" }))).toMatchObject({ behavior: "deny" });
  });

  it("an unknown onFailure denies", async () => {
    expect(await gateFor(cmd("exit 1", { onFailure: "explode" }))).toMatchObject({ behavior: "deny" });
  });
});

describe('onFailure "continue"', () => {
  it.each([
    ["a non-zero exit", "exit 1"],
    ["malformed JSON", "echo '{bad'"],
    ["wrong shape", `printf '{"decision":"perhaps"}'`],
  ])("lets %s through to callboard's policy", async (_what, command) => {
    expect(await gateFor(cmd(command, { onFailure: "continue" }))).toBeUndefined();
  });

  it("still denies on exit 2 and a JSON deny", async () => {
    expect(await gateFor(cmd("exit 2", { onFailure: "continue" }))).toMatchObject({ behavior: "deny" });
    expect(
      await gateFor(cmd(`printf '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny"}}}'`, { onFailure: "continue" })),
    ).toMatchObject({ behavior: "deny" });
  });
});

describe("hook results", () => {
  it("exit 0 with nothing or plain text is no decision", async () => {
    expect(await gateFor(cmd("true"))).toBeUndefined();
    expect(await gateFor(cmd("echo hello"))).toBeUndefined();
  });

  it("an early close with exit 0 is no decision, and no EPIPE escapes", async () => {
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    process.on("uncaughtException", onUncaught);
    try {
      writePlugins(cmd("exit 0"), cmd("exit 1"));
      const gate = buildPermissionRequestGate({ cwd: workDir })!;
      const big = { command: "x".repeat(4 * 1024 * 1024) };
      for (let i = 0; i < 3; i++) {
        const r = await gate("Bash", big, { signal: new AbortController().signal });
        // plugin-0 (exit 0) said nothing; plugin-1 (exit 1) failed and denies.
        expect(r!.message).toMatch(/plugin-1\/PermissionRequest failed \(exited with code 1\)/);
      }
      writePlugins(cmd("exit 0"));
      expect(await buildPermissionRequestGate({ cwd: workDir })!("Bash", big, { signal: new AbortController().signal })).toBeUndefined();
      await new Promise((r) => setTimeout(r, 50));
    } finally {
      process.off("uncaughtException", onUncaught);
    }
    expect(uncaught).toEqual([]);
  });

  it("exit 2 denies with stderr as the message", async () => {
    expect(await gateFor(cmd("echo 'not this one' >&2; exit 2"))).toEqual({ behavior: "deny", message: "not this one", interrupt: false });
    expect(await gateFor(cmd("exit 2"))).toEqual({ behavior: "deny", message: "Blocked by a plugin hook", interrupt: false });
  });

  it("a JSON deny denies, with its message and interrupt", async () => {
    expect(
      await gateFor(
        cmd(`printf '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"policy says no","interrupt":true}}}'`),
      ),
    ).toEqual({ behavior: "deny", message: "policy says no", interrupt: true });
    expect(await gateFor(cmd(`printf '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny"}}}'`))).toEqual({
      behavior: "deny",
      message: "Denied by plugin hook plugin-0/PermissionRequest",
      interrupt: false,
    });
  });

  it("legacy decision block and continue:false deny", async () => {
    expect(await gateFor(cmd(`printf '{"decision":"block","reason":"legacy no"}'`))).toEqual({ behavior: "deny", message: "legacy no", interrupt: false });
    expect(await gateFor(cmd(`printf '{"continue":false,"stopReason":"stop now"}'`))).toEqual({ behavior: "deny", message: "stop now", interrupt: true });
  });

  it("a JSON allow is no decision: hooks never widen callboard's permissions", async () => {
    expect(await gateFor(cmd(`printf '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}'`))).toBeUndefined();
    expect(await gateFor(cmd(`printf '{"decision":"approve"}'`))).toBeUndefined();
  });

  it("the hook gets the call as PermissionRequest input on stdin, in the chat folder", async () => {
    const seen = join(workDir, "seen.json");
    await gateFor(cmd(`cat > "${seen}"; pwd >> "${seen}.cwd"`));
    const input = JSON.parse(readFileSync(seen, "utf8"));
    expect(input).toMatchObject({
      hook_event_name: "PermissionRequest",
      tool_name: "Bash",
      tool_input: { command: "ls" },
      tool_use_id: "toolu_1",
      cwd: workDir,
    });
    expect(existsSync(`${seen}.cwd`)).toBe(true);
  });
});

describe("matchers and several hooks", () => {
  it.each([
    ["Bash", "Bash", true],
    ["Bash", "Edit", false],
    ["Bash|Edit", "Edit", true],
    ["Bash|Edit", "Write", false],
    ["Bas", "Bash", false],
    ["bash", "Bash", false],
    ["Ba.*", "Bash", true],
    ["B.s", "Bash", true],
    ["^Bash$", "Bash", true],
    ["*", "Write", true],
    ["", "Write", true],
    [undefined, "Write", true],
    ["mcp__x__.*", "mcp__x__do", true],
    ["mcp__x__.*", "Bash", false],
    ["Bash ", "Bash", true],
    ["(unclosed", "Bash", true], // unusable ⇒ runs (it can only deny)
  ])("matcher %j selects %s: %s", (matcher, tool, expected) => {
    expect(hookMatcherSelects(matcher, tool)).toBe(expected);
  });

  it("only matching hooks run", async () => {
    writePlugins([{ matcher: "Edit|Write", hooks: [{ type: "command", command: "exit 2" }] }]);
    const gate = buildPermissionRequestGate({ cwd: workDir })!;
    expect(await gate("Bash", {}, { signal: new AbortController().signal })).toBeUndefined();
    expect(await gate("Write", {}, { signal: new AbortController().signal })).toMatchObject({ behavior: "deny" });
  });

  it("hooks run in parallel and any deny wins", async () => {
    writePlugins(
      cmd(`printf '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}'`),
      [{ matcher: "*", hooks: [{ type: "command", command: "sleep 1; true" }] }],
      cmd("echo 'second says no' >&2; exit 2"),
    );
    const gate = buildPermissionRequestGate({ cwd: workDir })!;
    const started = Date.now();
    const pending = [1, 2, 3].map(() => gate("Bash", {}, { signal: new AbortController().signal }));
    for (const r of await Promise.all(pending)) expect(r).toEqual({ behavior: "deny", message: "second says no", interrupt: false });
    expect(Date.now() - started).toBeLessThan(2_500);
  }, 15_000);
});

describe("hook timeouts", () => {
  it.each([
    [10, 20, 10],
    [undefined, 20, 20],
    [0, 20, 20],
    [-5, undefined, 60],
    [Number.NaN, Number.NaN, 60],
    [Number.POSITIVE_INFINITY, 0, 60],
    ["10", undefined, 60],
    [undefined, undefined, 60],
    [0.5, undefined, 0.5],
  ])("entry %j, matcher %j → %j s", (entry, matcher, expected) => {
    expect(hookTimeoutSeconds(entry, matcher)).toBe(expected);
  });
});
