/**
 * Claude Code's two layers for the protected control paths
 * (protected-paths.ts).
 *
 * 1. **Flag-tier `permissions.deny` rules** ({@link protectedPathsContributor}),
 *    recomputed per spawn: `Read(//<abs>)`, `Read(//<abs>/**)` and the same
 *    for `Edit` (which covers Write, Edit and NotebookEdit), for every entry,
 *    in its lexical and real form. Measured against the bundled CLI
 *    (claude.protectedPaths.sdk.test.ts): a deny rule wins over user-tier
 *    allow rules, `--allowedTools`, `bypassPermissions` and the CLI's own
 *    in-folder read approval, and follows symlinks to a protected file or
 *    directory. The in-folder approval is why `canUseTool` alone is not
 *    enough: on an Ask axis the CLI approves a Read inside the chat's folder
 *    by itself, so a chat whose folder is the data dir read
 *    `operator/seal.key` with no `canUseTool` call at all. (An in-folder
 *    symlink into the data dir reached `canUseTool` in the build measured,
 *    SDK 0.3.332; the rules cover it either way.)
 *
 * 2. **The `canUseTool` gate** ({@link withProtectedPathGate}), ahead of the
 *    policy, the reviewer, the parent and the user, so nobody can approve it.
 *    It covers what reaches `canUseTool` and gives the agent a clear message.
 *
 * Deliberately not a PreToolUse hook: one would end the in-folder exception in
 * claude-permission-rules.ts (`scanSettingsAllowRules` treats SDK PreToolUse
 * hooks as able to approve), so every in-folder read would prompt.
 *
 * A path a rule can't spell (glob or rule metacharacters) gets no rule and is
 * logged; the gate still covers it.
 */
import { realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { PermissionResult } from "../agents/adapters/claude-code/types.js";
import { createLogger } from "../utils/logger.js";
import type { SpawnSettingsContributor } from "./claude-spawn-options.js";
import { pathArguments } from "./permission-review.js";
import {
  CONTROL_PATHS_UNPROTECTED,
  checkProtectedPath,
  checkProtectedSearchRoot,
  checkProtectedWorkingDir,
  globStaticPrefix,
  protectedEntries,
  protectedPathMessage,
  type ProtectedEntry,
  type ProtectedHit,
} from "./protected-paths.js";

const log = createLogger("claude-protected-paths");

/** Characters a path rule can't carry literally: glob syntax, and the rule's own parentheses. */
const RULE_UNSAFE = /[*?[\]{}()\\!#\0\n\r]/;

/** Deny rules for every entry. `skipped` lists the paths no rule could spell. */
export function protectedPathDenyRules(entries: readonly ProtectedEntry[] = protectedEntries()): { rules: string[]; skipped: string[] } {
  const rules: string[] = [];
  const skipped: string[] = [];
  if (process.platform === "win32") return { rules, skipped: entries.map((e) => e.path) };
  for (const e of entries) {
    const forms = new Set([e.path]);
    try {
      forms.add(realpathSync.native(e.path));
    } catch {
      /* not there yet: the lexical form only */
    }
    for (const p of forms) {
      if (!isAbsolute(p) || RULE_UNSAFE.test(p)) {
        skipped.push(p);
        continue;
      }
      // Readable entries (custom skills) get only the Edit rule.
      for (const tool of e.readable ? ["Edit"] : ["Read", "Edit"]) {
        rules.push(`${tool}(/${p})`);
        if (e.kind === "dir") rules.push(`${tool}(/${p}/**)`);
      }
    }
  }
  return { rules: [...new Set(rules)], skipped: [...new Set(skipped)] };
}

/**
 * Per-spawn contribution: refuses a session whose folder is inside a protected
 * entry (every engine), and adds the deny rules (Claude Code). Not
 * authoritative: deny is one of the two keys a normal contribution may set.
 */
export const protectedPathsContributor: SpawnSettingsContributor = {
  name: "protected-paths",
  contribute(ctx) {
    if (CONTROL_PATHS_UNPROTECTED) return undefined;
    const hit = checkProtectedWorkingDir(ctx.cwd);
    if (hit) return { refusal: `Refusing to start a session in ${ctx.cwd}: ${protectedPathMessage(hit)}` };
    if (ctx.providerKind !== "claude-code") return undefined;
    const { rules, skipped } = protectedPathDenyRules();
    return {
      settings: { permissions: { deny: rules } },
      ...(skipped.length > 0 && {
        notes: [
          {
            level: "warn" as const,
            text: `No deny rule for protected path(s) a rule can't spell (the canUseTool gate still covers them): ${skipped.join(", ")}`,
          },
        ],
      }),
    };
  },
};

const SEARCH_TOOLS = new Set(["Glob", "Grep"]);
/** Built-ins that only read the path they name. */
const READ_TOOLS = new Set(["Read", "NotebookRead", "LS", "Glob", "Grep"]);
/** A plugin or MCP tool whose name says it writes (as permission-review.ts reads names). */
const WRITE_LIKE_TOOL = /write|edit|patch|editor|create|replace|insert|notebook|move|rename|delete|remove|save|upload|put|append/i;

/**
 * The protected path a Claude Code tool call touches, or null. Every path-like
 * argument (Read/Write/Edit's `file_path`, NotebookEdit's `notebook_path`, and
 * any plugin or MCP tool's path keys); for Glob and Grep, also a search root
 * that contains a protected entry.
 */
export function protectedToolCallHit(toolName: string, input: Record<string, unknown>, cwd: string): ProtectedHit | null {
  if (CONTROL_PATHS_UNPROTECTED) return null;
  // Reads are allowed on readable entries (custom skills). An unknown tool is
  // a read only when its name says nothing of writing.
  const access = READ_TOOLS.has(toolName) || (!/^(Write|Edit|MultiEdit|NotebookEdit)$/.test(toolName) && !WRITE_LIKE_TOOL.test(toolName)) ? "read" : "write";
  for (const p of pathArguments(input)) {
    const hit = checkProtectedPath(p, { cwd, access });
    if (hit) return hit;
  }
  if (SEARCH_TOOLS.has(toolName)) {
    const base = typeof input.path === "string" && input.path ? input.path : cwd;
    let root = base;
    if (toolName === "Glob" && typeof input.pattern === "string") {
      const prefix = globStaticPrefix(input.pattern);
      root = isAbsolute(prefix) ? prefix : join(base, prefix);
    }
    return checkProtectedSearchRoot(root, { cwd, refuseAncestors: true });
  }
  return null;
}

type CanUseTool = (toolName: string, input: Record<string, unknown>, opts: never) => Promise<PermissionResult>;

/**
 * Wrap a `canUseTool` so a protected path is refused before anything else
 * decides. `interrupt: false`: the agent reads the message and carries on.
 * `onRefuse` runs on each refusal (claude.ts clears a pending hook-ask
 * override there, which the wrapped decider would otherwise have consumed).
 */
export function withProtectedPathGate<F extends CanUseTool>(canUseTool: F, opts: { cwd: string; onRefuse?: () => void }): F {
  return (async (toolName: string, input: Record<string, unknown>, o: never) => {
    let hit: ProtectedHit | null = null;
    try {
      hit = protectedToolCallHit(toolName, input ?? {}, opts.cwd);
    } catch (err) {
      log.warn(`protected-path check threw for ${toolName}; refusing: ${err}`);
      opts.onRefuse?.();
      return { behavior: "deny", message: "Refused: Callboard could not check this call's paths.", interrupt: false };
    }
    if (hit) {
      log.info(`[PERM-DIAG] protected path refused: tool=${toolName}, path=${hit.path}, entry=${hit.entry}`);
      opts.onRefuse?.();
      return { behavior: "deny", message: protectedPathMessage(hit), interrupt: false };
    }
    return canUseTool(toolName, input, o);
  }) as F;
}
