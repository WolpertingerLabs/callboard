/**
 * Codex's confined tiers as Callboard's permission profile (protected control
 * paths): no `--sandbox`, a profile with `none` entries, the network and
 * `[sandbox_workspace_write]` carried over, the legacy fallback, lockdown.
 */
import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { DefaultPermissions } from "shared/types/index.js";
import { codexProfileOverrides, translateCodexOptions } from "./optionsAdapter.js";
import { CODEX_PROFILE_NAME, lastUnprotectedCodexChat, resetCodexSandboxProbe } from "../../../services/codex-sandbox-probe.js";

const ALLOW: DefaultPermissions = {
  fileRead: "allow",
  fileWrite: "allow",
  codeExecution: "allow",
  webAccess: "allow",
  browserControl: "deny",
  computerControl: "deny",
  sandboxControl: "deny",
};
const PATHS = ["/home/u/.callboard/operator", "/home/u/.callboard/.env"];
const P = `permissions.${CODEX_PROFILE_NAME}`;

function run(permissions: DefaultPermissions, extra: Record<string, unknown> = {}) {
  // A fixed folder outside /tmp and no $TMPDIR, so the swap-safety plan doesn't depend on the machine.
  return translateCodexOptions({
    cwd: "/srv/repo",
    env: { PATH: "/usr/bin" },
    codex: { permissions, protectedPaths: { paths: PATHS, workspaceWrite: null }, ...extra },
  });
}
const overrides = (r: ReturnType<typeof run>) => r.codexOpts.configOverrides ?? [];
const filesystem = (r: ReturnType<typeof run>) => overrides(r).find((o) => o.startsWith(`${P}.filesystem=`));

