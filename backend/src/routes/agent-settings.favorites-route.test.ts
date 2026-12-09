/**
 * Route-level tests for the narrow favorites pair:
 *
 *   GET  /api/agent-settings/favorites
 *   PUT  /api/agent-settings/favorites
 *
 * Two things justify the route's existence and are what these pin down.
 *
 *  1. **It leaks nothing.** The full settings object is unredacted — `apiKey`,
 *     `authToken`, `openRouterApiKey`, `codexApiKey`, `piApiKey`. That
 *     was survivable while every caller was the Settings page, which exists to
 *     edit those fields. The New Chat launchpad is not, and it asks on every
 *     new-chat open from whatever remote device is connected. The
 *     response here is two arrays and nothing else, and the test asserts the
 *     absence by name rather than by shape, because a new credential field
 *     added to `AgentSettings` later must not quietly start shipping.
 *
 *  2. **It writes by the same rules as the main PUT.** `[]` clears, a non-array
 *     leaves the stored list alone, order survives. The star in Settings and
 *     the star on the launchpad must mean the same thing — see
 *     agent-settings.favorites.test.ts, which pins the same rules on the other
 *     handler, and `normalizeIdList`, which is now one function for both.
 *
 * Also pinned: the PUT's response is the authoritative post-write pair. The
 * client adopts it instead of keeping its optimistic copy, so a response that
 * echoed the request rather than the stored state would defeat the point.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Request, Response } from "express";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-favorites-route-"));
process.env.CALLBOARD_DATA_DIR = tmpRoot;
const SETTINGS_FILE = join(tmpRoot, "agent-settings.json");

vi.mock("../services/proxy-singleton.js", () => ({
  switchProxyMode: async () => {},
  testRemoteConnection: async () => ({ status: "connected", message: "" }),
  getConfiguredAliases: () => [],
  resetAllClients: () => {},
  resetClient: () => {},
}));
vi.mock("../services/local-daemon.js", () => ({ getLocalDaemonStatus: () => ({}), fetchDaemonHealth: async () => null }));
vi.mock("../services/sdk-info.js", () => ({ refreshSdkInfoCache: async () => {} }));
vi.mock("../services/codex-models.js", () => ({ refreshCodexModelsCache: async () => {} }));

const { agentSettingsRouter } = await import("./agent-settings.js");

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

const handlerFor = (method: Method) =>
  (agentSettingsRouter as any).stack.find((layer: any) => layer.route?.path === "/favorites" && layer.route.methods[method]).route.stack.at(-1).handle as (
    req: Request,
    res: Response,
  ) => void;

type Method = "get" | "put" | "patch";

function call(method: Method, body?: unknown): Promise<{ code: number; body: any }> {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(payload: any) {
        resolve({ code: this.statusCode, body: payload });
        return this;
      },
    };
    void handlerFor(method)({ body, headers: {}, socket: {}, query: {} } as unknown as Request, res as unknown as Response);
  });
}

const onDisk = () => JSON.parse(readFileSync(SETTINGS_FILE, "utf-8"));

/** A user with credentials configured and a few things starred. */
const STORED = {
  proxyMode: "local",
  apiKey: "sk-ant-secret",
  authToken: "tok-secret",
  openRouterApiKey: "sk-or-secret",
  codexApiKey: "sk-codex-secret",
  piApiKey: "pi-secret",
  favoriteSkills: ["release-notes", "bug-triage"],
  favoriteJobs: ["bake-devin-pr"],
};

beforeEach(() => {
  writeFileSync(SETTINGS_FILE, JSON.stringify(STORED, null, 2));
});

