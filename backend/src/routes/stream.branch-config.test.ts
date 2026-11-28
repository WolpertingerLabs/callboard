/**
 * What `branchConfig` does to a real checkout, and what the route answers when
 * it cannot.
 *
 * `generateBranchName` is a Haiku call, so it is the one thing stubbed — to
 * whatever a case needs, `null` being the failure that matters most and the
 * only one the route can see. Everything below it is real git against a
 * throwaway repo, because the claims here are about the state the chat's
 * checkout is left in and about what git actually refuses, and a mocked
 * `resolveBranch` cannot make either claim.
 *
 * DATA_DIR is redirected before the dynamic import: the worktree cases write
 * workspace records, and they must not land in the developer's real data dir.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "events";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { Request, Response } from "express";

const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), "callboard-branch-config-")));
process.env.CALLBOARD_DATA_DIR = join(tmpRoot, "data");
// Daemon git neutralises filters a repository defines for itself
// (git-inert.ts); the slow checkout below uses a user-level one, like git-lfs.
const globalGitConfig = join(tmpRoot, "gitconfig");
writeFileSync(globalGitConfig, "");
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_CONFIG_GLOBAL = globalGitConfig;

/** The options the route handed `sendMessage` — `folder` is the answer we want. */
let lastSendOptions: { folder: string } | undefined;
let lastEmitter: EventEmitter;

vi.mock("../services/claude.js", () => ({
  sendMessage: async (options: { folder: string }) => {
    lastSendOptions = options;
    lastEmitter = new EventEmitter();
    return lastEmitter;
  },
  getActiveSession: () => null,
  stopSession: () => false,
  respondToPermission: () => false,
  hasPendingRequest: () => false,
  getPendingRequest: () => null,
}));
vi.mock("../services/session-registry.js", () => ({ sessionRegistry: { notifyMetadata: () => {}, get: () => undefined } }));
// What the stubbed generator returns, per test. `vi.hoisted` because `vi.mock`
// is hoisted above every other statement in the file and the factory closes
// over this.
const generator = vi.hoisted(() => ({ result: null as string | null, requests: [] as string[], onRequest: undefined as (() => void) | undefined }));
// Only the generator is replaced; the rest of the module stays real, since
// other things in this import graph use it.
vi.mock("../services/quick-completion.js", async (importActual) => ({
  ...(await importActual<typeof import("../services/quick-completion.js")>()),
  generateBranchName: async (request: string) => {
    generator.requests.push(request);
    generator.onRequest?.();
    return generator.result;
  },
}));

// `loadImageBuffers` runs synchronously between branch resolution and
// `sendMessage`. No real `/stop` can land there — nothing in between yields —
// so a hook here is the only way to exercise the route's pre-`sendMessage`
// guard, which exists for the day an await is added in that stretch.
const imageHook = vi.hoisted(() => ({ onLoad: undefined as (() => void) | undefined }));
vi.mock("../services/image-storage.js", async (importActual) => {
  const actual = await importActual<typeof import("../services/image-storage.js")>();
  return {
    ...actual,
    loadImageBuffers: (...args: Parameters<typeof actual.loadImageBuffers>) => {
      imageHook.onLoad?.();
      return actual.loadImageBuffers(...args);
    },
  };
});

// The effort probe is the route's first await, and it can spawn a CLI. A hook
// here is a cancel arriving while it runs.
const effortHook = vi.hoisted(() => ({ during: undefined as (() => void) | undefined }));
vi.mock("../services/reasoning-capabilities.js", async (importActual) => {
  const actual = await importActual<typeof import("../services/reasoning-capabilities.js")>();
  return {
    ...actual,
    assertReasoningEffort: async (...args: Parameters<typeof actual.assertReasoningEffort>) => {
      effortHook.during?.();
      return actual.assertReasoningEffort(...args);
    },
  };
});

const { streamRouter } = await import("./stream.js");
const { listWorkspaces } = await import("../services/workspace-store.js");

const newMessageHandler = (streamRouter as any).stack.find((layer: any) => layer.route?.path === "/new/message" && layer.route.methods.post).route.stack[0]
  .handle as (req: Request, res: Response) => Promise<void>;
const stopHandler = (streamRouter as any).stack.find((layer: any) => layer.route?.path === "/:id/stop" && layer.route.methods.post).route.stack[0].handle as (
  req: Request,
  res: Response,
) => void;

/** `POST /:id/stop`, as the new-chat screen's Cancel sends it, and what it answered. */
function stop(id: string): { stopped?: boolean } {
  let answered: { stopped?: boolean } = {};
  stopHandler(
    { params: { id } } as unknown as Request,
    {
      json(body: { stopped?: boolean }) {
        answered = body;
        return this;
      },
      status() {
        return this;
      },
    } as unknown as Response,
  );
  return answered;
}

