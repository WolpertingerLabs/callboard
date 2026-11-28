/**
 * The alias guard in agent-file-service is the one place an agent alias
 * becomes a path. Every exported path-producing or mutating function refuses a
 * traversal or symlinked alias; the read-only lookups report "not found"
 * instead. The activity, cron-job and trigger stores build their paths through
 * it, and so do the agent tools that take an alias argument.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-agent-fs-"));
const dataDir = join(tmpRoot, "data");
process.env.CALLBOARD_DATA_DIR = dataDir;
delete process.env.CALLBOARD_WORKSPACES_DIR;

const fileService = await import("./agent-file-service.js");
const { InvalidAgentAliasError } = fileService;
const { appendActivity, getActivity } = await import("./agent-activity.js");
const { createCronJob, listCronJobs } = await import("./agent-cron-jobs.js");
const { createTrigger, listTriggers } = await import("./agent-triggers.js");
const { buildAgentToolsSpec } = await import("./agent-tools.js");

const agentsDir = join(dataDir, "agents");
const workspacesDir = join(dataDir, "agent-workspaces");
const outside = join(tmpRoot, "outside");

/** Every path under `root` (symlinks not followed) with file contents. */
function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      const rel = p.slice(root.length);
      if (entry.isSymbolicLink()) out[rel] = "<symlink>";
      else if (entry.isDirectory()) {
        out[rel] = "<dir>";
        walk(p);
      } else out[rel] = readFileSync(p, "utf8");
    }
  };
  walk(root);
  return out;
}

beforeAll(() => {
  mkdirSync(workspacesDir, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "agent.json"), JSON.stringify({ name: "O", alias: "linked", description: "d", createdAt: 0 }));
  symlinkSync(outside, join(agentsDir, "linked"));
  fileService.createAgent({ name: "W", alias: "ws-linked", description: "d", createdAt: 0 });
  symlinkSync(outside, join(workspacesDir, "ws-linked"));
});

afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

const TRAVERSALS: unknown[] = ["../outside", "../../outside", "a/../../outside", "..", "/abs", "", 7, null];
const config = (alias: unknown) => ({ name: "N", alias, description: "d", createdAt: 0 }) as never;

describe("agent-file-service", () => {
  it.each(TRAVERSALS)("refuses alias %j in every path-producing or mutating function", (alias) => {
    const before = snapshot(tmpRoot);
    for (const fn of [
      () => fileService.getAgentDataDir(alias as string),
      () => fileService.getAgentWorkspacePath(alias as string),
      () => fileService.ensureAgentWorkspaceDir(alias as string),
      () => fileService.deleteAgent(alias as string),
      () => fileService.createAgent(config(alias)),
      () => fileService.assertValidAlias(alias),
    ]) {
      expect(fn).toThrow(InvalidAgentAliasError);
    }
    expect(fileService.agentExists(alias as string)).toBe(false);
    expect(fileService.getAgent(alias as string)).toBeUndefined();
    expect(snapshot(tmpRoot)).toEqual(before);
  });

  it("refuses a symlinked agent dir; the lookups report it as absent", () => {
    const before = snapshot(tmpRoot);
    expect(() => fileService.getAgentDataDir("linked")).toThrow(InvalidAgentAliasError);
    expect(() => fileService.createAgent(config("linked"))).toThrow(InvalidAgentAliasError);
    expect(() => fileService.deleteAgent("linked")).toThrow(InvalidAgentAliasError);
    expect(fileService.agentExists("linked")).toBe(false);
    expect(fileService.getAgent("linked")).toBeUndefined();
    expect(fileService.listAgents().map((a) => a.alias)).not.toContain("linked");
    expect(snapshot(tmpRoot)).toEqual(before);
  });

  it("refuses a symlinked workspace dir, and deleteAgent then removes nothing", () => {
    const before = snapshot(tmpRoot);
    expect(() => fileService.getAgentWorkspacePath("ws-linked")).toThrow(InvalidAgentAliasError);
    expect(() => fileService.ensureAgentWorkspaceDir("ws-linked")).toThrow(InvalidAgentAliasError);
    expect(() => fileService.deleteAgent("ws-linked")).toThrow(InvalidAgentAliasError);
    expect(snapshot(tmpRoot)).toEqual(before);
  });

  it("skips an agent.json whose alias doesn't match its directory", () => {
    mkdirSync(join(agentsDir, "forged"), { recursive: true });
    writeFileSync(join(agentsDir, "forged", "agent.json"), JSON.stringify({ name: "F", alias: "ws-linked", description: "d", createdAt: 0 }));
    expect(fileService.getAgent("forged")).toBeUndefined();
    const listed = fileService.listAgents().map((a) => a.alias);
    expect(listed).not.toContain("forged");
    expect(listed.filter((a) => a === "ws-linked")).toHaveLength(1);
  });

  it("still serves a well-formed agent", () => {
    fileService.createAgent(config("good-agent"));
    expect(fileService.agentExists("good-agent")).toBe(true);
    expect(fileService.getAgent("good-agent")?.alias).toBe("good-agent");
    expect(fileService.ensureAgentWorkspaceDir("good-agent")).toBe(join(workspacesDir, "good-agent"));
  });
});

