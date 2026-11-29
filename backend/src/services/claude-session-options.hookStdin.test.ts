/**
 * An app-plugin hook command that exits without reading its stdin (`touch x`,
 * `exit 0`) must not take the daemon down: the input write then fails with
 * EPIPE, which, without a listener on the child's stdin, is an uncaught
 * exception. Surfaced by claude.repoHooks.sdk.test.ts under load; made
 * deterministic here with an input larger than a pipe buffer.
 *
 * EPIPE itself is not a failure: the exit code decides. Exit 0 is no decision
 * (the call goes on); exit 1 rejects, so the SDK blocks a PreToolUse call
 * under the default `onFailure` (M-08).
 */
import { describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.CALLBOARD_DATA_DIR = mkdtempSync(join(tmpdir(), "callboard-hook-stdin-"));

const hooks: { current: Record<string, unknown[]> } = { current: {} };
vi.mock("./app-plugins.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./app-plugins.js")>()),
  getEnabledAppPlugins: () => [{ id: "p", pluginPath: process.env.CALLBOARD_DATA_DIR!, manifest: { name: "p" }, hooksConfig: { hooks: hooks.current } }],
}));

const { buildHookOptions } = await import("./claude-session-options.js");

/** Run `body` and return every uncaught exception raised meanwhile. */
async function uncaughtDuring(body: () => Promise<void>): Promise<unknown[]> {
  const uncaught: unknown[] = [];
  const onUncaught = (err: unknown) => uncaught.push(err);
  process.on("uncaughtException", onUncaught);
  try {
    await body();
    await new Promise((r) => setTimeout(r, 50));
  } finally {
    process.off("uncaughtException", onUncaught);
  }
  return uncaught;
}

describe("plugin hook callbacks", () => {
  it("survive a command that never reads its input", async () => {
    hooks.current = { UserPromptSubmit: [{ hooks: [{ type: "command", command: "exit 0" }] }] };
    const uncaught = await uncaughtDuring(async () => {
      const hook = buildHookOptions({ cwd: tmpdir() })!.UserPromptSubmit![0].hooks[0];
      const big = { hook_event_name: "UserPromptSubmit", prompt: "x".repeat(4 * 1024 * 1024) } as never;
      for (let i = 0; i < 5; i++) {
        // Exit 0 with no output ⇒ no decision; the point is that it resolves at all.
        expect(await hook(big, undefined, { signal: new AbortController().signal })).toEqual({});
      }
    });
    expect(uncaught).toEqual([]);
  });

  it("PreToolUse early close: exit 0 admits, exit 1 rejects under the block default", async () => {
    hooks.current = {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: "exit 0" }] },
        { matcher: "Bash", hooks: [{ type: "command", command: "exit 1" }] },
      ],
    };
    const uncaught = await uncaughtDuring(async () => {
      const [admits, fails] = buildHookOptions({ cwd: tmpdir() })!.PreToolUse!;
      expect(admits.onFailure).toBe("block");
      expect(fails.onFailure).toBe("block");
      const big = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "x".repeat(4 * 1024 * 1024) } } as never;
      for (let i = 0; i < 3; i++) {
        expect(await admits.hooks[0](big, "toolu_1", { signal: new AbortController().signal })).toEqual({});
        await expect(fails.hooks[0](big, "toolu_1", { signal: new AbortController().signal })).rejects.toThrow(/exited with code 1/);
      }
    });
    expect(uncaught).toEqual([]);
  });
});
