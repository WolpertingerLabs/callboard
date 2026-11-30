/**
 * Workspace — the persisted "where work happens" entity: path, git isolation,
 * and (for worktrees) the *intent* that created it.
 *
 * See plans/workspace-object.md. Phase 1 is additive only: workspaces are
 * written when a chat is started with `useWorktree`, and nothing reads from
 * them yet. `Chat.folder`/`Chat.displayFolder` remain the truth for log paths.
 *
 * READ PRECEDENCE (applies from the moment anything starts reading these):
 * where a value could come from either the workspace record or a chat's path
 * fields, the workspace wins when present and the path fields are the fallback.
 * Never write both from different code paths.
 */

/**
 * Longest a workspace name may be.
 *
 * Shared because both ends enforce it: the store rejects longer names and the
 * rename control caps its input, and a UI that let a user type past the limit
 * would only be showing them a rejection they could have been spared.
 */
export const WORKSPACE_NAME_MAX = 200;

/** Whether work happens in the checkout as-is, or in a git worktree of it. */
export type WorkspaceIsolation = "local" | "worktree";

/**
 * Why a worktree exists — captured at creation time, because git cannot tell
 * us afterwards. "branch-off" created a new branch from a base; the other two
 * checked out something that already existed.
 */
export type WorktreeMode = "branch-off" | "checkout-branch" | "checkout-pr";

export interface WorkspaceWorktree {
  /**
   * True only when Callboard created this worktree. The safety property that
   * gates removal (Phase 2): a directory the user pointed us at is never ours
   * to delete, so anything we merely found on disk is `false`.
   */
  owned: boolean;
  mode: WorktreeMode;
  /** Branch checked out in the worktree. */
  branch: string;
  /** Base the branch was created from ("branch-off" only; absent means HEAD). */
  baseBranch?: string;
  /** PR the worktree was checked out for ("checkout-pr" only). */
  prNumber?: number;
}

export interface Workspace {
  /**
   * Opaque identifier. NEVER parse this back into a path, a branch, or
   * anything else — it carries no meaning beyond identity. Use `cwd` for the
   * directory and `worktree.branch` for the branch.
   */
  id: string;
  /** User-visible label. Renameable; defaults to the last segment of `cwd`. */
  name: string;
  /** Absolute path work happens in. */
  cwd: string;
  /** Main checkout, when `cwd` is a worktree of it. */
  repoPath?: string;
  isolation: WorkspaceIsolation;
  /** Present iff `isolation === "worktree"`. */
  worktree?: WorkspaceWorktree;
  status: "active" | "archived";
  createdAt: string;
  archivedAt?: string;
}

/** Create payload — everything a caller supplies; the store owns id/status/timestamps. */
export interface WorkspacePayload {
  /** Defaults to the last segment of `cwd` when omitted. */
  name?: string;
  cwd: string;
  repoPath?: string;
  isolation: WorkspaceIsolation;
  worktree?: WorkspaceWorktree;
}

// ── Removability (Phase 2) ──────────────────────────────────────────
//
// Whether a workspace's worktree may be removed, and — far more useful — why
// not. Every automatic removal is gated on this, and a caller that asked for
// an archive gets the blockers back so a refusal is legible rather than
// silent.
//
// "Removed" throughout this section means **quarantined**: moved to
// ~/.callboard/trash/ and that one worktree unregistered (never a
// repository-wide `git worktree prune`), never deleted. See utils/worktree-trash.ts for why, and for how to restore one.

/**
 * Why a worktree was NOT removed. Ordered from "never was a candidate" to
 * "would have destroyed work".
 */