describe("Codex permission profile for protected control paths", () => {
  it("workspace-write: no --sandbox, no legacy network flag; the profile extends :workspace and denies every path", () => {
    const r = run({ ...ALLOW, webAccess: "deny" });
    expect(r.threadOptions.sandboxMode).toBeUndefined();
    expect(r.threadOptions.networkAccessEnabled).toBeUndefined();
    expect(overrides(r)).toEqual(
      expect.arrayContaining([
        `default_permissions="${CODEX_PROFILE_NAME}"`,
        `${P}.extends=":workspace"`,
        `${P}.network={enabled=false}`,
        `${P}.filesystem={"/home/u/.callboard/operator"="none","/home/u/.callboard/.env"="none"}`,
      ]),
    );
    // Everything else the policy decides is unchanged.
    expect(r.threadOptions.webSearchMode).toBe("disabled");
    expect(r.threadOptions.approvalPolicy).toBe("on-request");
  });

  it("read-only: extends :read-only, network off", () => {
    const r = run({ ...ALLOW, fileWrite: "ask" });
    expect(r.threadOptions.sandboxMode).toBeUndefined();
    expect(overrides(r)).toEqual(expect.arrayContaining([`${P}.extends=":read-only"`, `${P}.network={enabled=false}`]));
  });

  it("danger-full-access has no sandbox: legacy tier, no profile", () => {
    const r = run(ALLOW);
    expect(r.threadOptions.sandboxMode).toBe("danger-full-access");
    expect(overrides(r).some((o) => o.startsWith("default_permissions="))).toBe(false);
  });

  it("the global cap narrows to a profiled tier", () => {
    const r = run(ALLOW, { sandboxMode: "workspace-write" });
    expect(r.threadOptions.sandboxMode).toBeUndefined();
    expect(overrides(r)).toContain(`${P}.extends=":workspace"`);
  });

  describe("network: on exactly when the legacy tier had it", () => {
    it.each([
      ["workspace-write, web allow, config network_access=true", "workspace-write", true, { networkAccess: true }, true],
      ["workspace-write, web allow, config sets nothing", "workspace-write", true, null, false],
      ["workspace-write, web allow, network_access=false", "workspace-write", true, { networkAccess: false }, false],
      ["workspace-write, web deny, network_access=true", "workspace-write", false, { networkAccess: true }, false],
      ["read-only, web allow, network_access=true", "read-only", true, { networkAccess: true }, false],
    ] as const)("%s", (_label, tier, webAllowed, ww, enabled) => {
      expect(codexProfileOverrides(tier, { webAllowed, paths: [], workspaceWrite: ww })).toContain(`${P}.network={enabled=${enabled}}`);
    });

    it("through translateCodexOptions: web allow + the user's network_access", () => {
      const r = translateCodexOptions({
        cwd: "/srv/repo",
        env: { PATH: "/usr/bin" },
        codex: { permissions: ALLOW, sandboxMode: "workspace-write", protectedPaths: { paths: PATHS, workspaceWrite: { networkAccess: true } } },
      });
      expect(overrides(r)).toContain(`${P}.network={enabled=true}`);
    });
  });

  it("[sandbox_workspace_write] roots and tmp exclusions become filesystem entries; a protected path wins over a writable root", () => {
    const o = codexProfileOverrides("workspace-write", {
      webAllowed: false,
      paths: ["/srv/data/operator", "/srv/root"],
      workspaceWrite: { writableRoots: ["/srv/data", "/srv/root"], excludeSlashTmp: true, excludeTmpdirEnvVar: true },
    });
    expect(o).toContain(`${P}.filesystem={"/srv/data"="write","/srv/root"="none",":slash_tmp"="read",":tmpdir"="read","/srv/data/operator"="none"}`);
    // read-only ignores them, as the legacy read-only tier did.
    expect(codexProfileOverrides("read-only", { webAllowed: false, paths: [], workspaceWrite: { writableRoots: ["/x"] } })).toContain(`${P}.filesystem={}`);
  });

  it("readable entries (custom skills) are `read`, after writable roots and before `none`", () => {
    const o = codexProfileOverrides("workspace-write", {
      webAllowed: false,
      paths: ["/d/operator"],
      readablePaths: ["/d/custom-skills"],
      workspaceWrite: { writableRoots: ["/d/custom-skills"] },
    });
    expect(o.at(-1)).toBe(`${P}.filesystem={"/d/custom-skills"="read","/d/operator"="none"}`);
  });

  it("paths are quoted TOML keys", () => {
    const o = codexProfileOverrides("read-only", { webAllowed: false, paths: ['/a "b"/c\\d'], workspaceWrite: null });
    expect(o.at(-1)).toBe(`${P}.filesystem={"/a \\"b\\"/c\\\\d"="none"}`);
  });

  it("fallback (no profile on this host): the legacy tier with view_image off", () => {
    const r = translateCodexOptions({ codex: { permissions: { ...ALLOW, webAccess: "deny" }, sandboxProfileUnavailable: true } });
    expect(r.threadOptions.sandboxMode).toBe("workspace-write");
    expect(r.threadOptions.networkAccessEnabled).toBe(false);
    expect(r.codexOpts.config?.["features.view_image"]).toBe(false);
    expect((r.codexOpts.configOverrides ?? []).some((o) => o.startsWith("default_permissions="))).toBe(false);
  });

  it("without protectedPaths (the opt-out): today's legacy options, unchanged", () => {
    const r = translateCodexOptions({ codex: { permissions: { ...ALLOW, webAccess: "deny" } } });
    expect(r.threadOptions.sandboxMode).toBe("workspace-write");
    expect(r.threadOptions.networkAccessEnabled).toBe(false);
    expect(r.codexOpts.config?.["features.view_image"]).toBeUndefined();
  });

  describe("swap-safe writable locations (#646 review B2)", () => {
    it("a chat folder under /tmp: the profile excludes /tmp, so the folder's parent isn't writable", () => {
      const r = translateCodexOptions({
        cwd: "/tmp/cb-swap/w",
        codex: { permissions: { ...ALLOW, webAccess: "deny" }, protectedPaths: { paths: PATHS, workspaceWrite: null } },
      });
      expect(r.threadOptions.sandboxMode).toBeUndefined();
      expect(filesystem(r)).toContain('":slash_tmp"="read"');
    });

    it("$TMPDIR inside the chat's folder: no profile, the legacy tier with view_image off, and recorded for engine status", () => {
      resetCodexSandboxProbe();
      // Real directories: a $TMPDIR that doesn't exist is left out instead (below).
      const folder = mkdtempSync(join(tmpdir(), "cb-tmpdir-in-folder-"));
      mkdirSync(join(folder, "tmp"));
      const r = translateCodexOptions({
        cwd: folder,
        env: { PATH: "/usr/bin", TMPDIR: join(folder, "tmp") },
        codex: { permissions: { ...ALLOW, webAccess: "deny" }, protectedPaths: { paths: PATHS, workspaceWrite: null } },
      });
      expect(r.threadOptions.sandboxMode).toBe("workspace-write");
      expect(r.codexOpts.config?.["features.view_image"]).toBe(false);
      expect(overrides(r).some((o) => o.startsWith("default_permissions="))).toBe(false);
      expect(lastUnprotectedCodexChat()?.reason).toMatch(/^control paths not protected for this chat because \$TMPDIR .* is inside the chat's folder/);
    });

    it("a $TMPDIR that is relative or missing is left out of Codex's environment and of the plan (it would crash Codex's sandbox helper)", () => {
      for (const bad of ["rel/dir", "/nonexistent-tmpdir-xyz"]) {
        const env: Record<string, string> = { PATH: "/usr/bin", TMPDIR: bad };
        const r = translateCodexOptions({
          cwd: "/srv/repo",
          env,
          codex: { permissions: { ...ALLOW, webAccess: "deny" }, protectedPaths: { paths: PATHS, workspaceWrite: null } },
        });
        expect(r.codexOpts.env?.TMPDIR, bad).toBeUndefined();
        expect(r.threadOptions.sandboxMode, bad).toBeUndefined(); // still the profile
      }
    });

    it("pins each protected root inside a writable location, and its ancestors there; read-only pins nothing", () => {
      const home = mkdtempSync(join(tmpdir(), "cb-pins-home-"));
      const data = join(home, ".callboard");
      mkdirSync(join(data, "operator"), { recursive: true });
      const fsOf = (r: ReturnType<typeof translateCodexOptions>) => (r.codexOpts.configOverrides ?? []).find((o) => o.startsWith(`${P}.filesystem=`)) ?? "";
      const ww = translateCodexOptions({
        cwd: home,
        env: { PATH: "/usr/bin" },
        codex: { permissions: { ...ALLOW, webAccess: "deny" }, protectedPaths: { paths: [join(data, "operator")], roots: [data], workspaceWrite: null } },
      });
      expect(fsOf(ww)).toContain(`${JSON.stringify(data)}="write"`);
      expect(fsOf(ww)).toContain(`${JSON.stringify(join(data, "operator"))}="none"`);
      // Folder above HOME: HOME is pinned too.
      const above = translateCodexOptions({
        cwd: dirname(home),
        env: { PATH: "/usr/bin" },
        codex: { permissions: { ...ALLOW, webAccess: "deny" }, protectedPaths: { paths: [join(data, "operator")], roots: [data], workspaceWrite: null } },
      });
      expect(fsOf(above)).toContain(`${JSON.stringify(home)}="write"`);
      // A root outside every writable location (with /tmp excluded, wherever the test's temp dir is): no pin.
      const elsewhere = translateCodexOptions({
        cwd: "/srv/repo",
        env: { PATH: "/usr/bin" },
        codex: {
          permissions: { ...ALLOW, webAccess: "deny" },
          protectedPaths: { paths: [join(data, "operator")], roots: [data], workspaceWrite: { excludeSlashTmp: true } },
        },
      });
      expect(fsOf(elsewhere)).not.toContain(`${JSON.stringify(data)}="write"`);
      const ro = translateCodexOptions({
        cwd: home,
        env: { PATH: "/usr/bin" },
        codex: { permissions: { ...ALLOW, fileWrite: "ask" }, protectedPaths: { paths: [join(data, "operator")], roots: [data], workspaceWrite: null } },
      });
      expect(fsOf(ro)).not.toContain('="write"');
    });

    it("read-only has no writable locations: the profile, unchanged", () => {
      const r = translateCodexOptions({
        cwd: "/tmp/cb-swap/w",
        codex: { permissions: { ...ALLOW, fileWrite: "ask" }, protectedPaths: { paths: PATHS, workspaceWrite: null } },
      });
      expect(overrides(r)).toContain(`${P}.extends=":read-only"`);
      expect(filesystem(r)).not.toContain(":slash_tmp");
    });
  });

  it("lockdown runs get the read-only profile with the network off", () => {
    const r = translateCodexOptions({
      codex: { permissions: ALLOW, protectedPaths: { paths: PATHS, workspaceWrite: { networkAccess: true } }, lockdown: { mcpServerNames: [] } },
    });
    expect(r.threadOptions.sandboxMode).toBeUndefined();
    expect(r.threadOptions.approvalPolicy).toBe("never");
    expect(overrides(r)).toEqual(expect.arrayContaining([`${P}.extends=":read-only"`, `${P}.network={enabled=false}`]));
    expect(filesystem(r)).toContain('"/home/u/.callboard/operator"="none"');
  });
});
