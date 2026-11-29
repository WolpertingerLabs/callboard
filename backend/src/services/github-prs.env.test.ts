/**
 * `gh` runs its own git in the repository, so it gets the daemon's
 * environment without `GIT_*` (git-inert.ts `inertEnv`), as daemon git does.
 * A real spawn of a stand-in `gh` that prints its environment: the sibling
 * github-prs.test.ts mocks child_process.
 */
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { runGh } from "./github-prs.js";

describe.skipIf(process.platform === "win32")("runGh's environment", () => {
  it("gh does not inherit the daemon's GIT_* variables", async () => {
    const bin = mkdtempSync(join(tmpdir(), "cb-fake-gh-"));
    writeFileSync(join(bin, "gh"), "#!/bin/sh\nenv\n", { mode: 0o755 });
    const keys = ["PATH", "GIT_DIR", "GIT_CONFIG_PARAMETERS", "GIT_EXEC_PATH"] as const;
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    Object.assign(process.env, {
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      GIT_DIR: "/elsewhere/.git",
      GIT_CONFIG_PARAMETERS: "'core.pager=x'",
      GIT_EXEC_PATH: "/elsewhere",
    });
    try {
      // The control: a plain spawn passes them on.
      expect(execFileSync("gh", [], { encoding: "utf8" })).toMatch(/^GIT_DIR=/m);
      const out = await runGh([], bin);
      expect(out).toMatch(/^PATH=/m);
      expect(out).not.toMatch(/^GIT_(?:DIR|CONFIG_PARAMETERS|EXEC_PATH)=/m);
    } finally {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
      rmSync(bin, { recursive: true, force: true });
    }
  });
});
