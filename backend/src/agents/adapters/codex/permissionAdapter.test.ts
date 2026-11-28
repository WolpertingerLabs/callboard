/**
 * The callboard DefaultPermissions (+ global sandbox cap) → Codex policy
 * mapping. `codex exec` cannot ask before a built-in action, so every axis
 * that isn't allow must come out as its most restrictive setting, and the
 * global setting may only narrow. Checked exhaustively over every combination
 * of the four built-in axes and every cap, plus the rows the policy table names.
 */
import { describe, expect, it } from "vitest";
import type { SandboxMode } from "@openai/codex-sdk";
import type { DefaultPermissions, PermissionLevel } from "shared/types/index.js";
import {
  BUILTIN_FEATURE_GATES,
  codexPolicyNote,
  EXEC_FEATURES,
  hasAnyAsk,
  resolveCodexPolicy,
  resolveSandboxMode,
  SANDBOX_RANK,
  stricterTier,
} from "./permissionAdapter.js";
import { LOCKDOWN_FEATURES } from "./optionsAdapter.js";

const LEVELS: PermissionLevel[] = ["allow", "ask", "deny"];
const CAPS: (SandboxMode | undefined)[] = [undefined, "read-only", "workspace-write", "danger-full-access"];

/** Build a DefaultPermissions, defaulting every unspecified axis to "deny". */
function perms(overrides: Partial<DefaultPermissions> = {}): DefaultPermissions {
  return {
    fileRead: "deny",
    fileWrite: "deny",
    codeExecution: "deny",
    webAccess: "deny",
    browserControl: "deny",
    computerControl: "deny",
    sandboxControl: "deny",
    ...overrides,
  };
}

function* everyCombination(): Generator<[DefaultPermissions, SandboxMode | undefined]> {
  for (const fileRead of LEVELS)
    for (const fileWrite of LEVELS)
      for (const codeExecution of LEVELS)
        for (const webAccess of LEVELS)
          for (const control of ["allow", "deny"] as const)
            for (const cap of CAPS) yield [perms({ fileRead, fileWrite, codeExecution, webAccess, browserControl: control, computerControl: control }), cap];
}

const ALLOW_ALL = perms({ fileRead: "allow", fileWrite: "allow", codeExecution: "allow", webAccess: "allow" });
const ALL_ASK = perms({ fileRead: "ask", fileWrite: "ask", codeExecution: "ask", webAccess: "ask" });

describe("resolveCodexPolicy — invariants over every permission combination and cap", () => {
  const combos = [...everyCombination()];

  it("covers 3⁴ × 2 × 4 cases", () => {
    expect(combos).toHaveLength(81 * 2 * 4);
  });

  it("hold for every case", () => {
    for (const [p, cap] of combos) checkInvariants(p, cap);
  });
});

function checkInvariants(p: DefaultPermissions, cap: SandboxMode | undefined): void {
  const policy = resolveCodexPolicy(p, cap);
  // The tier is no looser than the permission ceiling or the global cap.
  expect(SANDBOX_RANK[policy.sandboxMode]).toBeLessThanOrEqual(SANDBOX_RANK[resolveSandboxMode(p)]);
  if (cap) expect(SANDBOX_RANK[policy.sandboxMode]).toBeLessThanOrEqual(SANDBOX_RANK[cap]);
  if (policy.sandboxMode === "danger-full-access") {
    expect([p.fileWrite, p.codeExecution, p.webAccess]).toEqual(["allow", "allow", "allow"]);
  }
  if (policy.sandboxMode === "workspace-write") expect(p.fileWrite).toBe("allow");
  // The shell is on only when code execution is allow.
  for (const feature of EXEC_FEATURES) {
    expect(policy.config[`features.${feature}`]).toBe(p.codeExecution === "allow" ? undefined : false);
  }
  // No network and no web search unless web access is allow; never forced on.
  if (p.webAccess !== "allow") {
    expect(policy.networkAccessEnabled).toBe(false);
    expect(policy.webSearchMode).toBe("disabled");
  } else {
    expect(policy.networkAccessEnabled).toBeUndefined();
    expect(policy.webSearchMode).toBeUndefined();
  }
  // `never` only at full access with no ask; only `never` / `on-request` emitted.
  expect(["never", "on-request"]).toContain(policy.approvalPolicy);
  if (policy.approvalPolicy === "never") {
    expect(policy.sandboxMode).toBe("danger-full-access");
    expect(hasAnyAsk(p)).toBe(false);
  }
  expect(policy.config.approvals_reviewer).toBe("user");
  // Codex's other built-ins follow the axes they reach.
  const off = (feature: string, isOff: boolean) => expect(policy.config[`features.${feature}`]).toBe(isOff ? false : undefined);
  for (const feature of ["hooks", "apps", "plugins", "skill_mcp_dependency_install"]) off(feature, p.codeExecution !== "allow");
  for (const feature of ["browser_use", "browser_use_external", "in_app_browser"]) off(feature, p.browserControl !== "allow" || p.webAccess !== "allow");
  off("computer_use", p.computerControl !== "allow");
  off("view_image", p.fileRead === "deny");
}

