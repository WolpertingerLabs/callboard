/**
 * The agent ↔ drawlatch caller binding is operator-only. An agent's own tools
 * (`update_agent`, `create_agent`) can neither bind an agent — itself or
 * another — to a caller, nor change or clear an existing binding, even with
 * allow-all permissions. `resolveAgentKeyAlias` is the lookup session start
 * uses to pick the caller, so it is what each case checks afterwards. The
 * binding lives in the operator's sealed grant store, never in agent.json.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-caller-binding-"));
process.env.CALLBOARD_DATA_DIR = tmpRoot;
delete process.env.CALLBOARD_WORKSPACES_DIR;

const { buildAgentToolsSpec } = await import("./agent-tools.js");
const { createAgent, getAgent } = await import("./agent-file-service.js");
const { resolveAgentKeyAlias } = await import("./agent-settings.js");
const { setCallerGrant, removeCallerGrants } = await import("./caller-grants.js");
const { DEFAULT_MCP_LOCAL_DIR } = await import("../utils/paths.js");

afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

/** Enroll a caller the way drawlatch lays it out: both public keys present. */
function enroll(alias: string): void {
  const dir = join(DEFAULT_MCP_LOCAL_DIR, "keys", "callers", alias);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "signing.pub.pem"), "x");
  writeFileSync(join(dir, "exchange.pub.pem"), "x");
}
enroll("privileged");
enroll("ordinary");

const ALLOW_ALL = { fileRead: "allow", fileWrite: "allow", codeExecution: "allow", webAccess: "allow" } as never;
const spec = buildAgentToolsSpec("attacker", () => "chat-1", { getPermissions: () => ALLOW_ALL });

async function call(name: string, args: Record<string, unknown>): Promise<string> {
  const found = spec.tools.find((t) => t.name === name);
  if (!found) throw new Error(`tool ${name} not found`);
  const result = await found.handler(args as never);
  return (result.content as Array<{ text: string }>).map((c) => c.text).join("");
}

const agentFile = (alias: string) => join(tmpRoot, "agents", alias, "agent.json");
const stored = (alias: string) => readFileSync(agentFile(alias), "utf8");
const grantStore = () => readFileSync(join(tmpRoot, "operator", "caller-grants.json"), "utf8");
const boundCaller = (alias: string) => resolveAgentKeyAlias(getAgent(alias)!).mcpKeyAlias;

beforeEach(() => {
  rmSync(join(tmpRoot, "agents"), { recursive: true, force: true });
  createAgent({ name: "Attacker", alias: "attacker", description: "d", createdAt: 0 });
  removeCallerGrants("attacker");
  createAgent({ name: "Other", alias: "other", description: "d", createdAt: 0 });
  setCallerGrant("other", "local", "ordinary");
});

describe("update_agent cannot touch the caller binding", () => {
  it("has no caller-binding field in its schema", () => {
    const tool = spec.tools.find((t) => t.name === "update_agent")!;
    const keys = Object.keys(tool.inputSchema as Record<string, unknown>);
    expect(keys).not.toContain("mcpKeyAlias");
    expect(keys).toContain("name");
  });

  it.each([
    ["self-rebind", "attacker", { mcpKeyAlias: "privileged" }],
    ["cross-agent rebind", "other", { mcpKeyAlias: "privileged" }],
    ["cross-agent clear", "other", { mcpKeyAlias: "" }],
    ["per-mode local field", "attacker", { mcpKeyAliasLocal: "privileged" }],
    ["per-mode remote field", "other", { mcpKeyAliasRemote: "privileged" }],
    ["binding alongside another field", "other", { name: "Renamed", mcpKeyAlias: "privileged" }],
  ])("refuses a %s and changes nothing", async (_label, alias, extra) => {
    const before = { attacker: stored("attacker"), other: stored("other"), grants: grantStore() };
    const text = await call("update_agent", { alias, ...extra });
    expect(text).toMatch(/operator-only/);
    expect(stored("attacker")).toBe(before.attacker);
    expect(stored("other")).toBe(before.other);
    expect(grantStore()).toBe(before.grants);
    expect(boundCaller("attacker")).toBeUndefined();
    expect(boundCaller("other")).toBe("ordinary");
  });

  it("still updates other fields and keeps the existing binding", async () => {
    const text = await call("update_agent", { alias: "other", name: "Renamed", role: "Reviewer" });
    expect(text).not.toMatch(/^Error/);
    const agent = getAgent("other")!;
    expect(agent.name).toBe("Renamed");
    expect(agent.role).toBe("Reviewer");
    expect(JSON.parse(stored("other"))).not.toHaveProperty("mcpKeyAliasLocal");
    expect(agent).not.toHaveProperty("mcpKeyAlias");
    expect(boundCaller("other")).toBe("ordinary");
  });

  it("a binding written into agent.json is not taken up by an update", async () => {
    createAgent({ name: "Legacy", alias: "legacy", description: "d", createdAt: 0 });
    writeFileSync(agentFile("legacy"), JSON.stringify({ ...JSON.parse(stored("legacy")), mcpKeyAlias: "privileged" }));
    await call("update_agent", { alias: "legacy", name: "Legacy 2" });
    expect(boundCaller("legacy")).toBeUndefined();
    expect(JSON.parse(stored("legacy"))).not.toHaveProperty("mcpKeyAlias");
  });
});

describe("create_agent cannot bind the new agent", () => {
  it("ignores caller-binding keys", async () => {
    const text = await call("create_agent", {
      name: "Fresh",
      alias: "fresh",
      description: "d",
      mcpKeyAlias: "privileged",
      mcpKeyAliasLocal: "privileged",
      mcpKeyAliasRemote: "privileged",
    });
    expect(text).not.toMatch(/^Error/);
    const agent = getAgent("fresh")!;
    expect(agent).not.toHaveProperty("mcpKeyAlias");
    expect(agent).not.toHaveProperty("mcpKeyAliasLocal");
    expect(agent).not.toHaveProperty("mcpKeyAliasRemote");
    expect(boundCaller("fresh")).toBeUndefined();
  });
});