describe("activity, cron-job and trigger stores", () => {
  it.each(["../outside", "../../outside", "linked"])("refuse alias %s and write nothing", (alias) => {
    const before = snapshot(tmpRoot);
    expect(() => appendActivity(alias, { type: "system", message: "m" })).toThrow(InvalidAgentAliasError);
    expect(() => getActivity(alias)).toThrow(InvalidAgentAliasError);
    expect(() => createCronJob(alias, { name: "j" } as never)).toThrow(InvalidAgentAliasError);
    expect(() => listCronJobs(alias)).toThrow(InvalidAgentAliasError);
    expect(() => createTrigger(alias, { name: "t" } as never)).toThrow(InvalidAgentAliasError);
    expect(() => listTriggers(alias)).toThrow(InvalidAgentAliasError);
    expect(snapshot(tmpRoot)).toEqual(before);
  });
});

describe("agent tools with a traversal alias", () => {
  const spec = buildAgentToolsSpec("good-agent", undefined, {
    getPermissions: () => ({ fileRead: "allow", fileWrite: "allow", codeExecution: "allow", webAccess: "allow" }) as never,
  });
  async function call(name: string, args: Record<string, unknown>): Promise<string> {
    const found = spec.tools.find((t) => t.name === name);
    if (!found) throw new Error(`tool ${name} not found`);
    const result = await found.handler(args as never);
    return (result.content as Array<{ text: string }>).map((c) => c.text).join("");
  }

  it.each([
    ["talk_to_agent", { targetAlias: "../../outside", message: "hi" }],
    ["deploy_agent", { targetAlias: "../../outside", prompt: "hi" }],
    ["get_agent_info", { alias: "../../outside" }],
    ["update_agent", { alias: "../../outside", name: "x" }],
    ["update_agent", { alias: "linked", name: "x" }],
  ])("%s refuses and creates nothing", async (name, args) => {
    const before = snapshot(tmpRoot);
    const text = await call(name, args);
    expect(text).toMatch(/Invalid agent alias|not found/);
    expect(snapshot(tmpRoot)).toEqual(before);
  });
});

describe("listAgents with a corrupt agent.json", () => {
  it("skips the unreadable entry and lists the rest", () => {
    mkdirSync(join(agentsDir, "corrupt"), { recursive: true });
    writeFileSync(join(agentsDir, "corrupt", "agent.json"), "{ not json");
    const listed = fileService.listAgents().map((a) => a.alias);
    expect(listed).toContain("good-agent");
    expect(listed).not.toContain("corrupt");
    rmSync(join(agentsDir, "corrupt"), { recursive: true, force: true });
  });
});

describe("provisionAgent", () => {
  it("checks every path before writing: a symlink at the workspace path leaves no agent behind", () => {
    symlinkSync(outside, join(workspacesDir, "pre-linked"));
    const before = snapshot(tmpRoot);
    expect(() => fileService.provisionAgent(config("pre-linked"))).toThrow(InvalidAgentAliasError);
    expect(snapshot(tmpRoot)).toEqual(before);
    expect(fileService.agentExists("pre-linked")).toBe(false);
  });

  it("rolls back the config and the workspace it created when setup fails", () => {
    const before = snapshot(tmpRoot);
    expect(() =>
      fileService.provisionAgent(config("half-made"), (ws) => {
        writeFileSync(join(ws, "SOUL.md"), "x");
        throw new Error("scaffold failed");
      }),
    ).toThrow("scaffold failed");
    expect(snapshot(tmpRoot)).toEqual(before);
  });

  it("keeps a workspace that already existed when rolling back", () => {
    mkdirSync(join(workspacesDir, "kept-ws"));
    writeFileSync(join(workspacesDir, "kept-ws", "notes.md"), "mine");
    expect(() =>
      fileService.provisionAgent(config("kept-ws"), () => {
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(readFileSync(join(workspacesDir, "kept-ws", "notes.md"), "utf8")).toBe("mine");
    expect(fileService.agentExists("kept-ws")).toBe(false);
  });

  it("creates the config and workspace on success", () => {
    expect(fileService.provisionAgent(config("provisioned"))).toBe(join(workspacesDir, "provisioned"));
    expect(fileService.getAgent("provisioned")?.alias).toBe("provisioned");
  });
});

describe("create_agent tool", () => {
  it("refuses when a symlink already sits at the workspace path, and leaves no agent behind", async () => {
    symlinkSync(outside, join(workspacesDir, "tool-linked"));
    const spec = buildAgentToolsSpec("good-agent", undefined, {
      getPermissions: () => ({ fileRead: "allow", fileWrite: "allow", codeExecution: "allow", webAccess: "allow" }) as never,
    });
    const before = snapshot(tmpRoot);
    const result = await spec.tools.find((t) => t.name === "create_agent")!.handler({ name: "T", alias: "tool-linked", description: "d" } as never);
    expect((result.content as Array<{ text: string }>)[0].text).toMatch(/^Error/);
    expect(snapshot(tmpRoot)).toEqual(before);
  });
});