describe("GET /api/agent-settings/favorites", () => {
  it("returns the lists in the user's order", async () => {
    const res = await call("get");
    expect(res.code).toBe(200);
    expect(res.body).toEqual({ favoriteSkills: ["release-notes", "bug-triage"], favoriteJobs: ["bake-devin-pr"], starredSidebarFolders: [] });
  });

  it("returns ONLY the lists — no credential rides along", async () => {
    const res = await call("get");
    expect(Object.keys(res.body).sort()).toEqual(["favoriteJobs", "favoriteSkills", "starredSidebarFolders"]);
    for (const secret of ["apiKey", "authToken", "openRouterApiKey", "codexApiKey", "piApiKey"]) {
      expect(secret in res.body).toBe(false);
    }
    // Belt and braces: no stored secret VALUE appears anywhere in the payload,
    // which catches a leak through a nested object a key check would miss.
    expect(JSON.stringify(res.body)).not.toContain("secret");
  });

  it("reads an unset list back as an empty array", async () => {
    writeFileSync(SETTINGS_FILE, JSON.stringify({ proxyMode: "local" }));
    const res = await call("get");
    expect(res.body).toEqual({ favoriteSkills: [], favoriteJobs: [], starredSidebarFolders: [] });
  });
});

describe("PUT /api/agent-settings/favorites", () => {
  it("stores the list verbatim and answers with what is now on disk", async () => {
    const res = await call("put", { favoriteSkills: ["bug-triage", "release-notes", "changelog"] });
    expect(res.code).toBe(200);
    expect(onDisk().favoriteSkills).toEqual(["bug-triage", "release-notes", "changelog"]);
    // The response is the post-write pair, including the list this request did
    // not touch — it is what the client adopts as authoritative.
    expect(res.body).toEqual({ favoriteSkills: ["bug-triage", "release-notes", "changelog"], favoriteJobs: ["bake-devin-pr"], starredSidebarFolders: [] });
  });

  it("normalizes the way the main PUT does, and reports the normalized list", async () => {
    const res = await call("put", { favoriteJobs: ["  nightly  ", "", "nightly", "weekly", 7, null] });
    expect(onDisk().favoriteJobs).toEqual(["nightly", "weekly"]);
    // The client sent something else. This is why it adopts the response.
    expect(res.body.favoriteJobs).toEqual(["nightly", "weekly"]);
  });

  it("clears the setting when the last star is removed", async () => {
    const res = await call("put", { favoriteSkills: [] });
    expect("favoriteSkills" in onDisk()).toBe(false);
    expect(res.body.favoriteSkills).toEqual([]);
    expect(onDisk().favoriteJobs).toEqual(["bake-devin-pr"]);
  });

  it("leaves a stored list alone when the body sends a non-array", async () => {
    // A truncated request or an older client must not be able to say "clear".
    const res = await call("put", { favoriteSkills: null, favoriteJobs: "bake-devin-pr" });
    expect(onDisk().favoriteSkills).toEqual(["release-notes", "bug-triage"]);
    expect(onDisk().favoriteJobs).toEqual(["bake-devin-pr"]);
    expect(res.body).toEqual({ favoriteSkills: ["release-notes", "bug-triage"], favoriteJobs: ["bake-devin-pr"], starredSidebarFolders: [] });
  });

  it("ignores every other settings field in the body", async () => {
    // The narrow route is narrow in both directions: it is not a second way to
    // write an API key.
    await call("put", { favoriteSkills: ["changelog"], apiKey: "sk-ant-injected", proxyMode: "remote" });
    expect(onDisk().apiKey).toBe("sk-ant-secret");
    expect(onDisk().proxyMode).toBe("local");
    expect(onDisk().favoriteSkills).toEqual(["changelog"]);
  });

  it("does not leak credentials in its response either", async () => {
    const res = await call("put", { favoriteSkills: ["changelog"] });
    expect(Object.keys(res.body).sort()).toEqual(["favoriteJobs", "favoriteSkills", "starredSidebarFolders"]);
    expect(JSON.stringify(res.body)).not.toContain("secret");
  });

  it("tolerates an empty body", async () => {
    const res = await call("put", {});
    expect(res.code).toBe(200);
    expect(res.body).toEqual({ favoriteSkills: ["release-notes", "bug-triage"], favoriteJobs: ["bake-devin-pr"], starredSidebarFolders: [] });
  });
});

/**
 * The delta write, which exists because the whole-list write is unsafe from a
 * client that has two tabs open — and on a remote-access tool, two tabs open is
 * the normal shape, not an edge case.
 *
 * The first test is the reproduction that stopped the merge, transcribed: the
 * stale tab's request carries the id its user clicked and nothing else, so the
 * favorite the *other* tab removed cannot come back and the favorite neither
 * tab mentioned cannot go away. That is the whole property, and it belongs
 * here rather than in the client, because it is the server applying the delta
 * to its own current state that makes it true.
 */