function git(args: string[], cwd: string): string {
  return execFileSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=test", ...args], { cwd, encoding: "utf8", stdio: "pipe" });
}

function makeRepo(name: string): string {
  const parent = mkdtempSync(join(tmpRoot, `${name}-`));
  const dir = join(parent, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", dir], { stdio: "pipe" });
  git(["commit", "-q", "--allow-empty", "-m", "init"], dir);
  return dir;
}

function localBranches(repoDir: string): string[] {
  return git(["branch", "--list", "--format=%(refname:short)"], repoDir)
    .split("\n")
    .map((b) => b.trim())
    .filter(Boolean)
    .sort();
}

/** What the handler wrote back, if it answered rather than streaming. */
interface Answered {
  status?: number;
  body?: any;
}

/**
 * Drive the route to the point where it has called `sendMessage`, then close it.
 *
 * The returned object is empty for a request that opened a stream, and carries
 * the status and body for one the route answered outright — which is the whole
 * question for the failure cases: an unanswered request writes nothing at all.
 */
async function postNewMessage(folder: string, branchConfig: Record<string, unknown>, body: Record<string, unknown> = {}): Promise<Answered> {
  lastSendOptions = undefined;
  const answered: Answered = {};
  const res = {
    writeHead() {
      return this;
    },
    write() {
      return true;
    },
    end() {
      return this;
    },
    status(code: number) {
      answered.status = code;
      return this;
    },
    json(body: unknown) {
      answered.body = body;
      return this;
    },
  } as unknown as Response;
  const req = { headers: {}, body: { folder, prompt: "add a dark mode toggle", branchConfig, ...body }, on: () => {} } as unknown as Request;

  await newMessageHandler(req, res);
  // Close the stream so no heartbeat outlives the test.
  lastEmitter?.emit("event", { type: "done", content: "" });
  return answered;
}

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

/**
 * The two cases are deliberately asymmetric. `useWorktree` is a promise of
 * isolation, and a chat that silently runs in the main checkout has broken it —
 * so a name is invented rather than skipped. In place there is no such promise,
 * and minting `chat/<date>-<hex>` in someone's working checkout as a *failure*
 * response would be more invasive than doing nothing.
 */
describe("POST /new/message — autoCreateBranch for a message with no typed text", () => {
  beforeEach(() => {
    generator.result = null;
    generator.requests = [];
  });

  it("names the branch from the attached file names", async () => {
    const { ImageStorageService } = await import("../services/image-storage.js");
    const { image } = await ImageStorageService.storeImage(Buffer.from("x"), "auth-notes.md", "text/markdown");
    generator.result = "docs/auth-notes";

    await postNewMessage(makeRepo("files-only"), { autoCreateBranch: true, baseBranch: "main" }, { prompt: "", imageIds: [image!.id] });

    expect(generator.requests).toEqual(["Attached files: auth-notes.md"]);
  });

  it("refuses an empty prompt whose uploads do not exist before creating anything", async () => {
    const repoDir = makeRepo("bogus-upload");

    const answered = await postNewMessage(repoDir, { autoCreateBranch: true, baseBranch: "main", useWorktree: true }, { prompt: "", imageIds: ["bogus"] });

    expect(answered).toEqual({ status: 400, body: { error: "prompt is required" } });
    expect(generator.requests).toEqual([]);
    expect(localBranches(repoDir)).toEqual(["main"]);
    expect(lastSendOptions).toBeUndefined();
  });

  it("does not ask the generator to name an image-only message", async () => {
    const { ImageStorageService } = await import("../services/image-storage.js");
    const { image } = await ImageStorageService.storeImage(Buffer.from("png"), "shot.png", "image/png");
    const repoDir = makeRepo("image-only");

    await postNewMessage(repoDir, { autoCreateBranch: true, baseBranch: "main" }, { prompt: "", imageIds: [image!.id] });

    expect(generator.requests).toEqual([]);
    expect(localBranches(repoDir)).toEqual(["main"]);
    expect(lastSendOptions?.folder).toBe(repoDir);
  });
});

describe("POST /new/message — autoCreateBranch when generation returns null", () => {
  beforeEach(() => {
    generator.result = null;
  });

  it("creates nothing in place, exactly as before", async () => {
    const repoDir = makeRepo("inplace");

    await postNewMessage(repoDir, { autoCreateBranch: true, baseBranch: "main" });

    // No invented branch in the user's own checkout, and the chat runs where it
    // was started. This is the pre-existing warn-and-proceed behaviour, kept.
    expect(localBranches(repoDir)).toEqual(["main"]);
    expect(lastSendOptions?.folder).toBe(repoDir);
  });

  it("invents a stamped name for a worktree rather than landing in the main checkout", async () => {
    const repoDir = makeRepo("worktree");

    await postNewMessage(repoDir, { autoCreateBranch: true, baseBranch: "main", useWorktree: true });

    // Without the fallback there is no `newBranch`, so resolveBranch takes its
    // reuse path, finds `main` checked out in the main repo, and hands the chat
    // that directory — isolation asked for and silently not delivered.
    expect(lastSendOptions?.folder).not.toBe(repoDir);
    expect(dirname(lastSendOptions!.folder)).toBe(dirname(repoDir));
    expect(basename(lastSendOptions!.folder)).toMatch(/^repo\.chat-\d{8}-[0-9a-f]{6}$/);

    const invented = localBranches(repoDir).filter((b) => b !== "main");
    expect(invented).toHaveLength(1);
    expect(invented[0]).toMatch(/^chat\/\d{8}-[0-9a-f]{6}$/);
  });
});

/**
 * The single line Phase 1.1 exists to add, asserted from the route rather than
 * from `uniqueBranchName`.
 *
 * Every other test in this suite stubs the generator to `null` and reaches only
 * the fallback, so replacing `newBranch = uniqueBranchName(folder, candidate)`
 * with `newBranch = candidate` left them all green — the call was covered by
 * nothing.
 */
describe("POST /new/message — a generated name that collides", () => {
  beforeEach(() => {
    generator.result = null;
  });

  it("uniquifies it rather than adopting the branch that already exists", async () => {
    const repoDir = makeRepo("generated-collision");
    git(["branch", "feat/x"], repoDir);
    generator.result = "feat/x";

    await postNewMessage(repoDir, { autoCreateBranch: true, baseBranch: "main", useWorktree: true });

    // `feat/x` is a real branch that lives nowhere, so without uniquification
    // `ensureWorktreeDetailed` checks *it* out and the chat silently adopts
    // whatever unrelated work happens to share the name Haiku picked.
    expect(basename(lastSendOptions!.folder)).toBe("repo.feat-x-2");
    expect(localBranches(repoDir)).toEqual(["feat/x", "feat/x-2", "main"]);
  });
});

/**
 * A git failure during branch resolution has to become a response.
 *
 * `resolveBranch` ran before the route's own `try` opened, and Express 4 does
 * not catch a rejected handler promise: the throw was logged as an unhandled
 * rejection by process-guards, the server survived, and **nothing was ever
 * written to the response**. No 409, no 500, no `message_error` frame — the
 * client's POST simply hung.
 *
 * A base branch that does not exist is the cheapest real instance:
 * `git worktree add -b feat/x <path> nope` → `fatal: invalid reference: nope`,
 * exit 128, straight out of `execFileSync`.
 */
describe("POST /new/message — when git refuses", () => {
  beforeEach(() => {
    generator.result = null;
  });

  it("answers 500 with git's own message instead of hanging", async () => {
    const repoDir = makeRepo("git-throws");

    const answered = await postNewMessage(repoDir, { newBranch: "feat/x", baseBranch: "does-not-exist", useWorktree: true });

    expect(answered.status).toBe(500);
    // A readable string in `error`, which is the field Chat.tsx renders
    // verbatim when the status is not one of the two 409s it has modals for.
    expect(typeof answered.body?.error).toBe("string");
    // Git 2.51 says "invalid reference" here while Git 2.52 says "not a
    // valid object name". The route must preserve the real fatal diagnostic,
    // not normalize one Git version's wording into another's.
    expect(answered.body.error).toContain("fatal:");
    expect(answered.body.error).toContain("does-not-exist");
    // The stream was never opened, so nothing was handed to sendMessage.
    expect(lastSendOptions).toBeUndefined();
  });

  /**
   * The non-repo refusal, which is a different kind of failure and gets a
   * different status. It is not recoverable — there is no force flag — so it
   * must not come back as the 409 Chat.tsx offers a force-retry modal for.
   */
  it("answers 400 with a readable string when a worktree is asked for outside a repo", async () => {
    const plain = mkdtempSync(join(tmpRoot, "not-a-repo-"));

    const answered = await postNewMessage(plain, { newBranch: "feat/x", baseBranch: "main", useWorktree: true });

    expect(answered.status).toBe(400);
    // `error` holds prose, because that is the field Chat.tsx renders verbatim.
    // The machine code rides alongside it rather than in its place.
    expect(answered.body.error).toContain("not a git repository");
    expect(answered.body.code).toBe("not_a_git_repo");
    expect(lastSendOptions).toBeUndefined();
  });

  /**
   * `resolveBranch` also refuses a worktree that names no branch, and the box
   * must not be able to ask for one — a UI that can walk into a 400 it has no
   * message for is a worse bug than the silence the refusal replaced.
   *
   * Asserted rather than reasoned about, because the reasoning is a chain
   * across two files: `BranchSelector` sends `baseBranch` with the toggle, or
   * `autoCreateBranch` when there is no branch to name (a detached HEAD), and
   * the route turns the second into a `newBranch` *before* resolving. The two
   * cases below are those two shapes, and neither reaches the refusal.
   */
  it("cannot be reached by either config the branch box emits with the toggle on", async () => {
    // Generation off, so both cases lean on the stamped fallback — the path
    // where a `newBranch` has to be minted before `resolveBranch` sees it.
    generator.result = null;

    const withBase = makeRepo("toggle-with-base");
    await postNewMessage(withBase, { useWorktree: true, autoCreateBranch: true, baseBranch: "main" });
    expect(basename(lastSendOptions!.folder)).toMatch(/^repo\.chat-\d{8}-[0-9a-f]{6}$/);

    // No base at all, which is what the box sends from a detached HEAD.
    const detached = makeRepo("toggle-detached");
    await postNewMessage(detached, { useWorktree: true, autoCreateBranch: true });
    expect(basename(lastSendOptions!.folder)).toMatch(/^repo\.chat-\d{8}-[0-9a-f]{6}$/);

    // Isolation in both, which is the claim: a refused request would have left
    // `lastSendOptions` undefined, and a silently-honoured one would have
    // handed back the repository itself.
    expect(lastSendOptions?.folder).not.toBe(detached);
  });
});

/**
 * The new-chat screen's Cancel stops the creation by its tracking id while the
 * worktree is still checking out. It must leave nothing of the attempt: no git
 * still running, no worktree, no branch, and — because the chat record is
 * written inside `sendMessage` — no chat.
 */
describe("POST /new/message — cancelled during worktree creation", () => {
  beforeEach(() => {
    generator.result = null;
    generator.requests = [];
    generator.onRequest = undefined;
    imageHook.onLoad = undefined;
    effortHook.during = undefined;
  });

  /** A repository whose checkout takes ~10s, so there is a window to cancel in. */
  function makeSlowRepo(name: string): string {
    const dir = makeRepo(name);
    for (let i = 0; i < 100; i++) writeFileSync(join(dir, `f${i}.txt`), `${i}\n`);
    writeFileSync(join(dir, ".gitattributes"), "*.txt filter=slow\n");
    git(["add", "."], dir);
    git(["commit", "-q", "-m", "files"], dir);
    git(["config", "--global", "filter.slow.smudge", "sleep 0.1; cat"], dir);
    return dir;
  }

  it("kills the checkout, removes the worktree and branch, and never starts the chat", async () => {
    const repoDir = makeSlowRepo("cancel");
    const worktree = join(dirname(repoDir), "repo.feat-cancel-me");
    const started = Date.now();
    let stopAnswer: { stopped?: boolean } = {};
    // Stop once the checkout is visibly under way.
    const poll = setInterval(() => {
      if (existsSync(worktree) && readdirSync(worktree).length > 2) {
        clearInterval(poll);
        stopAnswer = stop("new-cancel-1");
      }
    }, 20);

    const answered = await postNewMessage(
      repoDir,
      { newBranch: "feat/cancel-me", baseBranch: "main", useWorktree: true },
      { clientTrackingId: "new-cancel-1" },
    );
    clearInterval(poll);

    // Returned on the cancel, not after the full ~10s checkout. Loose, for CI.
    expect(Date.now() - started).toBeLessThan(6000);
    // `phase` is what tells the client no chat exists, so it may restore the prompt.
    expect(stopAnswer).toEqual({ stopped: true, phase: "creation" });
    expect(answered.status).toBe(409);
    expect(answered.body.code).toBe("cancelled");
    expect(lastSendOptions).toBeUndefined();
    expect(existsSync(worktree)).toBe(false);
    expect(localBranches(repoDir)).toEqual(["main"]);
    expect(git(["worktree", "list", "--porcelain"], repoDir).match(/^worktree /gm)).toHaveLength(1);
    // Past cancelling, the id no longer names a creation.
    expect(stop("new-cancel-1")).toEqual({ stopped: false });
  }, 15_000); // above vitest's 5s default, so the 6s bound is what fails a slow cancel

  it("a cancel while the branch name is being generated creates nothing", async () => {
    const repoDir = makeRepo("cancel-before");
    generator.result = "feat/never-made";
    generator.onRequest = () => stop("new-cancel-2");

    const answered = await postNewMessage(repoDir, { autoCreateBranch: true, baseBranch: "main", useWorktree: true }, { clientTrackingId: "new-cancel-2" });

    expect(generator.requests).toHaveLength(1);
    expect(answered.body?.code).toBe("cancelled");
    expect(lastSendOptions).toBeUndefined();
    expect(localBranches(repoDir)).toEqual(["main"]);
    expect(existsSync(join(dirname(repoDir), "repo.feat-never-made"))).toBe(false);
  });

  it("the client hanging up is not a cancel — navigating away still starts the chat", async () => {
    // No stop, and the route has nothing that listens for a hang-up: a
    // creation completes, as it always has, for a client that left.
    const repoDir = makeRepo("no-cancel");
    await postNewMessage(repoDir, { newBranch: "feat/kept", baseBranch: "main", useWorktree: true }, { clientTrackingId: "new-cancel-3" });
    expect(lastSendOptions?.folder).toBe(join(dirname(repoDir), "repo.feat-kept"));
    expect(stop("new-cancel-3")).toEqual({ stopped: false });
  });

  it("the pre-sendMessage guard discards a finished worktree and writes no record (guard only — no real stop can reach it)", async () => {
    const { ImageStorageService } = await import("../services/image-storage.js");
    const { image } = await ImageStorageService.storeImage(Buffer.from("x"), "notes.md", "text/markdown");
    const repoDir = makeRepo("cancel-after-resolve");
    const worktree = join(dirname(repoDir), "repo.feat-late-cancel");
    const workspacesBefore = listWorkspaces().length;
    let stopAnswer: { stopped?: boolean; phase?: string } = {};
    imageHook.onLoad = () => {
      // Simulated: called synchronously from inside the route. The checkout
      // is done by now: the worktree exists.
      expect(existsSync(worktree)).toBe(true);
      stopAnswer = stop("new-cancel-4");
    };

    const answered = await postNewMessage(
      repoDir,
      { newBranch: "feat/late-cancel", baseBranch: "main", useWorktree: true },
      { clientTrackingId: "new-cancel-4", imageIds: [image!.id] },
    );

    expect(stopAnswer).toEqual({ stopped: true, phase: "creation" });
    expect(answered.status).toBe(409);
    expect(answered.body.code).toBe("cancelled");
    expect(lastSendOptions).toBeUndefined();
    expect(existsSync(worktree)).toBe(false);
    expect(localBranches(repoDir)).toEqual(["main"]);
    expect(listWorkspaces().length).toBe(workspacesBefore);
  });

  it("a refusal after branch resolution ends the creation, so a later stop finds nothing", async () => {
    // The only refusal left after branch resolution: the sole attachment is
    // deleted between the up-front listing check and the post-resolution load,
    // so there is nothing to send. (It used to be the retired ACP harness's
    // unknown-vendor 400.)
    const { ImageStorageService } = await import("../services/image-storage.js");
    const { image } = await ImageStorageService.storeImage(Buffer.from("x"), "gone.md", "text/markdown");
    imageHook.onLoad = () => {
      ImageStorageService.deleteImage(image!.id);
    };
    const repoDir = makeRepo("refused-after-resolve");
    const answered = await postNewMessage(
      repoDir,
      { newBranch: "feat/refused", baseBranch: "main", useWorktree: true },
      { clientTrackingId: "new-cancel-5", prompt: "", imageIds: [image!.id] },
    );
    imageHook.onLoad = undefined;
    expect(answered.status).toBe(400);
    expect(answered.body).toEqual({ error: "prompt is required" });
    expect(stop("new-cancel-5")).toEqual({ stopped: false });
  });

  it("a cancel during the effort probe is honoured: nothing is created", async () => {
    const repoDir = makeRepo("cancel-during-effort");
    let stopAnswer: { stopped?: boolean; phase?: string } = {};
    effortHook.during = () => (stopAnswer = stop("new-cancel-6"));

    const answered = await postNewMessage(repoDir, { newBranch: "feat/effort", baseBranch: "main", useWorktree: true }, { clientTrackingId: "new-cancel-6" });

    expect(stopAnswer).toEqual({ stopped: true, phase: "creation" });
    expect(answered.body?.code).toBe("cancelled");
    expect(lastSendOptions).toBeUndefined();
    expect(localBranches(repoDir)).toEqual(["main"]);
    expect(existsSync(join(dirname(repoDir), "repo.feat-effort"))).toBe(false);
  });
});
