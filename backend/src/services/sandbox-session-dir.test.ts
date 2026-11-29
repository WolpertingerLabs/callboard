/**
 * Session-directory removal never follows a link and never recurses: static
 * symlinks at every level, a swapped `sessions/` parent, a race harness
 * swapping entries and the parent during removal, unknown leftovers, and the
 * manager's callers (release, forget, the reaper, destroy) on top.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";

const logs = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }));
vi.mock("../utils/logger.js", () => ({ createLogger: () => logs, default: () => logs }));

import { removeSessionDir, sessionsDirProblem, setProcFdForTests } from "./sandbox-session-dir.js";
import { SandboxContainerManager } from "./sandbox-containers.js";
import { resolveSandboxSettings } from "./sandbox-desktop-settings.js";
import { fakeDocker, fakeRemote } from "./__fixtures__/sandbox-docker.js";

const dirs: string[] = [];
const temp = async (prefix: string) => {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
beforeEach(() => logs.warn.mockClear());
afterEach(async () => {
  setProcFdForTests(undefined);
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A victim tree outside the data directory: what no removal may ever touch. */
async function victim() {
  const root = await temp("cb-victim-");
  await mkdir(join(root, "nested"));
  for (const name of ["token", "session.json", "precious.txt", "nested/deep.txt"]) await writeFile(join(root, name), name);
  const snapshot = () => readdirSync(root, { recursive: true }).map(String).sort();
  const before = snapshot();
  return { root, intact: () => expect(snapshot()).toEqual(before) };
}

function meta(sessionId: string, manager?: SandboxContainerManager) {
  return JSON.stringify({
    version: 1,
    sessionId,
    chatId: "chat-k",
    name: manager?.nameOf(sessionId) ?? "x",
    network: "callboard-sandbox",
    internal: false,
    createdAt: Date.now() - 10_000,
    instanceId: randomUUID(),
    keptAt: Date.now() - 1_000,
  });
}

async function dataDirWithSession(manager?: (dataDir: string) => SandboxContainerManager) {
  const dataDir = await temp("cb-sessdir-");
  const sessions = join(dataDir, "sandbox-desktop", "sessions");
  await mkdir(sessions, { recursive: true });
  const m = manager?.(dataDir);
  const sessionId = randomUUID();
  const dir = join(sessions, sessionId);
  await mkdir(dir);
  await writeFile(join(dir, "token"), "t\n");
  await writeFile(join(dir, "session.json"), meta(sessionId, m));
  await writeFile(join(dir, "session.json.123.tmp"), "{}");
  return { dataDir, sessions, sessionId, dir, manager: m };
}

