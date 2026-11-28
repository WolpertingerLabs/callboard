/**
 * A drawlatch caller alias (and a connection alias under it) becomes a path in
 * the key store and the event log. Each such site refuses a traversal alias, or
 * a symlink that would carry the path outside its root, and touches nothing
 * outside: key lookup, caller deletion, event append and the event readers,
 * plus the `/api/proxy` routes that take an alias from the query.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-caller-paths-"));
const dataDir = join(tmpRoot, "data");
process.env.CALLBOARD_DATA_DIR = dataDir;

const { CALLER_ALIAS_REGEX } = await import("@wolpertingerlabs/drawlatch/remote/caller-bootstrap");
const { callerKeysDir, callerChildDir, connectionChildDir, isValidCallerAlias, InvalidCallerAliasError } = await import("./caller-paths.js");
const { appendEvent, getEvents, getAllEvents, listEventSources } = await import("./event-log.js");
const { getProxy } = await import("./proxy-singleton.js");
const { deleteEnrolledCaller } = await import("./agent-settings.js");
const { proxyRouter } = await import("../routes/proxy.js");
const { DEFAULT_MCP_LOCAL_DIR } = await import("../utils/paths.js");

const eventsDir = join(dataDir, "events");
const keysDir = join(DEFAULT_MCP_LOCAL_DIR, "keys");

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

/** Key material outside keys/callers/ that a traversal alias would reach. */
function plantKeys(dir: string): void {
  mkdirSync(dir, { recursive: true });
  for (const f of ["signing.key.pem", "signing.pub.pem", "exchange.pub.pem"]) writeFileSync(join(dir, f), "x");
}

let server: Server;
let baseUrl = "";

beforeAll(async () => {
  mkdirSync(join(keysDir, "callers"), { recursive: true });
  plantKeys(join(keysDir, "server"));
  plantKeys(join(keysDir, "victim"));
  plantKeys(join(tmpRoot, "outside-keys"));
  symlinkSync(join(tmpRoot, "outside-keys"), join(keysDir, "callers", "linked"));
  // events/<caller>/<source>/events.jsonl outside the events dir
  mkdirSync(join(dataDir, "x", "src"), { recursive: true });
  writeFileSync(join(dataDir, "x", "src", "events.jsonl"), JSON.stringify({ id: 1, storedAt: 1, source: "src" }) + "\n");
  mkdirSync(join(eventsDir, "ok-caller", "real"), { recursive: true });

  const app = express();
  app.use("/api/proxy", proxyRouter);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server?.close();
  rmSync(tmpRoot, { recursive: true, force: true });
});

const TRAVERSALS = ["..", "../victim", "../../x", "a/../../x", "..\\x", "", ".hidden", "-lead"];

