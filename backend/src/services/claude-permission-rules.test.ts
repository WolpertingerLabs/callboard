import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_TOOL_NAMES } from "@anthropic-ai/claude-agent-sdk";
import type { DefaultPermissions } from "shared/types/index.js";
import { CLAUDE_POLICY_TOOL_NAMES, policyAskRules, scanSettingsAllowRules, withPolicyPermissionRules } from "./claude-permission-rules.js";
import { categorizeClaudeTool } from "../agents/adapters/claude-code/permissionAdapter.js";

const perms = (over: Partial<DefaultPermissions> = {}): DefaultPermissions => ({
  fileRead: "allow",
  fileWrite: "allow",
  codeExecution: "allow",
  webAccess: "allow",
  browserControl: "deny",
  computerControl: "deny",
  sandboxControl: "deny",
  ...over,
});
const NONE = { allow: [], additionalDirectories: false };

describe("CLAUDE_POLICY_TOOL_NAMES", () => {
  it("are current CLI tool names, each on a real axis", () => {
    for (const name of CLAUDE_POLICY_TOOL_NAMES) {
      expect(BUILTIN_TOOL_NAMES as readonly string[], name).toContain(name);
      expect(["fileRead", "fileWrite", "codeExecution", "webAccess"], name).toContain(categorizeClaudeTool(name));
    }
  });
});

describe("policyAskRules", () => {
  const EVERY: string[] = [...CLAUDE_POLICY_TOOL_NAMES];
  const PROMPTED_ANYWAY = ["Write", "Edit", "NotebookEdit", "Monitor", "WebFetch", "WebSearch"];

  it("all allow: every gated built-in and every MCP tool — canUseTool answers at once, and a mid-run deny holds", () => {
    expect(policyAskRules(perms(), NONE, ["callboard-tools", "github"])).toEqual([...EVERY, "mcp__*", "mcp__callboard-tools", "mcp__github"]);
  });

  it("a denied axis: every tool, the CLI's in-folder approvals included", () => {
    expect(policyAskRules(perms({ codeExecution: "deny" }), NONE)).toEqual([...EVERY, "mcp__*"]);
    expect(policyAskRules(perms({ fileRead: "deny" }), NONE)).toEqual([...EVERY, "mcp__*"]);
  });

  it("an asked axis with nothing in the settings: the CLI keeps its in-folder approvals (no prompt flood)", () => {
    expect(policyAskRules(null, NONE)).toEqual([...PROMPTED_ANYWAY, "mcp__*"]);
    expect(policyAskRules(perms({ fileRead: "ask" }), NONE)).toEqual(EVERY.filter((t) => !["Read", "Glob", "Grep"].includes(t)).concat("mcp__*"));
  });

  // The #628 review's B1: a rule's text does not say which tools it reaches.
  it.each([
    ["Edit(//etc/**) (approves Read on that path)", { allow: ["Edit(//etc/**)"], additionalDirectories: false }],
    ["Read(//etc/**) (approves `Bash cat` on that path)", { allow: ["Read(//etc/**)"], additionalDirectories: false }],
    ["additionalDirectories (approves `Bash cat` there)", { allow: [], additionalDirectories: true }],
    ["any allow rule at all", { allow: ["WebFetch(domain:example.com)"], additionalDirectories: false }],
    ["a PreToolUse hook (may answer allow)", { allow: [], additionalDirectories: false, preToolUseHooks: true }],
  ])("an asked axis + %s: every gated built-in", (_label, scan) => {
    expect(policyAskRules(null, scan)).toEqual([...EVERY, "mcp__*"]);
  });
});

describe("withPolicyPermissionRules", () => {
  it("builds a settings object from nothing", () => {
    expect(withPolicyPermissionRules(undefined, ["Bash", "mcp__*"])).toEqual({ permissions: { ask: ["Bash", "mcp__*"] } });
  });

  it("composes with another flag-tier settings object (e.g. the H-02 repo lockdown), keeping its keys and rules", () => {
    const lockdown = { disableAllHooks: true, apiKeyHelper: "", disabledMcpjsonServers: ["evil"], permissions: { deny: ["WebFetch"], ask: ["Edit"] } };
    const merged = withPolicyPermissionRules(lockdown, ["Edit", "Bash"]);
    expect(merged).toEqual({
      disableAllHooks: true,
      apiKeyHelper: "",
      disabledMcpjsonServers: ["evil"],
      permissions: { deny: ["WebFetch"], ask: ["Edit", "Bash"] },
    });
    expect(lockdown.permissions.ask).toEqual(["Edit"]);
  });

  it("adds only string arrays — an invalid value would make the CLI drop the whole layer", () => {
    const merged = withPolicyPermissionRules(undefined, policyAskRules(null, { allow: ["*"], additionalDirectories: true }, ["x"]));
    expect(Object.keys(merged)).toEqual(["permissions"]);
    expect(Object.keys(merged.permissions!)).toEqual(["ask"]);
    expect(merged.permissions!.ask!.every((r) => typeof r === "string" && r.length > 0)).toBe(true);
  });
});

describe("scanSettingsAllowRules", () => {
  it("reads the user file and the folder's (and its parents') project and local files", () => {
    const root = mkdtempSync(join(tmpdir(), "cb-settings-scan-"));
    const home = join(root, "home", ".claude");
    const repo = join(root, "repo", "sub");
    mkdirSync(home, { recursive: true });
    mkdirSync(join(repo, ".claude"), { recursive: true });
    mkdirSync(join(root, "repo", ".claude"), { recursive: true });
    writeFileSync(join(home, "settings.json"), JSON.stringify({ permissions: { allow: ["Bash(git:*)"] } }));
    writeFileSync(join(repo, ".claude", "settings.json"), JSON.stringify({ permissions: { allow: ["Read"] } }));
    writeFileSync(join(repo, ".claude", "settings.local.json"), "{ not json");
    writeFileSync(join(root, "repo", ".claude", "settings.local.json"), JSON.stringify({ permissions: { additionalDirectories: ["/etc"] } }));
    expect(scanSettingsAllowRules(repo, { CLAUDE_CONFIG_DIR: home })).toMatchObject({
      allow: expect.arrayContaining(["Bash(git:*)", "Read"]),
      additionalDirectories: true,
    });
  });

  it("counts PreToolUse hooks, and reads an unparseable file as able to approve anything", () => {
    const root = mkdtempSync(join(tmpdir(), "cb-settings-scan2-"));
    const home = join(root, "home", ".claude");
    const repo = join(root, "repo");
    mkdirSync(home, { recursive: true });
    mkdirSync(join(repo, ".claude"), { recursive: true });
    writeFileSync(join(home, "settings.json"), JSON.stringify({ hooks: { PreToolUse: [] } }));
    expect(scanSettingsAllowRules(repo, { CLAUDE_CONFIG_DIR: home })).toEqual({ allow: [], additionalDirectories: false, preToolUseHooks: true });
    writeFileSync(join(home, "settings.json"), "{ nope");
    expect(policyAskRules(null, scanSettingsAllowRules(repo, { CLAUDE_CONFIG_DIR: home }))).toContain("Bash");
  });
});
