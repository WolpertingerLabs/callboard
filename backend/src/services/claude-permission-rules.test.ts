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
  it("all allow: only the MCP rules", () => {
    expect(policyAskRules(perms(), NONE, ["callboard-tools", "github"])).toEqual(["mcp__*", "mcp__callboard-tools", "mcp__github"]);
  });

  it("a denied axis: every tool on it, the CLI's in-folder approvals included", () => {
    expect(policyAskRules(perms({ codeExecution: "deny" }), NONE)).toEqual(["NotebookEdit", "Bash", "PowerShell", "Monitor", "mcp__*"]);
    expect(policyAskRules(perms({ fileRead: "deny" }), NONE)).toEqual(["Read", "Glob", "Grep", "mcp__*"]);
  });

  it("an asked axis: the tools the CLI prompts for anyway, not the ones it approves in the folder", () => {
    expect(policyAskRules(perms({ codeExecution: "ask", fileRead: "ask", webAccess: "ask" }), NONE)).toEqual([
      "NotebookEdit",
      "Monitor",
      "WebFetch",
      "WebSearch",
      "mcp__*",
    ]);
  });

  it("an asked axis: a settings allow rule for a self-approved tool adds it", () => {
    const scan = { allow: ["Bash(npm test:*)", "Read"], additionalDirectories: false };
    expect(policyAskRules(perms({ codeExecution: "ask", fileRead: "ask" }), scan)).toEqual(["Read", "NotebookEdit", "Bash", "Monitor", "mcp__*"]);
  });

  it("an asked fileRead: additionalDirectories adds the read tools", () => {
    expect(policyAskRules(perms({ fileRead: "ask" }), { allow: [], additionalDirectories: true })).toEqual(["Read", "Glob", "Grep", "mcp__*"]);
  });

  it("a wildcard allow rule counts as naming every tool", () => {
    expect(policyAskRules(perms({ codeExecution: "ask" }), { allow: ["*"], additionalDirectories: false })).toContain("Bash");
  });

  it("no permissions at all reads as ask on every axis", () => {
    expect(policyAskRules(null, NONE)).toEqual(["Write", "Edit", "NotebookEdit", "Monitor", "WebFetch", "WebSearch", "mcp__*"]);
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
    expect(scanSettingsAllowRules(repo, { CLAUDE_CONFIG_DIR: home })).toEqual({ allow: ["Bash(git:*)", "Read"], additionalDirectories: true });
  });
});
