/**
 * Test support: a `.git` ceiling for fixtures under a shared temp directory.
 *
 * Code that walks up from a directory looking for `.git` (chat-repo-scope's
 * ancestor rule, the live branch resolver) reads every ancestor of a fixture,
 * not just the fixture. Under `/tmp` that includes `/tmp/.git`, which other
 * processes create without asking: a Codex `workspace-write` sandbox makes
 * `/tmp` a writable root and protects `<root>/.git` read-only, and when that
 * path is missing it creates an empty `/tmp/.git` on the host as the bind-mount
 * target for the turn's lifetime. With the suite's real Codex CLI test running
 * in a parallel worker, a fixture asserting "nothing above me is a repository"
 * read `refused` instead of `null` on whichever run overlapped a turn.
 *
 * This is `GIT_CEILING_DIRECTORIES` for the fixture: `.git` entries in strict
 * ancestors of the ceiling are reported absent; everything at or below it is
 * the real filesystem. Install it with `vi.mock("node:fs", ...)` so the code
 * under test sees it too.
 */
import type { PathLike } from "node:fs";
import { basename, dirname, resolve, sep } from "node:path";

export function existsSyncUnderCeiling(real: (path: PathLike) => boolean, ceiling: () => string | undefined): (path: PathLike) => boolean {
  return (path) => {
    const top = ceiling();
    if (top && typeof path === "string" && basename(path) === ".git") {
      const holder = resolve(dirname(path));
      const root = resolve(top);
      // A strict ancestor of the ceiling: outside the fixture's world.
      if (holder !== root && root.startsWith(holder.endsWith(sep) ? holder : holder + sep)) return false;
    }
    return real(path);
  };
}
