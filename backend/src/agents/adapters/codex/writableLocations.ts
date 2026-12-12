/**
 * Keeping a Codex workspace-write profile's writable locations from being
 * swapped for a symlink into a protected path.
 *
 * Codex re-resolves the profile's writable paths (the chat's folder, the user's
 * `writable_roots`, `$TMPDIR`, `/tmp`) for every command, and grants write at
 * whatever a path resolves to then. So a writable location whose *parent* the
 * session can also write can be renamed away by the agent and replaced with a
 * symlink to, say, the data dir's `custom-skills/`, and the next command's
 * writes land there (#646 review, measured with real `exec` on codex-cli
 * 0.172.0 and again on 0.177.3).
 *
 * This plan is what stops that on the bundled CLI, not legacy insurance.
 * codex-cli 0.174.0 (openai/codex#64415) applies `none` entries at a writable
 * alias's physical path, so from then on Codex itself refuses a swap into a
 * `none` path such as `chats/`. It does nothing for a `read` entry (the custom
 * skills) or any other path the profile can read but not write: on 0.177.3
 * the swapped write lands there unless this plan is applied
 * (codex.protectedPaths.cli.test.ts, B2, both targets).
 *
 * The parent of a location is writable exactly when the location sits strictly
 * inside another writable location. {@link planSwapSafeWritables} removes that
 * outer writability, as far as it can without breaking the chat:
 *
 * - a user writable root nested inside another writable location is dropped
 *   (it is writable through the outer one anyway);
 * - the chat's folder or `$TMPDIR` under `/tmp`: `/tmp` is excluded
 *   (`exclude_slash_tmp`), so the folder and `$TMPDIR` stay writable;
 * - the chat's folder under `$TMPDIR`: `$TMPDIR` is excluded
 *   (`exclude_tmpdir_env_var`);
 * - a user writable root that contains the chat's folder is dropped.
 *
 * Whatever is still nested after that can't be made safe on Callboard's side
 * (`$TMPDIR` inside the chat's folder, a chat folder of `/`), and the plan says
 * why: the chat then runs on the legacy tier, which claims no protection.
 *
 * A swap by another process outside the sandbox (of a user writable root, say)
 * is not covered: the README lists it as a limit.
 */
import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { CodexSandboxWorkspaceWrite } from "../../../services/codex-execution-route.js";

export interface SwapSafeInput {
  /** The chat's folder (Codex's working directory). */
  cwd: string;
  /** `$TMPDIR` in Codex's environment; absent = no `$TMPDIR` root. */
  tmpdir?: string;
  /** The user's `[sandbox_workspace_write]` (writable roots already filtered for protected paths). */
  workspaceWrite?: CodexSandboxWorkspaceWrite | null;
  /** Where `/tmp` is (tests). */
  slashTmp?: string;
}

export interface SwapSafePlan {
  /** The `[sandbox_workspace_write]` to build the profile from. */
  workspaceWrite: CodexSandboxWorkspaceWrite;
  /** What was changed and why, one line each, for the log. */
  changes: string[];
  /** Set when no profile can be made swap-safe: why. The chat runs on the legacy tier. */
  unprotectable?: string;
}

const DEFAULT_SLASH_TMP = "/tmp";

/** `realpath` of the longest existing prefix, the rest appended. */
function real(p: string): string {
  let cur = p;
  const rest: string[] = [];
  for (;;) {
    try {
      const r = realpathSync.native(cur);
      return rest.length ? join(r, ...rest.reverse()) : r;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return p;
      rest.push(basename(cur));
      cur = parent;
    }
  }
}

function forms(p: string): string[] {
  const lexical = resolve(p);
  return [...new Set([lexical, real(lexical)])];
}

/** `inner` lies strictly inside `outer` (in any lexical/real combination), so `inner`'s parent is within `outer`. */
export function strictlyInside(inner: string, outer: string): boolean {
  for (const i of forms(inner))
    for (const o of forms(outer)) {
      if (i === o) continue;
      if (i.startsWith(o.endsWith(sep) ? o : o + sep)) return true;
    }
  return false;
}

function same(a: string, b: string): boolean {
  const fb = forms(b);
  return forms(a).some((f) => fb.includes(f));
}

interface Location {
  kind: "cwd" | "root" | "slash_tmp" | "tmpdir";
  path: string;
}

/** The workspace-write profile's writable locations under `ww`. */
function locations(cwd: string, tmpdir: string | undefined, ww: CodexSandboxWorkspaceWrite, slashTmp = DEFAULT_SLASH_TMP): Location[] {
  const out: Location[] = [{ kind: "cwd", path: cwd }];
  for (const r of ww.writableRoots ?? []) out.push({ kind: "root", path: r });
  if (!ww.excludeSlashTmp) out.push({ kind: "slash_tmp", path: slashTmp });
  if (!ww.excludeTmpdirEnvVar && tmpdir) out.push({ kind: "tmpdir", path: tmpdir });
  return out;
}

const describe = (l: Location) =>
  l.kind === "cwd" ? `the chat's folder ${l.path}` : l.kind === "root" ? `writable root ${l.path}` : l.kind === "tmpdir" ? `$TMPDIR (${l.path})` : "/tmp";