describe("resolveCodexPolicy — named rows", () => {
  it("all ask (the default) → read-only, no shell, no network, on-request, under every cap", () => {
    for (const cap of CAPS) {
      expect(resolveCodexPolicy(ALL_ASK, cap)).toEqual({
        sandboxMode: "read-only",
        approvalPolicy: "on-request",
        networkAccessEnabled: false,
        webSearchMode: "disabled",
        config: {
          approvals_reviewer: "user",
          "features.shell_tool": false,
          "features.unified_exec": false,
          "features.hooks": false,
          "features.apps": false,
          "features.plugins": false,
          "features.skill_mcp_dependency_install": false,
          "features.browser_use": false,
          "features.browser_use_external": false,
          "features.in_app_browser": false,
          "features.computer_use": false,
        },
      });
    }
  });

  it("read allow, the rest deny, under danger-full-access → read-only with no shell", () => {
    const policy = resolveCodexPolicy(perms({ fileRead: "allow" }), "danger-full-access");
    expect(policy.sandboxMode).toBe("read-only");
    expect(policy.approvalPolicy).toBe("on-request");
    expect(policy.config["features.shell_tool"]).toBe(false);
  });

  it("write + exec allow with web deny → workspace-write, shell on, network off", () => {
    const policy = resolveCodexPolicy(perms({ fileRead: "allow", fileWrite: "allow", codeExecution: "allow" }));
    expect(policy).toMatchObject({ sandboxMode: "workspace-write", approvalPolicy: "on-request", networkAccessEnabled: false, webSearchMode: "disabled" });
    expect(policy.config["features.shell_tool"]).toBeUndefined();
  });

  it("write allow, exec deny → workspace-write with no shell", () => {
    const policy = resolveCodexPolicy(perms({ fileRead: "allow", fileWrite: "allow" }), "danger-full-access");
    expect(policy.sandboxMode).toBe("workspace-write");
    expect(policy.config).toMatchObject({ "features.shell_tool": false, "features.unified_exec": false });
  });

  it("exec allow without write → read-only with a shell (no writes, no network)", () => {
    const policy = resolveCodexPolicy(perms({ fileRead: "allow", fileWrite: "ask", codeExecution: "allow" }));
    expect(policy.sandboxMode).toBe("read-only");
    expect(policy.config["features.shell_tool"]).toBeUndefined();
    expect(policy.networkAccessEnabled).toBe(false);
  });

  it("allow-all → danger-full-access + never, unless the cap narrows it", () => {
    expect(resolveCodexPolicy({ ...ALLOW_ALL, browserControl: "allow", computerControl: "allow" })).toEqual({
      sandboxMode: "danger-full-access",
      approvalPolicy: "never",
      config: { approvals_reviewer: "user" },
    });
    expect(resolveCodexPolicy(ALLOW_ALL, "danger-full-access").sandboxMode).toBe("danger-full-access");
    expect(resolveCodexPolicy(ALLOW_ALL, "workspace-write")).toMatchObject({ sandboxMode: "workspace-write", approvalPolicy: "on-request" });
    expect(resolveCodexPolicy(ALLOW_ALL, "read-only")).toMatchObject({ sandboxMode: "read-only", approvalPolicy: "on-request" });
  });

  it("browser tools need Browser control and Web access; computer use needs Computer control", () => {
    const browserNoWeb = resolveCodexPolicy({ ...ALLOW_ALL, webAccess: "deny", browserControl: "allow" }).config;
    expect(browserNoWeb).toMatchObject({ "features.browser_use": false, "features.in_app_browser": false });
    const browserAndWeb = resolveCodexPolicy({ ...ALLOW_ALL, browserControl: "allow" }).config;
    expect(browserAndWeb["features.browser_use"]).toBeUndefined();
    expect(browserAndWeb["features.computer_use"]).toBe(false);
    expect(resolveCodexPolicy({ ...ALLOW_ALL, computerControl: "allow" }).config["features.computer_use"]).toBeUndefined();
    expect(resolveCodexPolicy({ ...ALLOW_ALL, computerControl: "ask" }).config["features.computer_use"]).toBe(false);
  });

  it("view_image is off only when File read is deny", () => {
    expect(resolveCodexPolicy({ ...ALLOW_ALL, fileRead: "deny" }).config["features.view_image"]).toBe(false);
    expect(resolveCodexPolicy({ ...ALLOW_ALL, fileRead: "ask" }).config["features.view_image"]).toBeUndefined();
  });

  it("allow-all but read ask → full access with on-request", () => {
    expect(resolveCodexPolicy({ ...ALLOW_ALL, fileRead: "ask" })).toMatchObject({ sandboxMode: "danger-full-access", approvalPolicy: "on-request" });
  });

  it.each([null, undefined, {}, { fileWrite: "bogus" }] as unknown[])("absent or malformed permissions (%j) read as all ask", (value) => {
    expect(resolveCodexPolicy(value as DefaultPermissions | null)).toEqual(resolveCodexPolicy(ALL_ASK));
  });

  it("an unknown cap is ignored rather than trusted", () => {
    expect(resolveCodexPolicy(ALLOW_ALL, "bogus" as SandboxMode).sandboxMode).toBe("danger-full-access");
    expect(resolveCodexPolicy(ALL_ASK, "bogus" as SandboxMode).sandboxMode).toBe("read-only");
  });
});