export type WorkspaceRemovalBlocker =
  /** Not a worktree at all. A directory the user works in is never removed. */
  | "not-a-worktree"
  /** `worktree.owned` is false — Callboard did not create it. */
  | "not-owned"
  /** A worktree record with no `repoPath`; there is no repo to run removal from. */
  | "no-repo-path"
  /** The directory is already gone. Nothing to remove. */
  | "cwd-missing"
  /** The directory is no longer a worktree of the recorded repo. */
  | "not-a-worktree-on-disk"
  /**
   * No identity token. Every record written before Phase 2, and every worktree
   * the user recreated by hand. Reads as "not ours" and stays.
   */
  | "token-missing"
  /** A token naming a different workspace. */
  | "token-mismatch"
  /** Another active workspace still references this directory (ref-count > 0). */
  | "shared-cwd"
  /**
   * The worktree involves submodules. `mv` does not mind them, but the
   * unregistration that follows deletes the worktree's admin dir — and a
   * submodule initialised in a worktree keeps its **object database** there, so
   * unregistering destroys submodule history that quarantine cannot give back.
   */
  | "has-submodules"
  /** Staged or unstaged modifications to tracked files. */
  | "uncommitted-changes"
  /** Untracked files in the working tree. */
  | "untracked-files"
  /** Commits reachable from HEAD and from no other ref. */
  | "unpushed-commits"
  /**
   * An agent session is still live in this directory, or one refused to stop
   * within the teardown timeout. Moving a directory out from under a running
   * subprocess is how a removal ends up half-done.
   */
  | "session-still-running"
  /**
   * The directory contains one of Callboard's protected control entries (an
   * app plugin's folder, a marketplace, …) or lies inside one: moving it would
   * move them too.
   */
  | "contains-protected"
  /** A git command failed, so cleanliness could not be established. Refuse. */
  | "git-check-failed"
  /** The trash directory is on another filesystem, so the move is not atomic. */
  | "quarantine-cross-device"
  /** Every check passed but the quarantine itself failed. Nothing was moved. */
  | "quarantine-failed";

export interface WorkspaceRemovalReason {
  code: WorkspaceRemovalBlocker;
  /** Human-readable detail — safe to surface directly. */
  detail: string;
}

/**
 * Gitignored entries that would travel into the trash with the directory.
 * Informational only — never a blocker (see utils/worktree-trash.ts).
 */
export interface WorkspaceIgnoredPreview {
  /** Collapsed paths relative to the worktree, capped. */
  entries: string[];
  truncated: boolean;
  /** Set when git could not be asked. Still not a blocker. */
  error?: string;
}

export interface WorkspaceRemovability {
  /** True only when every gate passed. Never inferred from an empty list. */
  removable: boolean;
  /** All blockers, not just the first — a caller should see every reason. */
  blockers: WorkspaceRemovalReason[];
  /**
   * What would move to the trash alongside the tracked files. Only computed
   * when `removable` is true: for a workspace that is staying put there is
   * nothing to preview, and the listing pays a git subprocess per entry.
   */
  ignored?: WorkspaceIgnoredPreview;
}

// ── Directory state ─────────────────────────────────────────────────
//
// Nothing reaps workspace records. `recordWorktreeWorkspace` archives a stale
// one only when a new record is written for the same path, so a worktree
// removed outside Callboard (`wt merge`, `git worktree remove`) leaves its
// record `active` forever: 7 of 10 on the author's machine point at
// directories that are gone.
//
// The fix is NOT to archive them automatically, and the reason is the same one
// that governs adoption: **absence of a directory is evidence, not proof.** An
// unmounted volume is indistinguishable from a deleted worktree, and the
// record is the only thing that remembers a worktree existed at all — archiving
// it on a `stat` that failed for an unrelated reason throws away the provenance
// that would let it be cleaned up later. So the state is *observed and
// reported*; acting on it is a user's decision, exactly as with adoption.

/**
 * What a record's directory looks like right now.
 *
 * **Computed on every read, never stored.** A stored flag is a claim about the
 * filesystem frozen at write time — it would go stale the moment a volume is
 * remounted, a worktree is restored from the trash, or a directory is recreated
 * by hand, and a stale "missing" is exactly the thing that would justify a
 * destructive cleanup that should never have run.
 */