describe("caller-paths", () => {
  it("uses drawlatch's caller-alias rule", () => {
    for (const a of ["default", "my-agent_1", "A1", ...TRAVERSALS, "a/b", "a b"]) {
      expect(isValidCallerAlias(a)).toBe(CALLER_ALIAS_REGEX.test(a));
    }
    expect(isValidCallerAlias(7)).toBe(false);
  });

  it.each(TRAVERSALS)("refuses caller alias %j", (alias) => {
    expect(() => callerKeysDir(DEFAULT_MCP_LOCAL_DIR, alias)).toThrow(InvalidCallerAliasError);
    expect(() => callerChildDir(eventsDir, alias)).toThrow(InvalidCallerAliasError);
  });

  it.each(["..", ".", "", "a/b", "a\\b", "a\0b"])("refuses connection alias %j", (source) => {
    expect(() => connectionChildDir(join(eventsDir, "ok-caller"), source)).toThrow(InvalidCallerAliasError);
  });

  it("refuses a caller key dir that is a symlink to outside", () => {
    expect(() => callerKeysDir(DEFAULT_MCP_LOCAL_DIR, "linked")).toThrow(InvalidCallerAliasError);
  });

  it("refuses any symlink, including a dangling one and one pointing inside the root", () => {
    symlinkSync(join(tmpRoot, "does-not-exist"), join(keysDir, "callers", "dangling"));
    symlinkSync(join(keysDir, "callers", "ok-sibling"), join(keysDir, "callers", "inside-link"));
    mkdirSync(join(keysDir, "callers", "ok-sibling"));
    mkdirSync(join(eventsDir, "ok-caller"), { recursive: true });
    symlinkSync(join(tmpRoot, "nowhere"), join(eventsDir, "ok-caller", "dangling-src"));
    expect(() => callerKeysDir(DEFAULT_MCP_LOCAL_DIR, "dangling")).toThrow(/symlink/);
    expect(() => callerKeysDir(DEFAULT_MCP_LOCAL_DIR, "inside-link")).toThrow(/symlink/);
    expect(() => connectionChildDir(join(eventsDir, "ok-caller"), "dangling-src")).toThrow(/symlink/);
    const before = snapshot(tmpRoot);
    expect(appendEvent({ id: 2, receivedAt: "t", callerAlias: "ok-caller", source: "dangling-src", eventType: "e", data: {} })).toBeNull();
    expect(snapshot(tmpRoot)).toEqual(before);
    expect(existsSync(join(tmpRoot, "nowhere"))).toBe(false);
  });

  it("accepts a well-formed alias", () => {
    expect(callerKeysDir(DEFAULT_MCP_LOCAL_DIR, "ok-caller")).toBe(join(keysDir, "callers", "ok-caller"));
  });
});

describe("key store", () => {
  it.each(["../victim", "../server", "linked"])("getProxy(%j) finds no keys", (alias) => {
    expect(getProxy(alias)).toBeNull();
  });

  it.each(["../victim", "..", "linked"])("deleteEnrolledCaller(%j) removes nothing", (alias) => {
    const before = snapshot(tmpRoot);
    expect(deleteEnrolledCaller(alias, "local").status).toBe("not_found");
    expect(snapshot(tmpRoot)).toEqual(before);
  });
});

describe("event log", () => {
  const event = (callerAlias: string, source: string) => ({ id: 1, receivedAt: "t", callerAlias, source, eventType: "e", data: {} });

  it.each([
    ["../x", "src"],
    ["../../x", "src"],
    ["ok-caller", ".."],
    ["ok-caller", "../../x"],
  ])("appendEvent(%j, %j) stores nothing", (caller, source) => {
    const before = snapshot(tmpRoot);
    expect(appendEvent(event(caller, source))).toBeNull();
    expect(snapshot(tmpRoot)).toEqual(before);
  });

  it("the readers return nothing for a traversal alias (the planted file is never read)", () => {
    expect(getEvents("../x", "src")).toEqual([]);
    expect(getEvents("ok-caller", "../../x/src")).toEqual([]);
    expect(getAllEvents("../x")).toEqual([]);
    expect(listEventSources("../x")).toEqual([]);
  });

  it("still stores and reads a well-formed caller/connection", () => {
    expect(appendEvent(event("ok-caller", "real"))).not.toBeNull();
    expect(getEvents("ok-caller", "real")).toHaveLength(1);
    expect(listEventSources("ok-caller")).toEqual(["real"]);
    expect(existsSync(join(eventsDir, "ok-caller", "real", "events.jsonl"))).toBe(true);
  });
});

describe("/api/proxy routes", () => {
  it.each([
    "/routes?alias=..%2Fvictim",
    "/ingestors?alias=..%2Fvictim",
    "/events?caller=..%2Fx",
    "/events/src?caller=..%2Fx",
    "/events/..%2F..%2Fx%2Fsrc?caller=ok-caller",
  ])("GET %s is a 400", async (path) => {
    const res = await fetch(`${baseUrl}/api/proxy${path}`);
    expect(res.status).toBe(400);
  });

  it("a well-formed caller still reads its events", async () => {
    const res = await fetch(`${baseUrl}/api/proxy/events?caller=ok-caller`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { sources: string[] }).sources).toEqual(["real"]);
  });
});