describe("resolveSandboxMode / stricterTier", () => {
  it("needs write, exec and web all allow for full access", () => {
    expect(resolveSandboxMode(perms({ fileWrite: "allow", codeExecution: "allow" }))).toBe("workspace-write");
    expect(resolveSandboxMode(perms({ fileWrite: "allow", codeExecution: "allow", webAccess: "allow" }))).toBe("danger-full-access");
    expect(resolveSandboxMode(perms({ codeExecution: "allow", webAccess: "allow" }))).toBe("read-only");
    expect(resolveSandboxMode(perms({ fileWrite: "ask" }))).toBe("read-only");
  });

  it("takes the stricter tier", () => {
    expect(stricterTier("danger-full-access", "workspace-write")).toBe("workspace-write");
    expect(stricterTier("read-only", "danger-full-access")).toBe("read-only");
    expect(stricterTier("workspace-write", undefined)).toBe("workspace-write");
  });
});

describe("hasAnyAsk", () => {
  it("false when no built-in axis is 'ask'", () => {
    expect(hasAnyAsk(perms({ fileWrite: "allow", codeExecution: "allow", browserControl: "ask" }))).toBe(false);
  });

  it.each<keyof DefaultPermissions>(["fileRead", "fileWrite", "codeExecution", "webAccess"])("true when %s is 'ask'", (axis) => {
    expect(hasAnyAsk(perms({ [axis]: "ask" as PermissionLevel }))).toBe(true);
  });
});

describe("EXEC_FEATURES / BUILTIN_FEATURE_GATES", () => {
  it("are a subset of the lockdown list", () => {
    for (const feature of [...EXEC_FEATURES, ...BUILTIN_FEATURE_GATES.flatMap((gate) => gate.features)]) expect(LOCKDOWN_FEATURES).toContain(feature);
  });
});

describe("codexPolicyNote", () => {
  it("is omitted when everything is allow and nothing is capped", () => {
    expect(codexPolicyNote(ALLOW_ALL)).toBeUndefined();
    expect(codexPolicyNote(ALLOW_ALL, "danger-full-access")).toBeUndefined();
  });

  it("names each permission that is off", () => {
    const note = codexPolicyNote(ALL_ASK)!;
    expect(note).toContain("no shell (Code execution)");
    expect(note).toContain("(File write)");
    expect(note).toContain("(Web access)");
    const execOnly = codexPolicyNote({ ...ALLOW_ALL, codeExecution: "deny" })!;
    expect(execOnly).toContain("Code execution");
    expect(execOnly).not.toContain("File write");
    expect(execOnly).not.toContain("Web access");
  });

  it("absent permissions get the all-ask note", () => {
    expect(codexPolicyNote(null)).toBe(codexPolicyNote(ALL_ASK));
  });

  it("names the global setting when it is all that narrows an allow-all chat", () => {
    expect(codexPolicyNote(ALLOW_ALL, "workspace-write")).toContain('"workspace-write"');
  });
});