export type WorkspaceDirectoryState =
  /** The directory exists, and still is what the record says it is. */
  | "present"
  /**
   * Nothing at `cwd`. Evidence, not proof — see above. Surface it so a user can
   * archive the record; never archive it on this basis alone.
   */
  | "missing"
  /**
   * The directory exists but is no longer a git worktree of the recorded
   * `repoPath` — pruned, converted to a plain directory, or recreated by hand.
   * Distinct from "missing": there is a directory here, and it may hold work.
   * Nothing here is Callboard's to remove either (Phase 2 blocks on
   * `not-a-worktree-on-disk`), so this is also report-only.
   *
   * Only reachable for a record that actually claims its `cwd` is a worktree —
   * i.e. `isolation: "worktree"` with a `repoPath` naming a *different*
   * directory. A `local` record describes a plain folder and is `present`
   * whenever it exists.
   */
  | "not-a-worktree";

/** A directory state with the sentence that explains it. */
export interface WorkspaceDirectory {
  state: WorkspaceDirectoryState;
  /** Human-readable, always set — safe to surface directly. */
  detail: string;
}

/**
 * A workspace plus the freshly observed state of its directory.
 *
 * **This is the cheap shape.** Everything here is a registry read plus an
 * `lstat` of one `.git` entry — no `git status`, no `rev-list`, no submodule
 * scan. The removal verdict is {@link WorkspaceWithRemovability}, which is a
 * strictly more expensive thing to ask for and therefore a separate type rather
 * than an optional field.
 */
export interface WorkspaceEntry extends Workspace {
  /**
   * Observed at read time, never persisted. A `missing` or `not-a-worktree`
   * entry is something to *offer* a user ("this record points at a directory
   * that no longer exists — archive it?"), never something to act on.
   */
  directory: WorkspaceDirectory;
  /**
   * Chats linked to this workspace by `workspaceId`.
   *
   * Archiving interrupts every one of them and stamps it archived — before the
   * removability gate runs, so it happens even when the directory is left
   * exactly where it is. A listing that does not state this number is
   * describing a gentler action than archiving performs, which is why the
   * count travels with the record rather than being an optional extra a caller
   * may forget to fetch.
   */
  chatCount?: number;
}

/**
 * A {@link WorkspaceEntry} with the removal verdict attached.
 *
 * ## Why nothing should ask for a list of these
 *
 * Producing one verdict is roughly five sequential git subprocesses —
 * `rev-parse` (deliberately uncached), `status --porcelain` + `for-each-ref` +
 * `rev-list` via the cleanliness check, a submodule scan, and `status --ignored`
 * on top when the answer comes back removable. All of them are synchronous, so
 * they do not merely make the caller wait: they hold the whole daemon. Measured
 * against 65 active records, a listing that carried a verdict per record took
 * 1.6 s and a trivial `GET /api/auth/status` fired 150 ms into it took 1.53 s —
 * the express thread was simply gone, SSE and chat input with it.
 *
 * So nothing polls a list of these. The one caller is the agent-facing
 * `list_workspaces` tool, where a verdict per record is the whole point of the
 * call and an agent asked for it explicitly.
 *
 * **The verdict is an affordance, never the gate.** `archiveWorkspace`
 * re-evaluates removability on every call and acts only on its own answer;
 * nothing accepts a verdict from a caller, and adding that would hand the
 * safety property to the client.
 */
export interface WorkspaceWithRemovability extends WorkspaceEntry {
  removability: WorkspaceRemovability;
}

/**
 * The three independent things that make a worktree unsafe to remove, plus the
 * "a git command failed" case. Reported by `checkWorktreeClean` in
 * backend/src/utils/git.ts, whose `WorktreeCleanliness` is an alias of this —
 * one definition, so the shape a caller is shown and the shape the gate reads can
 * never drift apart.
 */
