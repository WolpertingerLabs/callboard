import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODEX_PROFILE_NAME, probeCodexSandboxProfile, probeProfileArgs, resetCodexSandboxProbe } from "./codex-sandbox-probe.js";
import { codexSandboxWorkspaceWrite } from "./codex-execution-route.js";

const dir = mkdtempSync(join(tmpdir(), "codex-probe-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => resetCodexSandboxProbe());

describe("probeCodexSandboxProfile", () => {
  it("runs `codex sandbox` with the chat's profile shape and a private CODEX_HOME, and reports success", async () => {
    const run = vi.fn(async () => ({ code: 0, stderr: "" }));
    const r = await probeCodexSandboxProfile("/opt/codex", { run, probeDir: dir });
    expect(r.supported).toBe(true);
    const [cmd, args, opts] = run.mock.calls[0] as unknown as [string, string[], { cwd: string; env: Record<string, string> }];
    expect(cmd).toBe("/opt/codex");
    expect(args.slice(0, 1)).toEqual(["sandbox"]);
    expect(args).toEqual(expect.arrayContaining([`default_permissions="${CODEX_PROFILE_NAME}"`, "--", "true"]));
    expect(opts.env.CODEX_HOME).toBe(join(dir, "codex-home"));
    expect(Object.keys(opts.env).sort()).toEqual(["CODEX_HOME", "HOME", "PATH"]);
  });

  it("a failure is unsupported, with a short sanitized reason", async () => {
    const run = vi.fn(async () => ({ code: 1, stderr: "bwrap: setting up uid map: Permission denied\x1b[0m\nmore" }));
    const r = await probeCodexSandboxProfile("/opt/codex", { run, probeDir: dir });
    expect(r).toMatchObject({ supported: false, detail: expect.stringContaining("bwrap: setting up uid map: Permission denied") });
    expect(r.detail).not.toContain("\x1b");
    expect(r.detail).not.toContain("more");
  });

  it("is cached per binary until reset", async () => {
    const run = vi.fn(async () => ({ code: 0, stderr: "" }));
    await probeCodexSandboxProfile(undefined, { run, probeDir: dir });
    await probeCodexSandboxProfile(undefined, { run, probeDir: dir });
    expect(run).toHaveBeenCalledTimes(1);
    await probeCodexSandboxProfile("/other/codex", { run, probeDir: dir });
    expect(run).toHaveBeenCalledTimes(2);
    resetCodexSandboxProbe();
    await probeCodexSandboxProfile(undefined, { run, probeDir: dir });
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("the probe's profile denies a path, like a chat's", () => {
    expect(probeProfileArgs("/x/blocked").at(-1)).toBe(`permissions.${CODEX_PROFILE_NAME}.filesystem={"/x/blocked"="none"}`);
  });
});

describe("codexSandboxWorkspaceWrite (config/read)", () => {
  it("projects the legacy table", () => {
    expect(
      codexSandboxWorkspaceWrite({
        sandbox_workspace_write: { network_access: true, writable_roots: ["/srv/x", 3, ""], exclude_slash_tmp: true, exclude_tmpdir_env_var: false },
      }),
    ).toEqual({ networkAccess: true, writableRoots: ["/srv/x"], excludeSlashTmp: true, excludeTmpdirEnvVar: false });
    expect(codexSandboxWorkspaceWrite({})).toBeNull();
    expect(codexSandboxWorkspaceWrite({ sandbox_workspace_write: "x" })).toBeNull();
  });
});
