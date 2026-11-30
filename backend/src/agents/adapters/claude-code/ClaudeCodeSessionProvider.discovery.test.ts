/**
 * Claude transcript discovery off the event loop (security finding M-16).
 *
 * Discovery used to run `find` through `execFileSync` and then `statSync` every
 * transcript, so each chat-list or chat-search request held the event loop for
 * the whole walk. These tests pin the replacement:
 *
 *  - **parity**: the async walk returns exactly what the old `find` path did on
 *    a fixture corpus (the old implementation is reproduced below verbatim);
 *  - **event loop**: concurrent discovery of a corpus of thousands of files
 *    leaves a timer-drift probe under 100 ms;
 *  - **single flight**: concurrent callers share one walk;
 *  - **memo**: a settled tree is not walked again, and a new transcript
 *    invalidates it at once;
 *  - **caps**: a walk that hits its entry or time budget returns what it has,
 *    flagged `partial` with a reason, and chat discovery surfaces that.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  unlinkSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";

const h = vi.hoisted(() => ({ root: "" }));
const DATA_DIR = mkdtempSync(join(tmpdir(), "cb-discovery-data-"));
process.env.CALLBOARD_DATA_DIR = DATA_DIR;

vi.mock("../../../agents/factory.js", () => ({ getSessionProviders: () => [] }));
vi.mock("../../../utils/paths.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../utils/paths.js")>();
  return {
    ...actual,
    get CLAUDE_PROJECTS_DIR() {
      return h.root;
    },
    listClaudeProjectDirs: () => readdirSync(h.root).filter((d) => !actual.isIgnoredProjectDir(d)),
  };
});

const paths = await import("../../../utils/paths.js");
const { resolveWorktreeToMainRepoCached } = await import("../../../utils/git.js");
const { ClaudeCodeSessionProvider, clearClaudeDiscoveryCache, claudeDiscoveryWalkCount, setClaudeWalkTuningForTest } =
  await import("./ClaudeCodeSessionProvider.js");
const { discoverChatCorpus } = await import("../../../services/chat-discovery.js");

const BASE = mkdtempSync(join(tmpdir(), "cb-discovery-"));

afterAll(() => {
  rmSync(BASE, { recursive: true, force: true });
  rmSync(DATA_DIR, { recursive: true, force: true });
  delete process.env.CALLBOARD_DATA_DIR;
});

beforeEach(() => {
  clearClaudeDiscoveryCache();
});

/**
 * The discovery this replaced: `ClaudeCodeSessionProvider._discoverPaginated`
 * as of main before M-16, minus the class. The reference the parity test
 * compares against.
 */
