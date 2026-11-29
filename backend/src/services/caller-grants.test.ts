/**
 * The sealed operator grant store (caller-grants.ts): round trips, every way a
 * tampered store fails closed, file modes, removal, and the one-time
 * migration of bindings out of agent.json (agent-settings
 * `migrateCallerBindings`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type * as GrantsModule from "./caller-grants.js";

let dataDir: string;
let grants: typeof GrantsModule;
const grantsFile = () => join(dataDir, "operator", "caller-grants.json");
const keyFile = () => join(dataDir, "operator", "seal.key");

async function load(): Promise<void> {
  process.env.CALLBOARD_DATA_DIR = dataDir;
  vi.resetModules();
  grants = await import("./caller-grants.js");
}

/** A fresh process over the same data dir: nothing pinned or cached. */
async function restart(): Promise<void> {
  await load();
}

function enroll(alias: string, mode: "local" | "remote" = "local"): void {
  const dir = join(dataDir, mode === "local" ? ".drawlatch.local" : ".drawlatch.remote", "keys", "callers", alias);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "signing.pub.pem"), "x");
  writeFileSync(join(dir, "exchange.pub.pem"), "x");
}

function writeAgentJson(alias: string, extra: Record<string, unknown> = {}): void {
  const dir = join(dataDir, "agents", alias);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "agent.json"), JSON.stringify({ name: alias, alias, description: "d", createdAt: 0, ...extra }));
}
const rawAgentJson = (alias: string) => JSON.parse(readFileSync(join(dataDir, "agents", alias, "agent.json"), "utf8"));

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "callboard-caller-grants-"));
  await load();
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

describe("caller grant store", () => {
  it("sets, reads per mode, and clears a grant", () => {
    grants.setCallerGrant("bot", "local", "c1");
    grants.setCallerGrant("bot", "remote", "c2");
    expect(grants.getCallerGrant("bot", "local")).toBe("c1");
    expect(grants.getCallerGrant("bot", "remote")).toBe("c2");
    grants.setCallerGrant("bot", "local", undefined);
    expect(grants.getCallerGrant("bot", "local")).toBeUndefined();
    expect(grants.getCallerGrant("bot", "remote")).toBe("c2");
    expect(grants.getCallerGrant("other", "local")).toBeUndefined();
  });

  it("survives a restart", async () => {
    grants.setCallerGrant("bot", "local", "c1");
    await restart();
    expect(grants.getCallerGrant("bot", "local")).toBe("c1");
  });

  it("writes the directory 0700 and both files 0600", () => {
    grants.setCallerGrant("bot", "local", "c1");
    expect(statSync(join(dataDir, "operator")).mode & 0o777).toBe(0o700);
    expect(statSync(grantsFile()).mode & 0o777).toBe(0o600);
    expect(statSync(keyFile()).mode & 0o777).toBe(0o600);
  });

  it("removes an agent's grants", () => {
    grants.setCallerGrant("bot", "local", "c1");
    grants.setCallerGrant("keep", "local", "c3");
    grants.removeCallerGrants("bot");
    expect(grants.getCallerGrant("bot", "local")).toBeUndefined();
    expect(grants.getCallerGrant("keep", "local")).toBe("c3");
  });

  it("rejects invalid aliases on write", () => {
    expect(() => grants.setCallerGrant("../x", "local", "c1")).toThrow();
    expect(() => grants.setCallerGrant("bot", "local", "bad alias")).toThrow();
  });

  describe("fails closed on a store that does not verify", () => {
    const edit = (fn: (file: { grants: Record<string, Record<string, string>>; mac?: string }) => void) => {
      const file = JSON.parse(readFileSync(grantsFile(), "utf8"));
      fn(file);
      writeFileSync(grantsFile(), JSON.stringify(file));
    };

    beforeEach(() => {
      grants.setCallerGrant("bot", "local", "c1");
      grants.setCallerGrant("other", "local", "c2");
    });

    it.each([
      ["a changed caller", () => edit((f) => (f.grants.bot.local = "privileged"))],
      ["a grant moved to another agent", () => edit((f) => ((f.grants.unbound = f.grants.bot), delete f.grants.bot))],
      ["an added grant", () => edit((f) => (f.grants.unbound = { local: "privileged", grantedAt: "x" }))],
      ["a missing MAC", () => edit((f) => delete f.mac)],
      ["an empty file", () => writeFileSync(grantsFile(), "")],
      ["a corrupt key", () => writeFileSync(keyFile(), "short")],
      ["a missing key", () => rmSync(keyFile())],
    ])("%s", async (_label, tamper) => {
      tamper();
      for (const alias of ["bot", "other", "unbound"]) expect(grants.getCallerGrant(alias, "local")).toBeUndefined();
      // Also as a fresh process.
      await restart();
      for (const alias of ["bot", "other", "unbound"]) expect(grants.getCallerGrant(alias, "local")).toBeUndefined();
    });

    it("a key replaced while the daemon runs", () => {
      writeFileSync(keyFile(), Buffer.alloc(32, 7));
      expect(grants.getCallerGrant("bot", "local")).toBeUndefined();
    });

    it("an operator write after tampering keeps only that write", () => {
      edit((f) => (f.grants.bot.local = "privileged"));
      grants.setCallerGrant("third", "local", "c3");
      expect(grants.getCallerGrant("third", "local")).toBe("c3");
      expect(grants.getCallerGrant("bot", "local")).toBeUndefined();
    });
  });
});