describe.each([
  ["through /proc/self/fd", undefined],
  ["by checked paths (no /proc)", false],
] as const)("removeSessionDir %s", (_mode, proc) => {
  beforeEach(() => setProcFdForTests(proc));

  it("positive control: removes exactly the known entries and the directory", async () => {
    const { dataDir, sessionId, dir } = await dataDirWithSession();
    expect(await removeSessionDir(dataDir, sessionId)).toEqual({ outcome: "removed" });
    expect(existsSync(dir)).toBe(false);
    expect(await removeSessionDir(dataDir, sessionId)).toEqual({ outcome: "absent" });
  });

  it("a session directory that is a symlink: refused, the link and its target left alone", async () => {
    const v = await victim();
    const { dataDir, sessions } = await dataDirWithSession();
    const id = randomUUID();
    await symlink(v.root, join(sessions, id));
    expect(await removeSessionDir(dataDir, id)).toMatchObject({ outcome: "refused" });
    expect(lstatSync(join(sessions, id)).isSymbolicLink()).toBe(true);
    v.intact();
  });

  it.each(["sessions", "sandbox-desktop"])("a %s/ parent that is a symlink: refused, nothing under its target touched", async (which) => {
    const v = await victim();
    const { dataDir, sessionId } = await dataDirWithSession();
    // The victim holds a same-named session directory with known names in it.
    const target = await temp("cb-victim-parent-");
    const inside = which === "sessions" ? join(target, sessionId) : join(target, "sessions", sessionId);
    await mkdir(inside, { recursive: true });
    for (const name of ["token", "session.json"]) await writeFile(join(inside, name), "victim");
    const swapped = which === "sessions" ? join(dataDir, "sandbox-desktop", "sessions") : join(dataDir, "sandbox-desktop");
    await rename(swapped, `${swapped}.real`);
    await symlink(target, swapped);
    expect(await removeSessionDir(dataDir, sessionId)).toMatchObject({ outcome: "refused" });
    expect(await sessionsDirProblem(dataDir)).toMatch(/symlink|not at/);
    expect(readdirSync(inside).sort()).toEqual(["session.json", "token"]);
    v.intact();
  });

  it("entries that are symlinks: the links are unlinked, never followed; a known name that is a directory is left", async () => {
    const v = await victim();
    const { dataDir, sessionId, dir } = await dataDirWithSession();
    await unlink(join(dir, "token"));
    await symlink(join(v.root, "token"), join(dir, "token"));
    await unlink(join(dir, "session.json"));
    await symlink(join(v.root, "nested"), join(dir, "session.json"));
    await unlink(join(dir, "session.json.123.tmp"));
    await mkdir(join(dir, "session.json.123.tmp"));
    await writeFile(join(dir, "session.json.123.tmp", "inner"), "x");
    expect(await removeSessionDir(dataDir, sessionId)).toEqual({ outcome: "leftovers", leftovers: ["session.json.123.tmp"] });
    expect(readdirSync(dir)).toEqual(["session.json.123.tmp"]);
    expect(readFileSync(join(dir, "session.json.123.tmp", "inner"), "utf8")).toBe("x");
    v.intact();
  });

  it("unknown leftovers stay in place, and are reported", async () => {
    const { dataDir, sessionId, dir } = await dataDirWithSession();
    await writeFile(join(dir, "notes.txt"), "mine");
    await mkdir(join(dir, "sub"));
    await writeFile(join(dir, "sub", "a"), "a");
    const result = await removeSessionDir(dataDir, sessionId);
    expect(result).toMatchObject({ outcome: "leftovers" });
    expect(result.outcome === "leftovers" && result.leftovers.sort()).toEqual(["notes.txt", "sub"]);
    expect(readdirSync(dir).sort()).toEqual(["notes.txt", "sub"]);
    expect(readFileSync(join(dir, "sub", "a"), "utf8")).toBe("a");
  });

  it("refuses a non-session-id name", async () => {
    const { dataDir } = await dataDirWithSession();
    expect(await removeSessionDir(dataDir, "../../etc")).toMatchObject({ outcome: "refused" });
  });
});

/**
 * A separate process flipping, in a tight synchronous loop, every session
 * directory's `sub/` and `token` to symlinks into the victim, and the
 * `sessions/` parent to a symlink to a lookalike tree outside. It pauses
 * (restoring everything) while `pause` exists, and says so with `paused`.
 */
