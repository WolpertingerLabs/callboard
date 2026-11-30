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
 *
 * App plugin entries (class `plugin`, plugin-protection.ts) are writable to a
 * chat whose Code execution is Allow, read at each call. A spawn at any other
 * level gets their `Edit` deny rules; a spawn at Allow gets the same rules as
 * `ask` instead, so every write still reaches the gate, which reads the level
 * again (it may have changed since the spawn).
 */
import { realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { PermissionResult } from "../agents/adapters/claude-code/types.js";
import { createLogger } from "../utils/logger.js";
import type { SpawnSettingsContributor } from "./claude-spawn-options.js";
import { pathArguments } from "./permission-review.js";
import { verifyProtectedRoots } from "./protected-root-identity.js";
import {
  CONTROL_PATHS_UNPROTECTED,
  checkProtectedPath,
  checkProtectedSearchRoot,
  checkProtectedWorkingDir,
  globStaticPrefix,
  isWithin,
  protectedEntries,
  protectedPathMessage,
  type ProtectedEntry,
  type ProtectedHit,
} from "./protected-paths.js";

const log = createLogger("claude-protected-paths");

/** Characters a path rule can't carry literally: glob syntax, and the rule's own parentheses. */
const RULE_UNSAFE = /[*?[\]{}()\\!#\0\n\r]/;

/**
 * Deny rules for every entry. `skipped` lists the paths no rule could spell.
 * With `pluginWrites` (the spawn's Code execution is Allow), the `plugin`
 * entries' rules go to `ask` instead of `rules`.
 */
export function protectedPathDenyRules(
  entries: readonly ProtectedEntry[] = protectedEntries(),
  opts: { pluginWrites?: boolean } = {},
): { rules: string[]; ask: string[]; skipped: string[]; skippedPlugin: string[] } {
  const rules: string[] = [];
  const ask: string[] = [];
  const skipped: string[] = [];
  const skippedPlugin: string[] = [];
  if (process.platform === "win32")
    return { rules, ask, skipped: entries.map((e) => e.path), skippedPlugin: entries.filter((e) => e.class === "plugin").map((e) => e.path) };
  for (const e of entries) {
    const into = e.class === "plugin" && opts.pluginWrites ? ask : rules;
    const forms = new Set([e.path]);
    try {
      forms.add(realpathSync.native(e.path));
    } catch {
      /* not there yet: the lexical form only */
    }
    for (const p of forms) {
      if (!isAbsolute(p) || RULE_UNSAFE.test(p)) {
        skipped.push(p);
        if (e.class === "plugin") skippedPlugin.push(p);
        continue;
      }
      // Readable entries (custom skills, plugins) get only the Edit rule.
      for (const tool of e.readable ? ["Edit"] : ["Read", "Edit"]) {
        into.push(`${tool}(/${p})`);
        if (e.kind === "dir") into.push(`${tool}(/${p}/**)`);
      }
    }
  }
  return { rules: [...new Set(rules)], ask: [...new Set(ask)], skipped: [...new Set(skipped)], skippedPlugin: [...new Set(skippedPlugin)] };
}

/**
 * Per-spawn contribution: refuses a session whose folder is inside a protected
 * entry (every engine), and adds the deny rules (Claude Code). Not
 * authoritative: deny is one of the two keys a normal contribution may set.
 */
/** Sessions whose missing deny rules were already logged (one line per session, not per spawn). */
const loggedMissingRules = new WeakSet<object>();

/**
 * The tools the CLI approves by itself for in-folder reads. When a protected
 * entry inside the chat's folder has no deny rule, these get flag-tier `ask`
 * rules instead, so every such call reaches `canUseTool`, whose gate refuses
 * a protected path on every level (Ask included, never as a prompt). Other
 * calls are then decided by the policy as usual (on an Ask axis, a prompt).
 */
export const IN_FOLDER_READ_TOOLS = ["Read", "Glob", "Grep"] as const;

/**
 * The same, for writes: when an app plugin entry a rule can't spell is inside
 * the chat's folder, every write tool is sent to `canUseTool` with an ask
 * rule, since the CLI may approve an in-folder edit by itself.
 */
export const IN_FOLDER_WRITE_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit"] as const;

export const protectedPathsContributor: SpawnSettingsContributor = {
  name: "protected-paths",
  contribute(ctx) {
    if (CONTROL_PATHS_UNPROTECTED) return undefined;
    // A protected root renamed away (or replaced) since it was recorded: every
    // path-based check would protect the wrong place. Claude Code's and pi's
    // protection is path-based on every permission level; Codex checks in
    // codexProtectedPathFields, only for the confined tiers (full access has
    // no path protection to lose, so it isn't blocked).
    if (ctx.providerKind !== "codex") {
      const roots = verifyProtectedRoots();
      if (!roots.ok) return { refusal: `Refusing to start this session: ${roots.reason}` };
    }
    const hit = checkProtectedWorkingDir(ctx.cwd);
    if (hit) return { refusal: `Refusing to start a session in ${ctx.cwd}: ${protectedPathMessage(hit)}` };
    if (ctx.providerKind !== "claude-code") return undefined;
    // Read now: a spawn at Allow gets ask rules for plugin entries, so the gate decides each write live.
    const pluginWrites = ctx.codeExecution() === "allow";
    const { rules, ask, skipped, skippedPlugin } = protectedPathDenyRules(protectedEntries(), { pluginWrites });
    // An unspellable entry the CLI's in-folder approval could reach: inside the
    // folder, read lexically or through the folder's real path.
    let cwdReal = ctx.cwd;
    try {
      cwdReal = realpathSync.native(ctx.cwd);
    } catch {
      /* the lexical folder only */
    }
    const inFolderOf = (paths: string[]) => paths.filter((p) => isWithin(ctx.cwd, p) || isWithin(cwdReal, p));
    const inFolder = inFolderOf(skipped.filter((p) => !skippedPlugin.includes(p)));
    const pluginInFolder = inFolderOf(skippedPlugin);
    if (skipped.length > 0 && !loggedMissingRules.has(ctx)) {
      loggedMissingRules.add(ctx);
      log.warn(
        `No CLI-tier deny rule for protected path(s) a rule can't spell: ${skipped.join(", ")}. The canUseTool gate refuses them on every level` +
          (inFolder.length > 0 ? `; ${IN_FOLDER_READ_TOOLS.join("/")} in ${ctx.cwd} are sent to it with ask rules, since the folder contains them` : "") +
          (pluginInFolder.length > 0
            ? `; ${IN_FOLDER_WRITE_TOOLS.join("/")} in ${ctx.cwd} are sent to it with ask rules, since the folder contains an app plugin.`
            : "."),
      );
    }
    const askRules = [...ask, ...(inFolder.length > 0 ? IN_FOLDER_READ_TOOLS : []), ...(pluginInFolder.length > 0 ? IN_FOLDER_WRITE_TOOLS : [])];
    return {
      settings: { permissions: { deny: rules, ...(askRules.length > 0 && { ask: askRules }) } },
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
export function protectedToolCallHit(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
  opts: { allowPluginWrites?: boolean } = {},
): ProtectedHit | null {
  if (CONTROL_PATHS_UNPROTECTED) return null;
  // Reads are allowed on readable entries (custom skills). An unknown tool is
  // a read only when its name says nothing of writing.
  const access = READ_TOOLS.has(toolName) || (!/^(Write|Edit|MultiEdit|NotebookEdit)$/.test(toolName) && !WRITE_LIKE_TOOL.test(toolName)) ? "read" : "write";
  const args = pathArguments(input);
  for (const p of args.paths) {
    const hit = checkProtectedPath(p, { cwd, access, allowPluginWrites: opts.allowPluginWrites === true });
    if (hit) return hit;
  }
  // The walk stopped at its bounds, so part of the input was never searched
  // for paths: refuse rather than admit what it might hold. Built-ins have
  // fixed, small schemas; this is for plugin and MCP tools.
  if (args.truncated) return { path: "", entry: "", class: "invalid", relation: "unscannable" };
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
export function withProtectedPathGate<F extends CanUseTool>(
  canUseTool: F,
  opts: {
    cwd: string;
    onRefuse?: () => void;
    /** Whether the chat's Code execution is Allow now: then app plugin entries may be written. Read per call. */
    pluginWritesAllowed?: () => boolean;
  },
): F {
  return (async (toolName: string, input: Record<string, unknown>, o: never) => {
    let hit: ProtectedHit | null = null;
    try {
      hit = protectedToolCallHit(toolName, input ?? {}, opts.cwd, { allowPluginWrites: opts.pluginWritesAllowed?.() === true });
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