export interface WorkspaceCleanliness {
  /** True only when all three checks passed and no git command failed. */
  clean: boolean;
  uncommittedChanges: boolean;
  untrackedFiles: boolean;
  /** Commits reachable from HEAD and from no other ref in the repository. */
  unpushedCommits: boolean;
  /** Set when a git command failed; `clean` is then always false. */
  error?: string;
}

/**
 * What happened to the directory.
 *
 * `partial` is the honest answer to a failed removal, and it exists because the
 * previous design lied about one: `git worktree remove` can delete tracked
 * files, delete the admin dir and unregister the worktree and *still* exit
 * non-zero, which was reported as "kept". A record in that state can never be
 * cleaned up — the directory exists, it is no longer a worktree, and the
 * identity token that proved ownership is gone.
 */
export type WorktreeDisposition =
  /** Moved to the trash and unregistered. Restorable. */
  | "quarantined"
  /** Untouched: a gate refused, or there was no worktree to act on. */
  | "kept"
  /** Acted on and now in an inconsistent state. `state` says what was found. */
  | "partial";

/** What the directory looked like on re-inspection after a failed removal. */
export interface WorktreeInspection {
  cwdExists: boolean;
  /** Still listed by `git worktree list` in the recorded main repo. */
  registeredWorktree: boolean;
  /** The git admin dir (`<repo>/.git/worktrees/<slug>`) still resolves. */
  adminDirExists: boolean;
  /** The Callboard identity token is still readable there. */
  tokenPresent: boolean;
}

/** Result of the lifecycle archive (cascade + ref-counted worktree quarantine). */
export interface ArchiveWorkspaceResult {
  /** Refused means no cascade or archive occurred. Optional for older servers. */
  outcome?: "archived" | "refused";
  workspace: Workspace;
  /** Chats that belonged to the workspace, and whether a live session was stopped. */
  chats: Array<{ chatId: string; interrupted: boolean }>;
  worktree: {
    /**
     * True when the directory was moved into the trash. That includes a
     * `partial` outcome where the move landed but git's bookkeeping did not —
     * `disposition` is the field to branch on, this one only says whether the
     * directory is still where it was.
     */
    removed: boolean;
    /** Which of the three outcomes this was. */
    disposition: WorktreeDisposition;
    /** The directory that was (or was not) quarantined. */
    path: string;
    /** Where it went. Only set when `disposition === "quarantined"`. */
    trashPath?: string;
    /** Empty only when `removed` is true. */
    blockers: WorkspaceRemovalReason[];
    /** What was found on re-inspection. Only set when `disposition === "partial"`. */
    state?: WorktreeInspection;
    /** Ignored entries that moved with it. Only set when quarantined. */
    ignored?: WorkspaceIgnoredPreview;
  };
  /**
   * What the retention sweep deleted on the way out, when it deleted anything.
   *
   * A successful quarantine runs {@link sweepTrash}, which permanently removes
   * **every** past-retention trash entry — not just this workspace's. That is
   * the one deletion in the whole archive path, so it is returned rather than
   * only logged: a caller that said "nothing is deleted" needs to be able to
   * tell the user what in fact was.
   */
  trashSweep?: {
    /** Trash entry names that were deleted. */
    removed: string[];
    /** Entries the sweep tried and failed to delete. */
    errors?: string[];
  };
}

// ── Adoption (Phase 2b) ─────────────────────────────────────────────
//
// Phase 1 never infers ownership, which is right and which leaves every
// worktree that predates the entity `owned: false` and permanently untouchable
// by Phase 2. Adoption is the way out, and it is deliberately narrow: a human
// (or an agent acting on one's behalf) names specific paths, and only those are
// marked `owned`.
//
// ONE RULE GOVERNS THIS WHOLE SECTION:
//
//   **Pattern-matching may only ever be used to OFFER. It never ACTS.**
//
// Callboard has used at least two worktree naming conventions, so a path
// pattern is a guess about the past, not evidence. {@link WorktreeNamingGuess}
// therefore appears on the *discovery* type only — never on an adoption input,
// never on a workspace record, and nothing in the adoption path reads it.