const ATTACKER = `
const fs = require("node:fs"), path = require("node:path");
const [S, OUT, V, PAUSE, PAUSED] = process.argv.slice(1);
const t = (f) => { try { f(); } catch {} };
const restore = () => { t(() => fs.lstatSync(S).isSymbolicLink() && fs.unlinkSync(S)); t(() => fs.existsSync(S + ".real") && fs.renameSync(S + ".real", S));
  for (const id of (() => { try { return fs.readdirSync(S); } catch { return []; } })()) for (const n of ["sub", "token"]) {
    const p = path.join(S, id, n); t(() => fs.lstatSync(p).isSymbolicLink() && fs.unlinkSync(p)); t(() => fs.existsSync(p + ".x") && fs.renameSync(p + ".x", p)); } };
let i = 0;
for (;;) {
  if (fs.existsSync(PAUSE)) { restore(); t(() => fs.writeFileSync(PAUSED, "1")); while (fs.existsSync(PAUSE)) {} t(() => fs.unlinkSync(PAUSED)); continue; }
  if (i++ % 3 === 0) { t(() => { fs.renameSync(S, S + ".real"); fs.symlinkSync(OUT, S); }); for (let k = 0; k < 300000; k++); t(() => fs.unlinkSync(S)); t(() => fs.renameSync(S + ".real", S)); continue; }
  for (const id of (() => { try { return fs.readdirSync(S); } catch { return []; } })()) {
    const d = path.join(S, id);
    t(() => { fs.renameSync(path.join(d, "sub"), path.join(d, "sub.x")); fs.symlinkSync(V, path.join(d, "sub")); });
    t(() => { fs.renameSync(path.join(d, "token"), path.join(d, "token.x")); fs.symlinkSync(path.join(V, "token"), path.join(d, "token")); });
    for (let k = 0; k < 300000; k++);
    t(() => { fs.unlinkSync(path.join(d, "sub")); fs.renameSync(path.join(d, "sub.x"), path.join(d, "sub")); });
    t(() => { fs.unlinkSync(path.join(d, "token")); fs.renameSync(path.join(d, "token.x"), path.join(d, "token")); });
  }
}`;

/** Run `remove(sessionsDir, id)` for `rounds` session directories while the attacker runs; returns what it damaged. */
async function raceRemoval(rounds: number, remove: (dataDir: string, sessions: string, id: string) => Promise<unknown>) {
  const v = await victim();
  const outside = await temp("cb-victim-parent-");
  const { dataDir, sessions } = await dataDirWithSession();
  const control = await temp("cb-race-ctl-");
  const [pause, paused] = [join(control, "pause"), join(control, "paused")];
  await writeFile(pause, "1");
  const { spawn } = await import("node:child_process");
  const attacker = spawn(process.execPath, ["-e", ATTACKER, sessions, outside, v.root, pause, paused], { stdio: "ignore" });
  const waitPaused = async () => {
    for (let i = 0; i < 2_000 && !existsSync(paused); i++) await new Promise((r) => setTimeout(r, 1));
    if (!existsSync(paused)) throw new Error("attacker did not pause");
  };
  const ids: string[] = [];
  try {
    for (let round = 0; round < rounds; round++) {
      await waitPaused();
      const id = randomUUID();
      ids.push(id);
      const dir = join(sessions, id);
      await mkdir(join(dir, "sub"), { recursive: true });
      for (const name of ["token", "session.json", "sub/a", "sub/b"]) await writeFile(join(dir, name), "x");
      await mkdir(join(outside, id));
      for (const name of ["token", "session.json", "keep.txt"]) await writeFile(join(outside, id, name), "victim");
      await unlink(pause);
      while (existsSync(paused)) await tick();
      for (let i = round % 5; i > 0; i--) await tick();
      await remove(dataDir, sessions, id).catch(() => {});
      await writeFile(pause, "1");
    }
    await waitPaused();
  } finally {
    attacker.kill("SIGKILL");
    await new Promise((r) => attacker.once("exit", r));
  }
  const victimDamaged = (() => {
    try {
      v.intact();
      return false;
    } catch {
      return true;
    }
  })();
  const outsideDamaged = ids.filter((id) => !["keep.txt", "session.json", "token"].every((n) => existsSync(join(outside, id, n))));
  return { victimDamaged, outsideDamaged, rounds };
}

describe("race: entries and the sessions/ parent swapped for symlinks during removal", () => {
  it.skipIf(process.platform !== "linux")(
    "deletes nothing outside the session directory in 250 rounds",
    async () => {
      const result = await raceRemoval(250, (dataDir, _sessions, id) => removeSessionDir(dataDir, id));
      expect(result).toEqual({ victimDamaged: false, outsideDamaged: [], rounds: 250 });
    },
    180_000,
  );

  // The harness itself: the recursive removal this replaced is caught by it (opt in, it is slow and expected to "fail").
  it.skipIf(process.platform !== "linux" || !process.env.CALLBOARD_RACE_NEGATIVE_CONTROL)(
    "negative control: a recursive by-path rm is caught",
    async () => {
      const result = await raceRemoval(250, (_dataDir, sessions, id) => rm(join(sessions, id), { recursive: true, force: true }));
      expect(result.victimDamaged || result.outsideDamaged.length > 0).toBe(true);
    },
    180_000,
  );
});