/** Every writable location that sits strictly inside another one: its parent is writable, so it can be swapped. */
export function swappableLocations(
  cwd: string,
  tmpdir: string | undefined,
  ww: CodexSandboxWorkspaceWrite,
  slashTmp = DEFAULT_SLASH_TMP,
): { inner: Location; outer: Location }[] {
  const all = locations(cwd, tmpdir, ww, slashTmp);
  const out: { inner: Location; outer: Location }[] = [];
  for (const inner of all)
    for (const outer of all) {
      if (inner === outer) continue;
      if (strictlyInside(inner.path, outer.path)) {
        out.push({ inner, outer });
        break;
      }
    }
  return out;
}

/** See the module comment. */
export function planSwapSafeWritables(input: SwapSafeInput): SwapSafePlan {
  const cwd = resolve(input.cwd);
  const tmpdir = input.tmpdir ? resolve(input.tmpdir) : undefined;
  const ww: CodexSandboxWorkspaceWrite = { ...(input.workspaceWrite ?? {}) };
  const changes: string[] = [];
  const SLASH_TMP = input.slashTmp ?? DEFAULT_SLASH_TMP;

  // Dedupe the user's roots, and drop one equal to the chat's folder (redundant).
  let roots = [...new Set((ww.writableRoots ?? []).map((r) => resolve(r)))];
  roots = roots.filter((r, i) => {
    const dup = same(r, cwd) || roots.slice(0, i).some((o) => same(r, o));
    if (dup) changes.push(`dropped writable root ${r}: the same place is already writable`);
    return !dup;
  });

  // The chat's folder under /tmp or $TMPDIR: exclude those (the folder stays writable on its own).
  if (!ww.excludeSlashTmp && strictlyInside(cwd, SLASH_TMP)) {
    ww.excludeSlashTmp = true;
    changes.push(`excluded /tmp: the chat's folder ${cwd} is inside it, and could be swapped for a link`);
  }
  if (!ww.excludeTmpdirEnvVar && tmpdir && strictlyInside(cwd, tmpdir)) {
    ww.excludeTmpdirEnvVar = true;
    changes.push(`excluded $TMPDIR (${tmpdir}): the chat's folder ${cwd} is inside it, and could be swapped for a link`);
  }
  // A user root containing the chat's folder: dropped.
  roots = roots.filter((r) => {
    if (!strictlyInside(cwd, r)) return true;
    changes.push(`dropped writable root ${r}: it contains the chat's folder ${cwd}, which could be swapped for a link`);
    return false;
  });
  // $TMPDIR under /tmp: exclude /tmp ($TMPDIR stays writable on its own).
  if (!ww.excludeSlashTmp && !ww.excludeTmpdirEnvVar && tmpdir && tmpdir !== SLASH_TMP && strictlyInside(tmpdir, SLASH_TMP)) {
    ww.excludeSlashTmp = true;
    changes.push(`excluded /tmp: $TMPDIR (${tmpdir}) is inside it, and could be swapped for a link`);
  }
  // A user root nested inside any other writable location: dropped (writable through that one anyway).
  for (const r of [...roots]) {
    const rest = roots.filter((o) => o !== r);
    const outer = locations(cwd, tmpdir, { ...ww, writableRoots: rest }, SLASH_TMP).find((l) => strictlyInside(r, l.path));
    if (!outer) continue;
    roots = rest;
    changes.push(`dropped writable root ${r}: it is inside ${describe(outer)}, so it could be swapped for a link (and is writable through it anyway)`);
  }
  if (roots.length > 0) ww.writableRoots = roots;
  else delete ww.writableRoots;

  // Whatever is still nested can't be fixed here.
  const left = swappableLocations(cwd, tmpdir, ww, SLASH_TMP);
  if (left.length > 0) {
    const { inner, outer } = left[0];
    return {
      workspaceWrite: ww,
      changes,
      unprotectable: `${describe(inner)} is inside ${describe(outer)}, so the agent could swap it for a link into a protected folder`,
    };
  }
  return { workspaceWrite: ww, changes };
}

/**
 * Every directory the profile must pin in place (give its own entry, so it is
 * a mount point the agent can't rename): each existing protected root that
 * sits strictly inside a writable location, and each of its ancestors that
 * does (#646 review B3). Renaming any of them would carry the protected
 * entries out from under their `none` entries. A root that *is* a writable
 * location is a mount point already.
 */
export function pinsFor(
  roots: readonly string[],
  cwd: string,
  tmpdir: string | undefined,
  ww: CodexSandboxWorkspaceWrite,
  slashTmp = DEFAULT_SLASH_TMP,
): string[] {
  const writable = locations(resolve(cwd), tmpdir ? resolve(tmpdir) : undefined, ww, slashTmp).map((l) => l.path);
  const pins = new Set<string>();
  for (const root of roots) {
    for (const w of writable) {
      for (const wf of forms(w)) {
        // Walk up from the root while still strictly inside this writable location.
        let cur = resolve(root);
        while (cur !== wf && cur.startsWith(wf.endsWith(sep) ? wf : wf + sep)) {
          pins.add(cur);
          const parent = dirname(cur);
          if (parent === cur) break;
          cur = parent;
        }
      }
    }
  }
  return [...pins];
}
