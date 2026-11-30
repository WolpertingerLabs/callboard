/**
 * Integration tests for the Codex SessionProvider against a fixture rollout
 * tree (`$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl`) laid down in a
 * tmpdir.
 */
import { mkdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync, existsSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodexSessionProvider } from "./CodexSessionProvider.js";

const SETTINGS_MODULE = "../../../services/agent-settings.js";
const PATHS_MODULE = "../../../utils/paths.js";

vi.mock("../../../services/agent-settings.js", () => ({
  getAgentSettings: vi.fn(),
}));

// Real filesystem; `opendirSync` is wrapped so the listing-memo tests can count walks.
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, opendirSync: vi.fn(fs.opendirSync) };
});

vi.mock("../../../utils/paths.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../utils/paths.js")>();
  return { ...actual, isIgnoredProjectFolder: vi.fn(() => false) };
});

const UUID_A = "019ec7f2-cd5d-7823-b2d1-6683c42bfe32";
const UUID_B = "019ec888-aaaa-7000-9000-111122223333";
const UUID_MISSING = "019ec999-bbbb-7000-9000-444455556666";

let CODEX_HOME: string;

beforeEach(async () => {
  CODEX_HOME = join(tmpdir(), `codex-session-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(CODEX_HOME, { recursive: true });
  const { getAgentSettings } = await import(SETTINGS_MODULE);
  vi.mocked(getAgentSettings).mockReturnValue({ codexHome: CODEX_HOME });
});

afterEach(async () => {
  rmSync(CODEX_HOME, { recursive: true, force: true });
  const { getAgentSettings } = await import(SETTINGS_MODULE);
  vi.mocked(getAgentSettings).mockReset();
  const { isIgnoredProjectFolder } = await import(PATHS_MODULE);
  vi.mocked(isIgnoredProjectFolder).mockReset();
  vi.mocked(isIgnoredProjectFolder).mockImplementation(() => false);
});

async function setIgnoredFolder(fn: (folder: string) => boolean) {
  const { isIgnoredProjectFolder } = await import(PATHS_MODULE);
  vi.mocked(isIgnoredProjectFolder).mockImplementation(fn);
}

/**
 * Write a rollout under sessions/YYYY/MM/DD. `date` controls the dir tree and
 * the embedded filename timestamp; `mtime` (optional) backdates the file so
 * sort order is deterministic regardless of write order.
 */
function writeRollout(
  threadId: string,
  opts: { cwd?: string; userPrompt?: string; date?: [string, string, string]; mtime?: Date; lines?: unknown[] } = {},
): string {
  const [yyyy, mm, dd] = opts.date ?? ["2026", "06", "14"];
  const dir = join(CODEX_HOME, "sessions", yyyy, mm, dd);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `rollout-${yyyy}-${mm}-${dd}T17-03-58-${threadId}.jsonl`);
  const lines = opts.lines ?? [
    {
      type: "session_meta",
      payload: { id: threadId, cwd: opts.cwd ?? "/home/cybil/project", timestamp: `${yyyy}-${mm}-${dd}T17:03:58Z`, cli_version: "0.139.0" },
    },
    { type: "response_item", payload: { type: "message", role: "developer", content: "<permissions instructions>" } },
    { type: "response_item", payload: { type: "message", role: "user", content: "<environment_context>" } },
    { type: "response_item", payload: { type: "message", role: "user", content: opts.userPrompt ?? "hello codex" } },
    { type: "response_item", payload: { type: "message", role: "assistant", content: "hi there" } },
  ];
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf-8");
  if (opts.mtime) utimesSync(file, opts.mtime, opts.mtime);
  return file;
}

describe("discoverSessions", () => {
  it("returns [] when the sessions root does not exist", async () => {
    const provider = new CodexSessionProvider();
    expect(await provider.discoverSessions({ limit: 10, offset: 0 })).toEqual({ sessions: [], total: 0 });
  });

  it("walks the dated tree, sorts newest-first, and paginates", async () => {
    writeRollout(UUID_A, { cwd: "/p/a", mtime: new Date("2026-06-14T10:00:00Z") });
    writeRollout(UUID_B, { cwd: "/p/b", date: ["2026", "06", "13"], mtime: new Date("2026-06-13T10:00:00Z") });
    const provider = new CodexSessionProvider();

    const all = await provider.discoverSessions({ limit: 10, offset: 0 });
    expect(all.total).toBe(2);
    expect(all.sessions.map((s) => s.sessionId)).toEqual([UUID_A, UUID_B]);
    expect(all.sessions[0]!.folder).toBe("/p/a");
    expect(all.sessions[0]!.filePath).toContain(`-${UUID_A}.jsonl`);

    const page = await provider.discoverSessions({ limit: 1, offset: 1 });
    expect(page.total).toBe(2);
    expect(page.sessions.map((s) => s.sessionId)).toEqual([UUID_B]);
  });

  it("hides sessions whose folder is ignored", async () => {
    writeRollout(UUID_A, { cwd: "/p/visible" });
    writeRollout(UUID_B, { cwd: "/tmp/ignored", date: ["2026", "06", "13"] });
    await setIgnoredFolder((f) => f.startsWith("/tmp/"));
    const provider = new CodexSessionProvider();
    const result = await provider.discoverSessions({ limit: 10, offset: 0 });
    expect(result.total).toBe(1);
    expect(result.sessions[0]!.sessionId).toBe(UUID_A);
  });

  it("filters ignored folders before paginating, so no page can surface one", async () => {
    // The ignore verdict needs the rollout's `cwd`, which lives inside the
    // file — the temptation is to read only the page and filter after. That
    // would leak ignored sessions into every page past the first and make
    // `total` count them. Interleaved so a post-pagination filter can't pass by
    // luck: visible, ignored, visible, ignored, visible.
    const ids = ["019ec001", "019ec002", "019ec003", "019ec004", "019ec005"].map((p) => `${p}-cd5d-7823-b2d1-6683c42bfe32`);
    ids.forEach((id, i) => {
      writeRollout(id, {
        cwd: i % 2 === 0 ? `/p/visible-${i}` : `/tmp/ignored-${i}`,
        // Descending mtimes keep discovery order equal to array order.
        mtime: new Date(Date.UTC(2026, 5, 14, 12, 0, 60 - i)),
      });
    });
    await setIgnoredFolder((f) => f.startsWith("/tmp/"));
    const provider = new CodexSessionProvider();

    const all = await provider.discoverSessions({ limit: 10, offset: 0 });
    expect(all.total).toBe(3);
    expect(all.sessions.map((s) => s.folder)).toEqual(["/p/visible-0", "/p/visible-2", "/p/visible-4"]);

    // Pages are cut from the visible list, not from the raw one, so the second
    // page starts where the first ended rather than skipping into the ignored.
    const first = await provider.discoverSessions({ limit: 2, offset: 0 });
    const second = await provider.discoverSessions({ limit: 2, offset: 2 });
    expect(first.total).toBe(3);
    expect(second.total).toBe(3);
    expect(first.sessions.map((s) => s.folder)).toEqual(["/p/visible-0", "/p/visible-2"]);
    expect(second.sessions.map((s) => s.folder)).toEqual(["/p/visible-4"]);
  });

  it("gives each rollout its own folder even when two are the same size and age", async () => {
    // `readCodexSessionMeta` memoizes per rollout, invalidated by mtime+size.
    // Two rollouts written in the same second with equal-length cwds agree on
    // both of those, so a memo keyed on anything but the path would hand the
    // second session the first one's folder — and the sidebar would file a chat
    // under someone else's project. Repeated so the second pass reads the memo.
    const sameMoment = new Date("2026-06-14T10:00:00Z");
    const fileA = writeRollout(UUID_A, { cwd: "/p/aa", mtime: sameMoment });
    const fileB = writeRollout(UUID_B, { cwd: "/p/bb", mtime: sameMoment });
    expect(statSync(fileA).size).toBe(statSync(fileB).size);
    expect(statSync(fileA).mtimeMs).toBe(statSync(fileB).mtimeMs);

    const provider = new CodexSessionProvider();
    for (let i = 0; i < 2; i++) {
      const result = await provider.discoverSessions({ limit: 10, offset: 0 });
      expect(result.sessions.map((s) => [s.sessionId, s.folder, s.displayFolder]).sort()).toEqual([
        [UUID_A, "/p/aa", "/p/aa"],
        [UUID_B, "/p/bb", "/p/bb"],
      ]);
    }
  });

  it("ignores non-rollout files and stray dirs", async () => {
    writeRollout(UUID_A);
    const strayDir = join(CODEX_HOME, "sessions", "2026", "06", "14");
    writeFileSync(join(strayDir, "notes.txt"), "hello", "utf-8");
    writeFileSync(join(CODEX_HOME, "sessions", "README"), "x", "utf-8");
    const provider = new CodexSessionProvider();
    expect((await provider.discoverSessions({ limit: 10, offset: 0 })).total).toBe(1);
  });
});

describe("resolveSession", () => {
  it("resolves a valid thread id to its rollout path + folder", () => {
    const file = writeRollout(UUID_A, { cwd: "/p/a" });
    const provider = new CodexSessionProvider();
    expect(provider.resolveSession(UUID_A)).toEqual({ logPath: file, folder: "/p/a", displayFolder: "/p/a" });
  });
  it("returns null for an unknown or malformed id", () => {
    writeRollout(UUID_A);
    const provider = new CodexSessionProvider();
    expect(provider.resolveSession(UUID_MISSING)).toBeNull();
    expect(provider.resolveSession("../../etc/passwd")).toBeNull();
    expect(provider.resolveSession("")).toBeNull();
  });
});

describe("parseSessionMessages", () => {
  it("parses one or more sessions, skipping unknown ids", () => {
    writeRollout(UUID_A, { userPrompt: "do a thing" });
    const provider = new CodexSessionProvider();
    const messages = provider.parseSessionMessages([UUID_A, UUID_MISSING]);
    expect(messages).toEqual([
      { role: "user", type: "text", content: "do a thing" },
      { role: "assistant", type: "text", content: "hi there" },
    ]);
  });
});

describe("getSessionPreview", () => {
  it("returns the first real user prompt", () => {
    const file = writeRollout(UUID_A, { userPrompt: "build me a widget" });
    const provider = new CodexSessionProvider();
    expect(provider.getSessionPreview(file)).toBe("build me a widget");
  });
  it("truncates to maxLength", () => {
    const file = writeRollout(UUID_A, { userPrompt: "x".repeat(50) });
    const provider = new CodexSessionProvider();
    const preview = provider.getSessionPreview(file, 10);
    expect(preview).toBe(`${"x".repeat(10)}…`);
  });
});

describe("searchSessions", () => {
  it("filters by folder and grep over the conversation", () => {
    writeRollout(UUID_A, { cwd: "/p/a", userPrompt: "refactor the parser" });
    writeRollout(UUID_B, { cwd: "/p/b", userPrompt: "fix the bug", date: ["2026", "06", "13"] });
    const provider = new CodexSessionProvider();

    expect(provider.searchSessions({ folder: "/p/a" }).chats.map((c) => c.sessionId)).toEqual([UUID_A]);
    expect(provider.searchSessions({ folder: "", grep: "bug" }).chats.map((c) => c.sessionId)).toEqual([UUID_B]);
    expect(provider.searchSessions({ folder: "", grep: "nothing" }).chats).toEqual([]);
  });

  it("does not read a rollout over the content-search byte cap", () => {
    writeRollout(UUID_A, { cwd: "/p/a", userPrompt: "refactor the parser" });
    const big = writeRollout(UUID_B, { cwd: "/p/a", userPrompt: "refactor the parser", date: ["2026", "06", "13"] });
    // Sparse: the matching lines stay at the head, the file just reports 33 MB.
    truncateSync(big, 33 * 1024 * 1024);
    const provider = new CodexSessionProvider();
    expect(provider.searchSessions({ folder: "", grep: "refactor" }).chats.map((c) => c.sessionId)).toEqual([UUID_A]);
  });

  it("skips ignored folders, including one the caller names outright", async () => {
    writeRollout(UUID_A, { cwd: "/tmp/scratch", userPrompt: "refactor the parser" });
    writeRollout(UUID_B, { cwd: "/p/b", userPrompt: "refactor the parser", date: ["2026", "06", "13"] });
    await setIgnoredFolder((f) => f.startsWith("/tmp/"));
    const provider = new CodexSessionProvider();

    // Unscoped: the ignored rollout is absent from a search that would
    // otherwise match it on content.
    expect(provider.searchSessions({ folder: "", grep: "refactor" }).chats.map((c) => c.sessionId)).toEqual([UUID_B]);
    // Scoped: naming the ignored folder does not re-admit it. Here the ignore
    // check must run *before* the folder match, because `folder: ""` makes the
    // folder match admit everything — this is the case that pins the order.
    // chat-search.ts's `discoverProjectDirs` applies the list unconditionally
    // too, though its ordering is inert; see the comment there.
    expect(provider.searchSessions({ folder: "/tmp/scratch" }).chats).toEqual([]);
  });

  it("filters by updatedAfter/updatedBefore on the file mtime", () => {
    writeRollout(UUID_A, { mtime: new Date("2026-06-10T00:00:00Z") });
    writeRollout(UUID_B, { date: ["2026", "06", "13"], mtime: new Date("2026-06-20T00:00:00Z") });
    const provider = new CodexSessionProvider();
    const after = provider.searchSessions({ folder: "", updatedAfter: "2026-06-15T00:00:00Z" });
    expect(after.chats.map((c) => c.sessionId)).toEqual([UUID_B]);
  });
});

describe("deleteSessionFiles", () => {
  it("removes the rollout for a valid id", () => {
    const file = writeRollout(UUID_A);
    const provider = new CodexSessionProvider();
    expect(existsSync(file)).toBe(true);
    provider.deleteSessionFiles(UUID_A);
    expect(existsSync(file)).toBe(false);
  });
  it("is a no-op for unknown/unsafe ids", () => {
    const file = writeRollout(UUID_A);
    const provider = new CodexSessionProvider();
    provider.deleteSessionFiles(UUID_MISSING);
    provider.deleteSessionFiles("../../etc/passwd");
    expect(existsSync(file)).toBe(true);
  });
});

describe("findSubagentFiles", () => {
  it("always returns [] — Codex has no subagent rollouts", () => {
    writeRollout(UUID_A);
    expect(new CodexSessionProvider().findSubagentFiles(UUID_A)).toEqual([]);
  });
});

describe("seedSession", () => {
  const SEED_ID = "019f9fa2-0d7b-72b6-bb47-e215c05d31f9";
  const turns = [
    { role: "user" as const, text: "carried question" },
    { role: "assistant" as const, text: "carried answer" },
  ];

  it("writes a rollout the discovery walk can find again", () => {
    const provider = new CodexSessionProvider();
    const seeded = provider.seedSession(turns, { folder: "/repo", newSessionId: SEED_ID });

    expect(seeded).not.toBeNull();
    expect(existsSync(seeded!.logPath)).toBe(true);
    // Must land in the dated tree with the thread id trailing the filename —
    // that is the only way findRollout locates it (and how the CLI's own
    // `resume <id>` does, verified against codex-cli 0.146.0).
    expect(seeded!.logPath).toMatch(/sessions\/\d{4}\/\d{2}\/\d{2}\/rollout-.*-019f9fa2-0d7b-72b6-bb47-e215c05d31f9\.jsonl$/);

    const resolved = provider.resolveSession(SEED_ID);
    expect(resolved?.logPath).toBe(seeded!.logPath);
    expect(resolved?.folder).toBe("/repo");
  });

  it("round-trips through the provider's own parser", () => {
    const provider = new CodexSessionProvider();
    provider.seedSession(turns, { folder: "/repo", newSessionId: SEED_ID });

    const parsed = provider.parseSessionMessages([SEED_ID]);
    expect(parsed.map((m) => [m.role, m.type, m.content])).toEqual([
      ["user", "text", "carried question"],
      ["assistant", "text", "carried answer"],
    ]);
  });

  it("opens the rollout with a session_meta line carrying the id and cwd", () => {
    const provider = new CodexSessionProvider();
    const seeded = provider.seedSession(turns, { folder: "/repo", newSessionId: SEED_ID })!;
    const first = JSON.parse(readFileSync(seeded.logPath, "utf-8").split("\n")[0]!);

    expect(first.type).toBe("session_meta");
    expect(first.payload.id).toBe(SEED_ID);
    expect(first.payload.cwd).toBe("/repo");
  });

  it("refuses a non-UUID thread id", () => {
    // A non-UUID id would write a file the rollout-filename regex can never
    // match, stranding the session where nothing could find it.
    const provider = new CodexSessionProvider();
    expect(provider.seedSession(turns, { folder: "/repo", newSessionId: "not-a-uuid" })).toBeNull();
  });

  it("returns null for an empty turn list", () => {
    const provider = new CodexSessionProvider();
    expect(provider.seedSession([], { folder: "/repo", newSessionId: SEED_ID })).toBeNull();
  });
});

describe("seedSession images", () => {
  const SEED_ID = "019f9fa2-0d7b-72b6-bb47-e215c05d31f9";
  // 1x1 transparent PNG.
  const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

  it("writes user images as data-URI input_image blocks", () => {
    const provider = new CodexSessionProvider();
    const seeded = provider.seedSession([{ role: "user", text: "look", images: [{ mimeType: "image/png", base64: PNG_B64 }] }], {
      folder: "/repo",
      newSessionId: SEED_ID,
    })!;

    const lines = readFileSync(seeded.logPath, "utf-8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const content = lines[1].payload.content;
    expect(content[0]).toEqual({ type: "input_text", text: "look" });
    expect(content[1].type).toBe("input_image");
    expect(content[1].image_url).toBe(`data:image/png;base64,${PNG_B64}`);
  });

  it("round-trips images back into image ids", () => {
    const provider = new CodexSessionProvider();
    provider.seedSession([{ role: "user", text: "look", images: [{ mimeType: "image/png", base64: PNG_B64 }] }], {
      folder: "/repo",
      newSessionId: SEED_ID,
    });

    const parsed = provider.parseSessionMessages([SEED_ID]);
    expect(parsed[0]!.imageIds).toHaveLength(1);
  });
});

describe("rollout listing memo", () => {
  const backdateTree = (age = 60_000) => {
    const stamp = new Date(Date.now() - age);
    for (const dir of ["sessions", "sessions/2026", "sessions/2026/06", "sessions/2026/06/14"]) utimesSync(join(CODEX_HOME, dir), stamp, stamp);
  };
  const walks = async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.opendirSync).mockClear();
    return { count: () => vi.mocked(fs.opendirSync).mock.calls.length, restore: () => vi.mocked(fs.opendirSync).mockClear() };
  };

  it("answers repeated lookups against a settled tree without walking it again", async () => {
    writeRollout(UUID_A);
    writeRollout(UUID_B);
    backdateTree();
    const { clearCodexRolloutListingCache } = await import("./CodexSessionProvider.js");
    clearCodexRolloutListingCache();
    const provider = new CodexSessionProvider();
    provider.resolveSession(UUID_A);
    const spy = await walks();
    try {
      // The six lookups one POST /message performs on a legacy chat, and the
      // one-per-row lookups of the chat list, all land here.
      for (let i = 0; i < 6; i++) expect(provider.resolveSession(UUID_A)?.logPath).toContain(UUID_A);
      expect((await new CodexSessionProvider().discoverSessions({ limit: 10, offset: 0 })).total).toBe(2);
      expect(spy.count()).toBe(0);
    } finally {
      spy.restore();
    }
  });

  it("sees a rollout created after the walk, and one removed", async () => {
    writeRollout(UUID_A);
    backdateTree();
    const provider = new CodexSessionProvider();
    expect(provider.resolveSession(UUID_B)).toBeNull();
    const created = writeRollout(UUID_B);
    expect(provider.resolveSession(UUID_B)?.logPath).toBe(created);
    backdateTree();
    provider.resolveSession(UUID_B); // memoized again
    rmSync(created);
    expect(provider.resolveSession(UUID_B)).toBeNull();
    expect((await provider.discoverSessions({ limit: 10, offset: 0 })).sessions.map((s) => s.sessionId)).toEqual([UUID_A]);
  });

  it.each([0, 900])("never memoizes a walk taken within a second of a directory's mtime (%d ms ago)", async (age) => {
    // Directory mtimes are stored at the filesystem's granularity — a whole
    // second on ext4 with 128-byte inodes, ext3 and HFS+ — so a rollout
    // created in the same second as the walk leaves the mtime unchanged.
    writeRollout(UUID_A);
    if (age) backdateTree(age);
    const provider = new CodexSessionProvider();
    provider.resolveSession(UUID_A);
    const spy = await walks();
    try {
      provider.resolveSession(UUID_A);
      expect(spy.count()).toBeGreaterThan(0);
    } finally {
      spy.restore();
    }
  });

  it("sees a rollout created in the same second as a walk, on a 1-second-granularity filesystem", async () => {
    writeRollout(UUID_A);
    const now = Date.now();
    const second = new Date(Math.floor(now / 1000) * 1000);
    // Simulate 1 s granularity: the day directory's mtime is the current whole second.
    for (const dir of ["sessions", "sessions/2026", "sessions/2026/06"]) utimesSync(join(CODEX_HOME, dir), new Date(now - 60_000), new Date(now - 60_000));
    utimesSync(join(CODEX_HOME, "sessions/2026/06/14"), second, second);
    const provider = new CodexSessionProvider();
    expect(provider.resolveSession(UUID_B)).toBeNull();
    const created = writeRollout(UUID_B);
    utimesSync(join(CODEX_HOME, "sessions/2026/06/14"), second, second); // the write did not move the mtime
    expect(provider.resolveSession(UUID_B)?.logPath).toBe(created);
  });

  it("does not serve one $CODEX_HOME's listing for another", async () => {
    writeRollout(UUID_A);
    backdateTree();
    const provider = new CodexSessionProvider();
    expect(provider.resolveSession(UUID_A)).not.toBeNull();
    provider.resolveSession(UUID_A);
    const other = join(tmpdir(), `codex-session-test-other-${Date.now()}`);
    mkdirSync(join(other, "sessions"), { recursive: true });
    const { getAgentSettings } = await import(SETTINGS_MODULE);
    vi.mocked(getAgentSettings).mockReturnValue({ codexHome: other });
    try {
      expect(provider.resolveSession(UUID_A)).toBeNull();
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("flags a native discovery pass that ran out of metadata budget", () => {
    for (let n = 0; n < 12; n++)
      writeRollout(`019ec7f2-cd5d-7823-b2d1-${String(n).padStart(12, "0")}`, {
        lines: [
          {
            type: "session_meta",
            payload: {
              id: `019ec7f2-cd5d-7823-b2d1-${String(n).padStart(12, "0")}`,
              cwd: "/home/cybil/project",
              source: { subagent: { thread_spawn: { parent_thread_id: UUID_A } } },
              padding: "x".repeat(2 * 1024 * 1024),
            },
          },
        ],
      });
    const provider = new CodexSessionProvider();
    const cold = provider.nativeDiscoveryEvidence();
    expect(cold.length).toBeGreaterThan(0);
    expect(cold.length).toBeLessThan(12);
    expect(provider.nativeDiscoveryIncomplete).toBe(true);
    for (let pass = 0; pass < 4; pass++) provider.nativeDiscoveryEvidence();
    expect(provider.nativeDiscoveryEvidence()).toHaveLength(12);
    expect(provider.nativeDiscoveryIncomplete).toBe(false);
  });

  it("release evidence always walks the tree as it is now", async () => {
    writeRollout(UUID_A);
    backdateTree();
    const provider = new CodexSessionProvider();
    provider.resolveSession(UUID_A);
    const spy = await walks();
    try {
      provider.ownershipEvidence();
      expect(spy.count()).toBeGreaterThan(0);
    } finally {
      spy.restore();
    }
  });
});

describe("discovery off the event loop (M-16)", () => {
  it("the async walk lists exactly what the sync walk does", async () => {
    const { clearCodexRolloutListingCache } = await import("./CodexSessionProvider.js");
    const ids = Array.from({ length: 12 }, (_, i) => `019ec7f2-cd5d-7823-b2d1-${String(i).padStart(12, "0")}`);
    ids.forEach((id, i) =>
      writeRollout(id, {
        date: ["2026", String((i % 3) + 4).padStart(2, "0"), String((i % 5) + 10)],
        mtime: new Date(1_750_000_000_000 + (i % 4) * 1000),
        cwd: `/repo/${i % 3}`,
      }),
    );
    // Not rollouts: a stray file, a non-dated dir, a bad filename.
    writeFileSync(join(CODEX_HOME, "sessions", "README"), "x");
    mkdirSync(join(CODEX_HOME, "sessions", "misc"), { recursive: true });
    writeFileSync(join(CODEX_HOME, "sessions", "2026", "04", "10", "notes.jsonl"), "{}");
    const provider = new CodexSessionProvider();
    clearCodexRolloutListingCache();
    const sync = provider.discoverSessionsSync({ limit: 100, offset: 0 });
    clearCodexRolloutListingCache();
    const async_ = await provider.discoverSessions({ limit: 100, offset: 0 });
    expect(async_.partial).toBeUndefined();
    expect(async_).toEqual(sync);
    expect(async_.total).toBe(12);
  });

  it("concurrent callers share one walk", async () => {
    const { clearCodexRolloutListingCache, codexRolloutWalkCount } = await import("./CodexSessionProvider.js");
    for (let i = 0; i < 5; i++) writeRollout(`019ec7f2-cd5d-7823-b2d1-${String(i).padStart(12, "0")}`);
    clearCodexRolloutListingCache();
    const before = codexRolloutWalkCount();
    const provider = new CodexSessionProvider();
    const results = await Promise.all(Array.from({ length: 8 }, () => provider.discoverSessions({ limit: 100, offset: 0 })));
    expect(codexRolloutWalkCount() - before).toBe(1);
    for (const r of results) expect(r.total).toBe(5);
  });

  it("a walk past its time budget is partial, and discovery says so", async () => {
    const { clearCodexRolloutListingCache } = await import("./CodexSessionProvider.js");
    writeRollout(UUID_A);
    clearCodexRolloutListingCache();
    const provider = new CodexSessionProvider({ scanMaxMs: -1 });
    const result = await provider.discoverSessions({ limit: 100, offset: 0 });
    expect(result.partial).toBe(true);
    expect(result.warnings?.[0]).toMatch(/ms/);
    expect(provider.discoveryIncomplete).toBe(true);
    // Positive control.
    clearCodexRolloutListingCache();
    const ok = new CodexSessionProvider();
    expect((await ok.discoverSessions({ limit: 100, offset: 0 })).total).toBe(1);
    expect(ok.discoveryIncomplete).toBe(false);
  });
});