function legacyDiscover(limit: number, offset: number) {
  const root = paths.CLAUDE_PROJECTS_DIR;
  const pruneArgs = paths
    .getIgnoredProjectDirPrefixes()
    .flatMap((d) => paths.ignoredPrefixGlobs(d).flatMap((glob) => ["-path", `${root}/${glob}`, "-prune", "-o"]));
  const output = execFileSync("find", [root, ...pruneArgs, "-maxdepth", "2", "-name", "*.jsonl", "-type", "f", "-print0"], {
    encoding: "utf8",
    timeout: 30_000,
    killSignal: "SIGKILL",
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const filePaths = output.split("\0").filter((p) => {
    if (!p.endsWith(".jsonl")) return false;
    const projectDir = p.split("/").slice(0, -1).pop();
    return !(projectDir && paths.isIgnoredProjectDir(projectDir));
  });
  const allStats: { filePath: string; mtimeMs: number; birthtime: Date; mtime: Date }[] = [];
  for (const filePath of filePaths) {
    const st = statSync(filePath);
    allStats.push({ filePath, mtimeMs: st.mtimeMs, birthtime: st.birthtime, mtime: st.mtime });
  }
  allStats.sort((a, b) => b.mtimeMs - a.mtimeMs || basename(a.filePath).localeCompare(basename(b.filePath)) || a.filePath.localeCompare(b.filePath));
  const sessions = allStats.slice(offset, offset + limit).map(({ filePath, birthtime, mtime }) => {
    const sessionId = filePath.split("/").pop()!.replace(".jsonl", "");
    const folder = paths.projectDirToFolder(filePath.split("/").slice(0, -1).pop()!);
    return { sessionId, folder, displayFolder: resolveWorktreeToMainRepoCached(folder).mainRepoPath, filePath, createdAt: birthtime, updatedAt: mtime };
  });
  return { sessions, total: allStats.length };
}

/** A fresh projects root under BASE, made current. */
function newRoot(name: string): string {
  const root = join(BASE, name, "projects");
  mkdirSync(root, { recursive: true });
  h.root = root;
  return root;
}

function writeTranscript(dir: string, id: string, mtimeSec?: number): string {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, `${id}.jsonl`);
  writeFileSync(p, JSON.stringify({ type: "user", sessionId: id, message: { role: "user", content: `hi ${id}` } }) + "\n");
  if (mtimeSec !== undefined) utimesSync(p, mtimeSec, mtimeSec);
  return p;
}

/** Push every directory's mtime into the past, so a listing of it counts as settled. */
function settle(root: string) {
  const past = Date.now() / 1000 - 60;
  for (const d of readdirSync(root)) {
    try {
      if (statSync(join(root, d)).isDirectory()) utimesSync(join(root, d), past, past);
    } catch {}
  }
  utimesSync(root, past, past);
}

/** Timer-drift probe: a 1 ms setTimeout chain; drift = gap beyond 1 ms. Also reports monitorEventLoopDelay's max. */
function startProbe() {
  let max = 0;
  let last = performance.now();
  let stopped = false;
  const hist = monitorEventLoopDelay({ resolution: 1 });
  hist.enable();
  const tick = () => {
    if (stopped) return;
    const now = performance.now();
    max = Math.max(max, now - last - 1);
    last = now;
    setTimeout(tick, 1);
  };
  setTimeout(tick, 1);
  return async () => {
    await new Promise((r) => setTimeout(r, 5));
    stopped = true;
    hist.disable();
    return { maxDriftMs: max, eldMaxMs: hist.max / 1e6 };
  };
}

describe("parity with the find-based discovery", () => {
  beforeAll(() => {
    const root = newRoot("parity");
    const t0 = 1_700_000_000;
    for (let d = 0; d < 30; d++) {
      const dir = join(root, `-srv-parity-proj${d}`);
      mkdirSync(dir, { recursive: true });
      for (let f = 0; f < d % 16; f++) {
        // Every fifth file shares one mtime across dirs, so the filename/path tie-breaks are exercised.
        writeTranscript(dir, `s${d}-${f}`, f % 5 === 0 ? t0 : t0 + d * 100 + f);
      }
    }
    // Ignored by the default `-tmp` prefix; `-tmpish` is not (boundary rule).
    writeTranscript(join(root, "-tmp-parity"), "ignored-a");
    writeTranscript(join(root, "-tmpish-parity"), "kept-tmpish", t0 + 5);
    // Depth 3 (subagent logs), non-jsonl files, an empty dir: none are sessions.
    writeTranscript(join(root, "-srv-parity-proj1", "s1-0", "subagents"), "agent-x");
    writeFileSync(join(root, "-srv-parity-proj2", "notes.txt"), "x");
    writeFileSync(join(root, "-srv-parity-proj2", "s.json"), "{}");
    mkdirSync(join(root, "-srv-parity-empty"));
    // Links are not followed (`find -type f` without -L; dirents for the walk).
    symlinkSync(join(root, "-srv-parity-proj3"), join(root, "-srv-parity-linkdir"));
    symlinkSync(join(root, "-srv-parity-proj3", "s3-1.jsonl"), join(root, "-srv-parity-proj4", "linked.jsonl"));
  });

  it("returns the same sessions, in the same order, as the old implementation", async () => {
    const provider = new ClaudeCodeSessionProvider();
    const legacy = legacyDiscover(Number.MAX_SAFE_INTEGER, 0);
    const current = await provider.discoverSessions({ limit: Number.MAX_SAFE_INTEGER, offset: 0 });
    expect(legacy.total).toBeGreaterThan(100);
    expect(current.partial).toBeUndefined();
    expect(current.total).toBe(legacy.total);
    expect(current.sessions).toEqual(legacy.sessions);
  });

  it("pages identically", async () => {
    const provider = new ClaudeCodeSessionProvider();
    for (const [limit, offset] of [
      [20, 0],
      [20, 20],
      [7, 93],
      [50, 1000],
    ]) {
      const current = await provider.discoverSessions({ limit, offset });
      const legacy = legacyDiscover(limit, offset);
      expect(current.total).toBe(legacy.total);
      expect(current.sessions).toEqual(legacy.sessions);
    }
  });

  it("resolves a listed session through the listing, and an unlisted one by probing", async () => {
    const provider = new ClaudeCodeSessionProvider();
    await provider.discoverSessions({ limit: 1, offset: 0 });
    expect(provider.resolveSession("s7-3")?.logPath).toBe(join(h.root, "-srv-parity-proj7", "s7-3.jsonl"));
    const late = writeTranscript(join(h.root, "-srv-parity-late"), "late-one");
    expect(provider.resolveSession("late-one")?.logPath).toBe(late);
    expect(provider.resolveSession("ignored-a")).toBeNull();
    rmSync(late);
    expect(provider.resolveSession("late-one")).toBeNull();
  });
});

describe("single flight and memo", () => {
  let root: string;
  beforeAll(() => {
    root = newRoot("memo");
    for (let d = 0; d < 10; d++) for (let f = 0; f < 10; f++) writeTranscript(join(root, `-srv-memo-${d}`), `m${d}-${f}`, 1_700_000_000 + d * 10 + f);
  });
  beforeEach(() => {
    h.root = root;
    settle(root);
  });

  it("shares one walk among concurrent callers", async () => {
    const provider = new ClaudeCodeSessionProvider();
    const before = claudeDiscoveryWalkCount();
    const results = await Promise.all(Array.from({ length: 12 }, () => provider.discoverSessions({ limit: Number.MAX_SAFE_INTEGER, offset: 0 })));
    expect(claudeDiscoveryWalkCount() - before).toBe(1);
    for (const r of results) expect(r.total).toBe(100);
  });

  it("serves a settled tree from the memo, and a new transcript invalidates it at once", async () => {
    const provider = new ClaudeCodeSessionProvider();
    await provider.discoverSessions({ limit: 1, offset: 0 });
    const walked = claudeDiscoveryWalkCount();
    expect((await provider.discoverSessions({ limit: 1, offset: 0 })).total).toBe(100);
    expect(claudeDiscoveryWalkCount()).toBe(walked);

    // A new session in an existing project dir changes that dir's mtime.
    writeTranscript(join(root, "-srv-memo-3"), "brand-new");
    const after = await provider.discoverSessions({ limit: 1, offset: 0 });
    expect(after.total).toBe(101);
    expect(after.sessions[0].sessionId).toBe("brand-new");
    expect(claudeDiscoveryWalkCount()).toBe(walked + 1);
    rmSync(join(root, "-srv-memo-3", "brand-new.jsonl"));
  });

  it("a new project dir invalidates it too", async () => {
    const provider = new ClaudeCodeSessionProvider();
    await provider.discoverSessions({ limit: 1, offset: 0 });
    writeTranscript(join(root, "-srv-memo-new-dir"), "in-new-dir");
    const after = await provider.discoverSessions({ limit: Number.MAX_SAFE_INTEGER, offset: 0 });
    expect(after.sessions.map((s) => s.sessionId)).toContain("in-new-dir");
    rmSync(join(root, "-srv-memo-new-dir"), { recursive: true });
  });

  it("re-walks after the TTL, so an append (no directory change) re-sorts", async () => {
    const provider = new ClaudeCodeSessionProvider();
    const first = await provider.discoverSessions({ limit: 1, offset: 0 });
    expect(first.sessions[0].sessionId).toBe("m9-9");
    appendFileSync(join(root, "-srv-memo-0", "m0-0.jsonl"), "{}\n");
    await new Promise((r) => setTimeout(r, 1600));
    expect((await provider.discoverSessions({ limit: 1, offset: 0 })).sessions[0].sessionId).toBe("m0-0");
    utimesSync(join(root, "-srv-memo-0", "m0-0.jsonl"), 1_700_000_000, 1_700_000_000);
  });
});

describe("caps", () => {
  let root: string;
  beforeAll(() => {
    root = newRoot("caps");
    for (let d = 0; d < 20; d++) for (let f = 0; f < 20; f++) writeTranscript(join(root, `-srv-cap-${d}`), `c${d}-${f}`);
  });
  beforeEach(() => {
    h.root = root;
  });

  it("an entry cap returns a partial listing with a reason", async () => {
    const provider = new ClaudeCodeSessionProvider({ scanLimits: { maxEntries: 60, maxMs: 60_000 } });
    const result = await provider.discoverSessions({ limit: Number.MAX_SAFE_INTEGER, offset: 0 });
    expect(result.partial).toBe(true);
    expect(result.warnings?.join(" ")).toMatch(/60 entries/);
    expect(result.total).toBeGreaterThan(0);
    expect(result.total).toBeLessThan(400);
    expect(result.sessions).toHaveLength(result.total);
  });

  it("a time cap returns a partial listing with a reason", async () => {
    const provider = new ClaudeCodeSessionProvider({ scanLimits: { maxEntries: 1_000_000, maxMs: -1 } });
    const result = await provider.discoverSessions({ limit: Number.MAX_SAFE_INTEGER, offset: 0 });
    expect(result.partial).toBe(true);
    expect(result.warnings?.join(" ")).toMatch(/ms/);
  });

  it("chat discovery reports the partial walk instead of presenting it as the corpus", async () => {
    const provider = new ClaudeCodeSessionProvider({ scanLimits: { maxEntries: 60, maxMs: 60_000 } });
    const { warnings } = await discoverChatCorpus([provider]);
    expect(warnings).toContain("claude-code: discovery coverage incomplete");
  });

  it("positive control: with default limits the same tree is complete", async () => {
    const result = await new ClaudeCodeSessionProvider().discoverSessions({ limit: Number.MAX_SAFE_INTEGER, offset: 0 });
    expect(result.partial).toBeUndefined();
    expect(result.total).toBe(400);
  });
});

describe("budget fairness", () => {
  let root: string;
  beforeAll(() => {
    root = newRoot("fair");
    // Twenty recently touched dirs (read first, more than the walk reads at
    // once) are stuffed with 300 junk entries each: 6,000 in all, far more than
    // the whole budget below. The five real dirs are older, so read last.
    for (let j = 0; j < 20; j++) {
      const junk = join(root, `-srv-fair-junk${j}`);
      mkdirSync(junk);
      for (let i = 0; i < 300; i++) writeFileSync(join(junk, `junk-${i}.txt`), "");
    }
    for (let d = 0; d < 5; d++) for (let f = 0; f < 10; f++) writeTranscript(join(root, `-srv-fair-real${d}`), `r${d}-${f}`);
    const past = Date.now() / 1000 - 3600;
    for (let d = 0; d < 5; d++) utimesSync(join(root, `-srv-fair-real${d}`), past, past);
  }, 60_000);
  beforeEach(() => {
    h.root = root;
  });

  it("dirs stuffed with junk cannot hide the sessions in other dirs", async () => {
    const provider = new ClaudeCodeSessionProvider({ scanLimits: { maxEntries: 1_000, maxMs: 60_000 } });
    const result = await provider.discoverSessions({ limit: Number.MAX_SAFE_INTEGER, offset: 0 });
    // The junk dirs used up the rest of the budget, so the walk is partial…
    expect(result.partial).toBe(true);
    // …but every real dir got its share and every real session is listed.
    expect(result.total).toBe(50);
    expect(new Set(result.sessions.map((s) => s.sessionId))).toEqual(new Set(Array.from({ length: 50 }, (_, i) => `r${Math.floor(i / 10)}-${i % 10}`)));
  });

  it("leftover budget is redistributed, so a large dir within the total budget is read whole", async () => {
    // 50 sessions + 6,000 junk entries + 25 root entries fit in 7,000: not partial.
    const result = await new ClaudeCodeSessionProvider({ scanLimits: { maxEntries: 7_000, maxMs: 60_000 } }).discoverSessions({
      limit: Number.MAX_SAFE_INTEGER,
      offset: 0,
    });
    expect(result.partial).toBeUndefined();
    expect(result.total).toBe(50);
  });
});

describe("rounds", () => {
  afterEach(() => setClaudeWalkTuningForTest());

  it("a single round over 120k entries keeps every entry (no argument-limit overflow)", async () => {
    const root = newRoot("huge-dir");
    const dir = join(root, "-srv-huge-dir");
    mkdirSync(dir);
    // 130,000 entries in one dir: one round reads them all (it is the only dir).
    for (let i = 0; i < 129_990; i++) closeSync(openSync(join(dir, `j${i}`), "w"));
    for (let i = 0; i < 10; i++) writeTranscript(dir, `huge-${i}`);
    const result = await new ClaudeCodeSessionProvider({ scanLimits: { maxEntries: 200_000, maxMs: 60_000 } }).discoverSessions({
      limit: Number.MAX_SAFE_INTEGER,
      offset: 0,
    });
    expect(result.warnings).toBeUndefined();
    expect(result.partial).toBeUndefined();
    expect(result.total).toBe(10);
    rmSync(join(BASE, "huge-dir"), { recursive: true, force: true });
  }, 120_000);

  /**
   * Nine small dirs and one big one, under a budget that makes the big one
   * need a second round. Between the rounds, files the first round already
   * took are deleted and new ones are created. Run with handles kept open and
   * with every later round forced to reopen (the open-handle cap at 0).
   */
  for (const mode of ["open handles", "reopen each round"] as const) {
    it(`files created and deleted between rounds: no duplicate rows, correct total (${mode})`, async () => {
      const root = newRoot(`between-rounds-${mode.replace(/ /g, "-")}`);
      for (let d = 0; d < 9; d++) for (let f = 0; f < 5; f++) writeTranscript(join(root, `-srv-small${d}`), `small${d}-${f}`);
      const big = join(root, "-srv-big");
      for (let f = 0; f < 300; f++) writeTranscript(big, `big-${String(f).padStart(3, "0")}`);
      let rounds = 0;
      setClaudeWalkTuningForTest({
        maxOpenDirHandles: mode === "open handles" ? 64 : 0,
        afterRound: () => {
          rounds++;
          // The first entries of the dir in readdir order are the ones round 1 took.
          const firstRead = readdirSync(big).slice(0, 10);
          for (const name of firstRead) unlinkSync(join(big, name));
          for (let i = 0; i < 20; i++) writeTranscript(big, `new-${i}`);
        },
      });
      // 10 root entries + 45 small + 300 big + slack: round 1's share (~39) is too small for the big dir.
      const result = await new ClaudeCodeSessionProvider({ scanLimits: { maxEntries: 420, maxMs: 60_000 } }).discoverSessions({
        limit: Number.MAX_SAFE_INTEGER,
        offset: 0,
      });
      expect(rounds).toBeGreaterThanOrEqual(1);
      const ids = result.sessions.map((s) => s.sessionId);
      expect(new Set(ids).size, "duplicate rows").toBe(ids.length);
      expect(result.total).toBe(ids.length);
      const onDisk = new Set(readdirSync(big).map((n) => n.replace(".jsonl", "")));
      // Every listed big-dir transcript still exists (deleted ones are dropped)…
      for (const id of ids.filter((i) => i.startsWith("big-") || i.startsWith("new-"))) expect(onDisk.has(id), id).toBe(true);
      // …every transcript that existed for the whole walk is listed…
      for (const id of [...onDisk].filter((i) => i.startsWith("big-"))) expect(ids).toContain(id);
      for (let d = 0; d < 9; d++) for (let f = 0; f < 5; f++) expect(ids).toContain(`small${d}-${f}`);
      // …and a reread from the start also picks up the files created between rounds.
      if (mode === "reopen each round") {
        expect(result.partial).toBeUndefined();
        expect(result.total).toBe(45 + onDisk.size);
      }
    });
  }
});

describe("event loop", () => {
  let root: string;
  beforeAll(() => {
    root = newRoot("lag");
    // 5,000 transcripts in 250 project dirs.
    for (let d = 0; d < 250; d++) {
      const dir = join(root, `-srv-lag-proj${d}`);
      mkdirSync(dir);
      for (let f = 0; f < 20; f++) writeFileSync(join(dir, `l${d}-${f}.jsonl`), "{}\n");
    }
  }, 60_000);
  beforeEach(() => {
    h.root = root;
  });

  it("the probe detects a blocked loop (control)", async () => {
    const stop = startProbe();
    await new Promise((r) => setTimeout(r, 10));
    const start = performance.now();
    while (performance.now() - start < 150);
    const { maxDriftMs } = await stop();
    expect(maxDriftMs).toBeGreaterThanOrEqual(140);
  });

  it("concurrent discovery of thousands of transcripts keeps timer drift under 100 ms", async () => {
    const provider = new ClaudeCodeSessionProvider();
    const stop = startProbe();
    await new Promise((r) => setTimeout(r, 10));
    const before = claudeDiscoveryWalkCount();
    const results = await Promise.all([
      ...Array.from({ length: 8 }, () => provider.discoverSessions({ limit: Number.MAX_SAFE_INTEGER, offset: 0 })),
      ...Array.from({ length: 4 }, () => discoverChatCorpus([provider]).then((r) => ({ total: r.sessions.length }))),
    ]);
    const { maxDriftMs, eldMaxMs } = await stop();
    for (const r of results) expect(r.total).toBe(5000);
    expect(claudeDiscoveryWalkCount() - before).toBe(1);
    expect(maxDriftMs, `max timer drift ${maxDriftMs.toFixed(1)} ms (monitorEventLoopDelay max ${eldMaxMs.toFixed(1)} ms)`).toBeLessThan(100);
  }, 60_000);
});