/**
 * Which Callboard worktree naming convention a path looks like.
 *
 * A GUESS, always. `current` is the layout `ensureWorktreeDetailed` produces today
 * (`<repo-parent>/<repo-name>.<branch-with-slashes-hyphenated>`); `legacy` is
 * the older `<repo-name>-wt-<suffix>` form. Neither proves Callboard created
 * anything — a user can make either by hand, and Callboard may have made a
 * worktree that matches neither (the path is derived from the branch name,
 * which changes).
 */
export type WorktreeNamingConvention = "current" | "legacy" | "unrecognized";

/**
 * The naming heuristic's opinion about one path. **Presentation only.** It
 * exists so a human deciding what to adopt can see "this looks like ours",
 * and it must never reach a decision — see the section header above.
 */
export interface WorktreeNamingGuess {
  convention: WorktreeNamingConvention;
  /** `convention !== "unrecognized"`. Convenience for a UI, not a permission. */
  matches: boolean;
  /** Human-readable, and honest about being a guess. Safe to surface directly. */
  detail: string;
}

/** Approximate on-disk size of a worktree. The number that motivates adoption. */
export interface WorktreeDiskUsage {
  /** Bytes, from `du -sk`. Absent when it could not be measured. */
  bytes?: number;
  /** Why there is no number: a `du` failure, a timeout, or a skipped budget. */
  error?: string;
}

/**
 * Why {@link UnmanagedWorktree} could not be adopted even if asked. Same codes
 * the adoption call returns, so discovery can show the refusal *before* anyone
 * tries. Cleanliness is deliberately not among them: a dirty worktree is
 * adoptable (cleanliness gates removal, not management).
 */
export type WorkspaceAdoptionRefusal =
  /** No git repository at the given repo path, or git could not be asked. */
  | "not-a-git-repo"
  /** The path is not in `git worktree list` for that repo. */
  | "not-a-registered-worktree"
  /** The main checkout (or a bare repo). Never adoptable, never removable. */
  | "main-checkout"
  /** An active workspace record already covers this directory. */
  | "already-managed"
  /**
   * No git admin dir resolves for the path, so the identity token cannot be
   * written. A record without a token could never be removed by Phase 2, so
   * creating one would be a lie about being managed.
   */
  | "admin-dir-unresolvable"
  /** Detached HEAD: git reports no branch, and a record requires one. */
  | "detached-head"
  /** The token write (or its read-back verification) failed. No record kept. */
  | "token-write-failed"
  /** The record itself could not be written. */
  | "record-write-failed";

/**
 * A git worktree with no active workspace record — an adoption *candidate*.
 *
 * Everything here is read-only observation. Producing this list creates no
 * record, writes no token and modifies nothing.
 */
export interface UnmanagedWorktree {
  /** Absolute, resolved. This is what the caller passes back to adopt it. */
  path: string;
  /** Null on a detached HEAD, which is also why it would refuse adoption. */
  branch: string | null;
  /** The main checkout it is registered against. */
  repoPath: string;
  /** HEURISTIC. Display only — see the section header. */
  naming: WorktreeNamingGuess;
  /** From the same `checkWorktreeClean` that gates removal in Phase 2. */
  cleanliness: WorkspaceCleanliness;
  /** What would travel into the trash if this were ever archived. */
  ignored: WorkspaceIgnoredPreview;
  diskUsage: WorktreeDiskUsage;
  /** True when {@link adoptionBlockers} is empty. */
  adoptable: boolean;
  adoptionBlockers: WorkspaceRefusalReason[];
}

/** A refusal code with the detail that explains it. */
export interface WorkspaceRefusalReason {
  code: WorkspaceAdoptionRefusal;
  detail: string;
}