describe("the manager's callers", () => {
  const managerFor =
    (docker = fakeDocker()) =>
    (dataDir: string) =>
      new SandboxContainerManager({
        docker: docker.run,
        dataDir,
        settings: () => resolveSandboxSettings({}),
        createRemoteDriver: fakeRemote().factory,
        preflightCacheMs: 0,
      });

  it("positive control: release and forgetKept of a normal kept record remove its directory fully", async () => {
    const a = await dataDirWithSession(managerFor());
    expect(await a.manager!.release(a.sessionId)).toBe(true);
    expect(existsSync(a.dir)).toBe(false);
    const b = await dataDirWithSession(managerFor());
    expect(await b.manager!.forgetKept(b.sessionId)).toBe(true);
    expect(existsSync(b.dir)).toBe(false);
  });

  it("a symlinked sessions/ parent: nothing is listed, read, released or removed through it", async () => {
    const v = await victim();
    const { sessions, sessionId, manager } = await dataDirWithSession(managerFor());
    const outside = await temp("cb-victim-parent-");
    await mkdir(join(outside, sessionId));
    await writeFile(join(outside, sessionId, "session.json"), meta(sessionId, manager));
    await writeFile(join(outside, sessionId, "token"), "victim");
    await rename(sessions, `${sessions}.real`);
    await symlink(outside, sessions);
    expect(await manager!.keptSandboxes()).toEqual([]);
    expect(await manager!.release(sessionId)).toBe(false);
    expect(await manager!.forgetKept(sessionId)).toBe(false);
    await manager!.reap();
    expect(readdirSync(join(outside, sessionId)).sort()).toEqual(["session.json", "token"]);
    expect(logs.warn.mock.calls.some(([m]) => /session directory refused/.test(String(m)))).toBe(true);
    v.intact();
    await expect(manager!.start({ sessionId: randomUUID(), chatId: "chat-k", signal: new AbortController().signal })).rejects.toThrow(/unusable/);
    expect(readdirSync(outside)).toEqual([sessionId]);
  });

  it("unknown leftovers: release leaves them in place, warns once, and drops the record from the kept list", async () => {
    const { sessionId, dir, manager } = await dataDirWithSession(managerFor());
    await mkdir(join(dir, "sub"));
    await writeFile(join(dir, "sub", "a"), "a");
    expect((await manager!.keptSandboxes()).map((k) => k.sessionId)).toEqual([sessionId]);
    expect(await manager!.release(sessionId)).toBe(true);
    expect(readdirSync(dir)).toEqual(["sub"]);
    expect(await manager!.keptSandboxes()).toEqual([]);
    expect(await manager!.hasLeftovers()).toBe(false);
    await manager!.reap();
    await manager!.reap();
    const warnings = logs.warn.mock.calls.filter(([m]) => String(m).includes(sessionId) && /not fully removed/.test(String(m)));
    expect(warnings).toHaveLength(1);
    expect(readFileSync(join(dir, "sub", "a"), "utf8")).toBe("a");
  });

  it("the reaper's cleanup of a non-kept directory goes through the same removal: symlinked entries are unlinked, never followed", async () => {
    const v = await victim();
    const { sessions, manager } = await dataDirWithSession(managerFor());
    const stale = randomUUID();
    await mkdir(join(sessions, stale));
    await symlink(join(v.root, "precious.txt"), join(sessions, stale, "token"));
    await symlink(v.root, join(sessions, randomUUID())); // a symlinked session directory: never listed
    await manager!.reap();
    expect(existsSync(join(sessions, stale))).toBe(false);
    expect((await readdir(sessions)).length).toBe(2); // the kept one, and the link
    v.intact();
  });
});
