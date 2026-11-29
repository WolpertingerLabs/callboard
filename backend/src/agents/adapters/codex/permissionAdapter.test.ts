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
  codexAllowsUnconfinedTools,
  codexPolicyNote,
  codexUnconfinedToolsBlocker,
  EXEC_FEATURES,
  hasAnyAsk,
  resolveCodexPolicy,
  resolveSandboxMode,
  SANDBOX_RANK,
  stricterTier,
} from "./permissionAdapter.js";
import { LOCKDOWN_FEATURES } from "./optionsAdapter.js";
import { computerUseScopeError } from "../../../services/computer-use-policy.js";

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

const UNCONFINED_FEATURES = [
  "hooks",
  "apps",
  "plugins",
  "skill_mcp_dependency_install",
  "tool_suggest",
  "remote_plugin",
  "plugin_sharing",
  "workspace_dependencies",
  "skill_search",
];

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
  // Tools that run outside the sandbox: only when every built-in axis is Allow and the cap doesn't narrow.
  const unconfined =
    p.fileRead === "allow" &&
    p.fileWrite === "allow" &&
    p.codeExecution === "allow" &&
    p.webAccess === "allow" &&
    (cap === undefined || cap === "danger-full-access");
  expect(codexAllowsUnconfinedTools(p, cap)).toBe(unconfined);
  for (const feature of UNCONFINED_FEATURES) off(feature, !unconfined);
  for (const feature of ["browser_use", "browser_use_external", "in_app_browser"]) off(feature, p.browserControl !== "allow" || p.webAccess !== "allow");
  off("computer_use", true);
  off("view_image", p.fileRead !== "allow");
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
          "features.tool_suggest": false,
          "features.remote_plugin": false,
          "features.plugin_sharing": false,
          "features.workspace_dependencies": false,
          "features.skill_search": false,
          "features.browser_use": false,
          "features.browser_use_external": false,
          "features.in_app_browser": false,
          "features.computer_use": false,
          "features.view_image": false,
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
      config: { approvals_reviewer: "user", "features.computer_use": false },
    });
    expect(resolveCodexPolicy(ALLOW_ALL, "danger-full-access").sandboxMode).toBe("danger-full-access");
    expect(resolveCodexPolicy(ALLOW_ALL, "workspace-write")).toMatchObject({ sandboxMode: "workspace-write", approvalPolicy: "on-request" });
    expect(resolveCodexPolicy(ALLOW_ALL, "read-only")).toMatchObject({ sandboxMode: "read-only", approvalPolicy: "on-request" });
  });

  it("browser tools need Browser control and Web access", () => {
    const browserNoWeb = resolveCodexPolicy({ ...ALLOW_ALL, webAccess: "deny", browserControl: "allow" }).config;
    expect(browserNoWeb).toMatchObject({ "features.browser_use": false, "features.in_app_browser": false });
    const browserAndWeb = resolveCodexPolicy({ ...ALLOW_ALL, browserControl: "allow" }).config;
    expect(browserAndWeb["features.browser_use"]).toBeUndefined();
  });

  it("computer use is off with Computer control Allow and Code execution Deny", () => {
    const p = { ...ALLOW_ALL, computerControl: "allow" as const, codeExecution: "deny" as const };
    expect(computerUseScopeError("desktop", p)).toBeDefined();
    expect(resolveCodexPolicy(p).config["features.computer_use"]).toBe(false);
  });

  it("computer use stays off even where callboard's own desktop rule would allow the target: only a human enables one", () => {
    const p = { ...ALLOW_ALL, browserControl: "allow" as const, computerControl: "allow" as const, sandboxControl: "allow" as const };
    expect(computerUseScopeError("desktop", p)).toBeUndefined();
    expect(resolveCodexPolicy(p).config["features.computer_use"]).toBe(false);
  });

  it("view_image is on only when File read is Allow", () => {
    expect(resolveCodexPolicy({ ...ALLOW_ALL, fileRead: "deny" }).config["features.view_image"]).toBe(false);
    expect(resolveCodexPolicy({ ...ALLOW_ALL, fileRead: "ask" }).config["features.view_image"]).toBe(false);
    expect(resolveCodexPolicy(ALLOW_ALL).config["features.view_image"]).toBeUndefined();
  });

  it("hooks, apps, plugins, skill installs and tool suggestions need all four axes on Allow", () => {
    const offIn = (p: DefaultPermissions, cap?: SandboxMode) => {
      const { config } = resolveCodexPolicy(p, cap);
      for (const feature of UNCONFINED_FEATURES) expect(config[`features.${feature}`], `${feature} ${JSON.stringify(p)} ${cap}`).toBe(false);
    };
    offIn({ ...ALLOW_ALL, codeExecution: "ask" });
    for (const axis of ["fileRead", "fileWrite", "webAccess"] as const)
      for (const level of ["ask", "deny"] as const) {
        const p = { ...ALLOW_ALL, [axis]: level };
        offIn(p);
        // The shell itself stays on: it runs inside the sandbox.
        expect(resolveCodexPolicy(p).config["features.shell_tool"]).toBeUndefined();
        expect(resolveCodexPolicy(p).config["features.unified_exec"]).toBeUndefined();
      }
    // A cap that narrows the tier withholds them from an allow-all chat too.
    offIn(ALLOW_ALL, "workspace-write");
    offIn(ALLOW_ALL, "read-only");
    for (const cap of [undefined, "danger-full-access"] as const) {
      const { config } = resolveCodexPolicy(ALLOW_ALL, cap);
      for (const feature of UNCONFINED_FEATURES) expect(config[`features.${feature}`]).toBeUndefined();
    }
  });

  it("view_image and the browser tools keep their own gates with Web access denied", () => {
    const p = { ...ALLOW_ALL, webAccess: "deny" as const, browserControl: "allow" as const };
    expect(resolveCodexPolicy(p).config["features.view_image"]).toBeUndefined();
    expect(resolveCodexPolicy(p).config["features.browser_use"]).toBe(false);
  });

  it("leaves image_generation and goals alone", () => {
    for (const p of [ALL_ASK, ALLOW_ALL]) {
      expect(resolveCodexPolicy(p).config).not.toHaveProperty("features.image_generation");
      expect(resolveCodexPolicy(p).config).not.toHaveProperty("features.goals");
    }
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

describe("codexAllowsUnconfinedTools", () => {
  it.each([null, undefined, {}, { fileWrite: "bogus" }, { ...ALLOW_ALL, webAccess: "bogus" }] as unknown[])(
    "absent or malformed permissions (%j) → false",
    (value) => {
      expect(codexAllowsUnconfinedTools(value as DefaultPermissions | null)).toBe(false);
    },
  );

  it("an unknown cap is ignored", () => {
    expect(codexAllowsUnconfinedTools(ALLOW_ALL, "bogus" as SandboxMode)).toBe(true);
  });

  it("names the blocker: permissions first, then the global cap", () => {
    expect(codexUnconfinedToolsBlocker(ALLOW_ALL)).toBeUndefined();
    expect(codexUnconfinedToolsBlocker(ALLOW_ALL, "danger-full-access")).toBeUndefined();
    expect(codexUnconfinedToolsBlocker(ALLOW_ALL, "workspace-write")).toBe("globalCap");
    expect(codexUnconfinedToolsBlocker(ALLOW_ALL, "read-only")).toBe("globalCap");
    expect(codexUnconfinedToolsBlocker({ ...ALLOW_ALL, webAccess: "ask" }, "workspace-write")).toBe("permissions");
    expect(codexUnconfinedToolsBlocker(null)).toBe("permissions");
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
    expect(codexAllowsUnconfinedTools(ALLOW_ALL)).toBe(true);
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
    expect(execOnly).not.toContain("(File write)");
    expect(execOnly).not.toContain("(Web access)");
  });

  it("the shell item appears only when Code execution isn't Allow", () => {
    expect(codexPolicyNote({ ...ALLOW_ALL, webAccess: "deny" })).not.toContain("no shell");
    expect(codexPolicyNote({ ...ALLOW_ALL, codeExecution: "ask" })).toContain("no shell (Code execution)");
  });

  it.each([
    ["webAccess", "deny"],
    ["webAccess", "ask"],
    ["fileRead", "deny"],
    ["fileRead", "ask"],
    ["fileWrite", "deny"],
    ["fileWrite", "ask"],
  ] as const)("Code execution Allow with %s %s: says hooks, plugins and outside MCP servers are off", (axis, level) => {
    const note = codexPolicyNote({ ...ALLOW_ALL, [axis]: level })!;
    expect(note).toContain("hooks, apps, plugins");
    expect(note).toContain("MCP servers from plugins and the user's Codex config");
    expect(note).toContain("all on Allow");
  });

  it("an allow-all chat under a narrowing cap is told the outside tools are off", () => {
    const note = codexPolicyNote(ALLOW_ALL, "workspace-write")!;
    expect(note).toContain("hooks, apps, plugins");
    expect(note).toContain("no narrower global sandbox setting");
    expect(codexPolicyNote(ALLOW_ALL, "read-only")).toContain("hooks, apps, plugins");
  });

  it("names the browser, desktop and image tools when they're off", () => {
    const note = codexPolicyNote(ALL_ASK)!;
    expect(note).toContain("image viewer is off (File read)");
    expect(note).toContain("browser tools are off");
    expect(note).toContain("desktop control is always off");
  });

  it("an allow-all chat that wants the desktop or browser is told why Codex's own are off", () => {
    const desktop = codexPolicyNote({ ...ALLOW_ALL, computerControl: "allow" })!;
    expect(desktop).toContain("Callboard's own computer-use tools");
    // Native desktop is always off: nothing tells the model to have the user set Computer control to Allow.
    expect(desktop).not.toContain("Computer control");
    expect(desktop).not.toContain("set that permission to Allow");
    // The cap line isn't lost when the desktop line is the only other one.
    expect(codexPolicyNote({ ...ALLOW_ALL, computerControl: "allow" }, "workspace-write")).toContain('"workspace-write" sandbox');
    expect(codexPolicyNote({ ...ALLOW_ALL, browserControl: "allow", webAccess: "allow" })).toBeUndefined();
    expect(codexPolicyNote({ ...ALLOW_ALL, browserControl: "ask" })).toContain("browser tools are off");
  });

  it("absent permissions get the all-ask note", () => {
    expect(codexPolicyNote(null)).toBe(codexPolicyNote(ALL_ASK));
  });

  it("names the global setting when it lowers the tier, alongside the permission items", () => {
    const note = codexPolicyNote({ ...ALLOW_ALL, codeExecution: "ask" }, "read-only")!;
    expect(note).toContain("no shell (Code execution)");
    expect(note).toContain("file edits are blocked by Callboard's global Codex sandbox setting (read-only)");
    expect(note).not.toContain("(File write)");
    // File write not Allow: the tier is read-only anyway, so the cap adds nothing.
    expect(codexPolicyNote(ALL_ASK, "read-only")).not.toContain("global Codex sandbox setting");
    // A cap no lower than the permission tier says nothing either.
    expect(codexPolicyNote({ ...ALLOW_ALL, codeExecution: "ask" }, "workspace-write")).not.toContain("global Codex sandbox setting");
  });

  it("names the global setting when it is all that narrows an allow-all chat", () => {
    expect(codexPolicyNote(ALLOW_ALL, "workspace-write")).toContain('"workspace-write"');
  });
});