/** Result of a read-only discovery pass over one repository. */
export interface UnmanagedWorktreeListing {
  /** The main checkout every path below is a worktree of. */
  repoPath: string;
  /** Registered worktrees, including the main checkout. */
  totalWorktrees: number;
  /** How many of those already have an active workspace record. */
  managedWorktrees: number;
  /** The candidates: registered, not the main checkout, and unmanaged. */
  worktrees: UnmanagedWorktree[];
  /** Set when the disk-usage budget ran out before every entry was measured. */
  diskUsageNote?: string;
}

/** What happened to one path in an adoption call. */
export interface WorkspaceAdoptionOutcome {
  /** The path as the caller gave it, resolved. */
  path: string;
  adopted: boolean;
  /** The record that was created. Only when `adopted`. */
  workspace?: Workspace;
  /** Why not. Only when `!adopted`. */
  refusal?: WorkspaceRefusalReason;
  /**
   * The Phase 2 verdict for the freshly adopted record — whether archiving it
   * would now quarantine the worktree, and every reason it would not. Adoption
   * never gates on this; it is reported so a caller can see, for instance, that
   * the worktree it just adopted is dirty and therefore still unremovable.
   */
  removability?: WorkspaceRemovability;
}

export interface AdoptWorktreesResult {
  outcomes: WorkspaceAdoptionOutcome[];
  adopted: number;
  refused: number;
}

// ── Creation (Phase 4b) ─────────────────────────────────────────────
//
// The exposed `create_workspace` writes **local records only**, and the reason
// is the invariant Phase 2b spent a whole phase defending:
//
//   **`owned: true` has exactly two writers.** `recordWorktreeWorkspace` ("this
//   call ran git worktree add") and `adoptWorktrees` ("a caller named this
//   path"). A third would redefine what the removal gate guarantees.
//
// A creation route is the obvious place a third one appears — it accepts a
// `worktree` block, and the store's `createWorkspace` will happily write
// `owned: true` from one. So the exposed surface never offers the field, never
// offers `isolation`, and never writes a worktree block at all: a record it
// produces has no `worktree`, so `owned` does not exist on it.
//
// The second hole is quieter. Creating a record for a directory that is already
// a git worktree would be *adoption without adoption's gates* — no identity
// token, no registration check, no branch — and it would make that worktree
// permanently unadoptable, because adoption refuses `already-managed` on any
// directory with an active record. A worktree could be pushed out of the
// backlog into a state where nothing can ever clean it up. So a linked worktree
// is refused here and sent to adopt_worktrees, which is the path with the gates.

/** Why a workspace record was not created. */
export type WorkspaceCreationRefusal =
  /** Empty, over-long, or carrying control/bidi characters. */
  | "invalid-name"
  /** No `cwd` given. */
  | "cwd-required"
  /** Nothing at that path. A record for a directory that is not there is born `missing`. */
  | "cwd-missing"
  /** The path exists but is a file, a socket, something that is not a directory. */
  | "not-a-directory"
  /**
   * The directory is a linked git worktree. Adoption's job, and only adoption's:
   * it writes the identity token and checks registration, and a plain record
   * here would make the worktree unadoptable forever (`already-managed`).
   */
  | "is-a-worktree"
  /** The record itself could not be written. */
  | "record-write-failed";

/** Result of creating one workspace record. */
export interface CreateWorkspaceResult {
  created: boolean;
  /** The record. Only when `created`. */
  workspace?: Workspace;
  /** Why not. Only when `!created`. */
  refusal?: { code: WorkspaceCreationRefusal; detail: string };
  /**
   * Other active records that already claimed this directory.
   *
   * Not a refusal — several workspaces on one `cwd` is a supported state and is
   * the point of having a create call at all ("two pieces of work in the same
   * checkout"). It is reported because it is also how a caller creates a
   * duplicate by accident.
   */
  sharedWith?: Array<{ id: string; name: string }>;
}
