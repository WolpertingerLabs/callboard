/**
 * An app-plugin hook command that exits without reading its stdin (`touch x`,
 * `exit 0`) must not take the daemon down: the input write then fails with
 * EPIPE, which, without a listener on the child's stdin, is an uncaught
 * exception. Surfaced by claude.repoHooks.sdk.test.ts under load; made
 * deterministic here with an input larger than a pipe buffer.
 */
import { describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.CALLBOARD_DATA_DIR = mkdtempSync(join(tmpdir(), "callboard-hook-stdin-"));

vi.mock("./app-plugins.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./app-plugins.js")>()),
  getEnabledAppPlugins: () => [
    {
      id: "p",
      pluginPath: "/tmp",
      manifest: { name: "p" },
      hooksConfig: { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "exit 0" }] }] } },
    },
  ],
}));

const { buildHookOptions } = await import("./claude-session-options.js");

describe("plugin hook callbacks", () => {
  it("survive a command that never reads its input", async () => {
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    process.on("uncaughtException", onUncaught);
    try {
      const hook = buildHookOptions()!.UserPromptSubmit![0].hooks[0];
      const big = { hook_event_name: "UserPromptSubmit", prompt: "x".repeat(4 * 1024 * 1024) } as never;
      for (let i = 0; i < 5; i++) {
        // Not JSON on stdout ⇒ { continue: true }; the point is that it resolves at all.
        expect(await hook(big, undefined, { signal: new AbortController().signal })).toEqual({ continue: true });
      }
      await new Promise((r) => setTimeout(r, 50));
    } finally {
      process.off("uncaughtException", onUncaught);
    }
    expect(uncaught).toEqual([]);
  });
});