describe("migrating bindings out of agent.json", () => {
  async function migrate(): Promise<void> {
    const { migrateCallerBindings } = await import("./agent-settings.js");
    migrateCallerBindings();
  }

  it("moves per-mode and legacy bindings of enrolled callers into the store, drops unenrolled ones, and strips agent.json", async () => {
    enroll("c1");
    enroll("c2", "remote");
    enroll("legacy");
    enroll("legacy", "remote");
    writeAgentJson("per-mode", { mcpKeyAliasLocal: "c1", mcpKeyAliasRemote: "c2" });
    writeAgentJson("legacy-agent", { mcpKeyAlias: "legacy" });
    writeAgentJson("unenrolled", { mcpKeyAliasLocal: "nobody" });
    writeAgentJson("bare");
    await migrate();
    expect(grants.getCallerGrant("per-mode", "local")).toBe("c1");
    expect(grants.getCallerGrant("per-mode", "remote")).toBe("c2");
    expect(grants.getCallerGrant("legacy-agent", "local")).toBe("legacy");
    expect(grants.getCallerGrant("legacy-agent", "remote")).toBe("legacy");
    expect(grants.getCallerGrant("unenrolled", "local")).toBeUndefined();
    for (const alias of ["per-mode", "legacy-agent", "unenrolled", "bare"]) {
      const raw = rawAgentJson(alias);
      expect(raw).not.toHaveProperty("mcpKeyAlias");
      expect(raw).not.toHaveProperty("mcpKeyAliasLocal");
      expect(raw).not.toHaveProperty("mcpKeyAliasRemote");
      expect(raw.name).toBe(alias);
    }
  });

  it("runs once: a binding written into agent.json afterwards is never migrated", async () => {
    enroll("c1");
    writeAgentJson("bot");
    await migrate();
    expect(readdirSync(join(dataDir, "operator")).sort()).toEqual(["caller-grants.json", "seal.key"]);
    writeAgentJson("bot", { mcpKeyAliasLocal: "c1" });
    await restart();
    await migrate();
    expect(grants.getCallerGrant("bot", "local")).toBeUndefined();
  });

  it("does not run when only the key exists", async () => {
    enroll("c1");
    mkdirSync(join(dataDir, "operator"), { recursive: true });
    writeFileSync(keyFile(), Buffer.alloc(32, 1));
    writeAgentJson("bot", { mcpKeyAliasLocal: "c1" });
    await migrate();
    expect(grants.getCallerGrant("bot", "local")).toBeUndefined();
  });
});

describe("who may write grants", () => {
  it("only operator paths import caller-grants", () => {
    const root = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
    const importers: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (/\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) && /caller-grants\.js["']/.test(readFileSync(path, "utf8")))
          importers.push(path.slice(root.length + 1));
      }
    };
    walk(root);
    expect(importers.sort()).toEqual(["routes/agent-export-import.ts", "services/agent-file-service.ts", "services/agent-settings.ts"]);
  });
});