describe("PATCH /api/agent-settings/favorites", () => {
  it("applies the add to the STORED list, not to the client's snapshot", async () => {
    // Tab A has already un-starred "bug-triage" (stored list is now one entry).
    await call("put", { favoriteSkills: ["release-notes"] });

    // Tab B still believes the list is ["release-notes", "bug-triage"] and the
    // user stars a third skill. Under PUT it would send all three and resurrect
    // the entry A deleted; the delta names only what was clicked.
    const res = await call("patch", { skills: { add: ["dep-audit"] } });

    expect(res.code).toBe(200);
    expect(onDisk().favoriteSkills).toEqual(["release-notes", "dep-audit"]);
    expect(res.body.favoriteSkills).toEqual(["release-notes", "dep-audit"]);
  });

  it("removes only the named id, leaving entries the client never knew about", async () => {
    // The other half of the same failure: a stale tab un-starring one thing
    // used to write its entire (short) snapshot over a longer list.
    await call("put", { favoriteSkills: ["release-notes", "bug-triage", "dep-audit"] });

    const res = await call("patch", { skills: { remove: ["bug-triage"] } });

    expect(onDisk().favoriteSkills).toEqual(["release-notes", "dep-audit"]);
    expect(res.body.favoriteSkills).toEqual(["release-notes", "dep-audit"]);
  });

  it("appends an add and does not duplicate one already present", async () => {
    // Order is the display order, so a re-add must not reshuffle the list.
    const res = await call("patch", { skills: { add: ["release-notes", "changelog"] } });

    expect(res.body.favoriteSkills).toEqual(["release-notes", "bug-triage", "changelog"]);
  });

  it("ignores a remove for an id that is not there", async () => {
    const res = await call("patch", { skills: { remove: ["never-starred"] } });

    expect(res.body.favoriteSkills).toEqual(["release-notes", "bug-triage"]);
  });

  it("treats an id named in both as an add", async () => {
    const res = await call("patch", { skills: { add: ["bug-triage"], remove: ["bug-triage"] } });

    // Removed then re-added: present, at the end. The alternative reading makes
    // "add" a no-op, which no caller could ever want.
    expect(res.body.favoriteSkills).toEqual(["release-notes", "bug-triage"]);
  });

  it("touches only the side the request names", async () => {
    const res = await call("patch", { jobs: { add: ["nightly"] } });

    expect(onDisk().favoriteSkills).toEqual(["release-notes", "bug-triage"]);
    expect(res.body).toEqual({ favoriteSkills: ["release-notes", "bug-triage"], favoriteJobs: ["bake-devin-pr", "nightly"], starredSidebarFolders: [] });
  });

  it("handles both sides in one request", async () => {
    // What "unpin everything that no longer exists" sends: one request, one
    // authoritative answer.
    const res = await call("patch", { skills: { remove: ["release-notes"] }, jobs: { remove: ["bake-devin-pr"] } });

    expect(res.body).toEqual({ favoriteSkills: ["bug-triage"], favoriteJobs: [], starredSidebarFolders: [] });
  });

  it("clears the setting when the delta empties a list", async () => {
    const res = await call("patch", { jobs: { remove: ["bake-devin-pr"] } });

    expect("favoriteJobs" in onDisk()).toBe(false);
    expect(res.body.favoriteJobs).toEqual([]);
  });

  it("normalizes ids the way the other writes do", async () => {
    const res = await call("patch", { skills: { add: ["  changelog  ", "", "  ", 7, null, "changelog"] } });

    expect(res.body.favoriteSkills).toEqual(["release-notes", "bug-triage", "changelog"]);
  });

  it("changes nothing on a malformed or empty delta", async () => {
    // A truncated request must not be able to mean anything. Same reasoning as
    // the PUT's non-array guard.
    for (const body of [{}, { skills: null }, { skills: [] }, { skills: { add: "release-notes" } }, { skills: {} }, undefined]) {
      const res = await call("patch", body);
      expect(res.code).toBe(200);
      expect(res.body).toEqual({ favoriteSkills: ["release-notes", "bug-triage"], favoriteJobs: ["bake-devin-pr"], starredSidebarFolders: [] });
    }
  });

  it("is as narrow as the PUT in both directions", async () => {
    const res = await call("patch", { skills: { add: ["changelog"] }, apiKey: "sk-ant-injected", proxyMode: "remote" });

    expect(onDisk().apiKey).toBe("sk-ant-secret");
    expect(onDisk().proxyMode).toBe("local");
    expect(Object.keys(res.body).sort()).toEqual(["favoriteJobs", "favoriteSkills", "starredSidebarFolders"]);
    expect(JSON.stringify(res.body)).not.toContain("secret");
  });
});

/**
 * The `folders` side: the stars in "Move to folder". Same delta protocol, but
 * names are sidebar folders, so they are validated and matched by the folder
 * rules (`parseSidebarFolder`, `sameSidebarFolder`) rather than as ids.
 */
describe("PATCH /api/agent-settings/favorites — starred sidebar folders", () => {
  it("stars a folder against the stored list and answers with what is on disk", async () => {
    writeFileSync(SETTINGS_FILE, JSON.stringify({ ...STORED, starredSidebarFolders: ["Work"] }));

    const res = await call("patch", { folders: { add: ["Side projects"] } });

    expect(res.code).toBe(200);
    expect(onDisk().starredSidebarFolders).toEqual(["Work", "Side projects"]);
    expect(res.body.starredSidebarFolders).toEqual(["Work", "Side projects"]);
    // The other lists are untouched.
    expect(res.body.favoriteSkills).toEqual(["release-notes", "bug-triage"]);
  });

  it("is returned by GET", async () => {
    writeFileSync(SETTINGS_FILE, JSON.stringify({ ...STORED, starredSidebarFolders: ["Work"] }));
    expect((await call("get")).body.starredSidebarFolders).toEqual(["Work"]);
  });

  it("matches case-insensitively: no duplicate spelling on add, any spelling removes", async () => {
    writeFileSync(SETTINGS_FILE, JSON.stringify({ ...STORED, starredSidebarFolders: ["Work", "Alpha"] }));

    expect((await call("patch", { folders: { add: ["WORK"] } })).body.starredSidebarFolders).toEqual(["Work", "Alpha"]);
    expect((await call("patch", { folders: { remove: ["work"] } })).body.starredSidebarFolders).toEqual(["Alpha"]);
  });

  it("trims, and drops names the folder route would refuse", async () => {
    const res = await call("patch", { folders: { add: ["  Work  ", "bad\u0007name", "x".repeat(65), "", 7] } });

    expect(res.body.starredSidebarFolders).toEqual(["Work"]);
  });

  it("clears the setting when the last star is removed", async () => {
    writeFileSync(SETTINGS_FILE, JSON.stringify({ ...STORED, starredSidebarFolders: ["Work"] }));

    const res = await call("patch", { folders: { remove: ["Work"] } });

    expect("starredSidebarFolders" in onDisk()).toBe(false);
    expect(res.body.starredSidebarFolders).toEqual([]);
  });

  it("leaves the stars alone on a skills-only delta or a malformed folders side", async () => {
    writeFileSync(SETTINGS_FILE, JSON.stringify({ ...STORED, starredSidebarFolders: ["Work"] }));

    for (const body of [{ skills: { add: ["changelog"] } }, { folders: null }, { folders: ["Work"] }, { folders: {} }]) {
      expect((await call("patch", body)).body.starredSidebarFolders).toEqual(["Work"]);
    }
    expect(onDisk().starredSidebarFolders).toEqual(["Work"]);
  });

  it("cannot be written by the PUT", async () => {
    writeFileSync(SETTINGS_FILE, JSON.stringify({ ...STORED, starredSidebarFolders: ["Work"] }));

    await call("put", { starredSidebarFolders: [] });

    expect(onDisk().starredSidebarFolders).toEqual(["Work"]);
  });
});
