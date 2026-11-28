/**
 * Per-spawn Claude Code options: everything that must be derived from the
 * folder's **current** contents, recomputed before every CLI process a session
 * starts.
 *
 * ## Why per spawn, not per session
 *
 * One `sendMessage` run can start several CLI processes: the first query, then
 * nudges (`requireExplicitCompletion`), stream recoveries and model-switch
 * continuations, each a new process that reads `.mcp.json` and the repo's
 * `.claude/settings*.json` again. The H-02 lockdown (`repo-config-trust.ts`)
 * names the `.mcp.json` servers to disable and pins the repo's `env` keys, so a
 * lockdown computed once at session start went stale: an agent allowed to Write
 * but not run Bash could plant a `.mcp.json` server and a `settings.local.json`
 * `env.NODE_OPTIONS=--require ./x.cjs` in turn 1, end the turn to force a nudge,
 * and both ran in the continuation under Code execution: Deny (security
 * re-review of #626). So the decision itself (Code execution, the Repository
 * Hooks setting, folder trust: all read live) and the lockdown are recomputed
 * here, and a fresh settings file is written, immediately before each spawn.
 *
 * ## Structure
 *
 * {@link ClaudeSpawner.prepare} is the only way `claude.ts` turns its base query
 * options into the options a CLI is started with, so a new continuation path
 * can't skip it. The options it returns never carry a stale `settings` or
 * `strictMcpConfig`: both are stripped from the base and rebuilt.
 *
 * ## Extension point: settings contributors
 *
 * Anything that adds to the flag-tier settings from a scan of the folder must
 * be a {@link SpawnSettingsContributor}, so it is recomputed per spawn too.
 * Contributions merge in list order: plain-object values merge one level deep
 * (so two contributors' `env` or `permissions` combine), arrays concatenate
 * without duplicates, anything else is replaced by the later contributor. A
 * `refusal` from any contributor stops the spawn. The merged object reaches the
 * CLI only as the path of a 0600 file (`claude-settings-file.ts`), never inline.
 */
import type { PermissionLevel } from "shared/types/index.js";
import { writeClaudeSettingsFile, type ClaudeSettingsFile } from "./claude-settings-file.js";
import { decideRepoConfig, definesAnything, repoLockdownOptions, scanRepoExecutableConfig, type ClaudeProjectHooksMode } from "./repo-config-trust.js";

/** Live state a contributor may read. Every getter is called at spawn time. */
export interface SpawnContext {
  providerKind: string;
  cwd: string;
  /** The env this CLI will get (`options.env`). */
  env: () => Record<string, string | undefined>;
  /** The chat's effective Code execution level now (null/undefined ⇒ deny). */
  codeExecution: () => PermissionLevel | null | undefined;
  /** The Repository Hooks setting now. */
  mode: () => ClaudeProjectHooksMode | undefined;
}

export interface SpawnContribution {
  settings?: Record<string, unknown>;
  /** `--strict-mcp-config` for this spawn. */
  strictMcpConfig?: boolean;
  /** Don't start this process; the message is the error the user sees. */
  refusal?: string;
  /** Log lines (level, text) about what this contribution withheld. */
  notes?: { level: "info" | "warn"; text: string }[];
}

export interface SpawnSettingsContributor {
  name: string;
  contribute(ctx: SpawnContext): SpawnContribution | undefined;
}

/** H-02: the repo-config decision and lockdown, from the folder as it is now. */
export const repoConfigContributor: SpawnSettingsContributor = {
  name: "repo-config",
  contribute(ctx) {
    if (ctx.providerKind !== "claude-code") return undefined;
    const decision = decideRepoConfig({ cwd: ctx.cwd, codeExecution: ctx.codeExecution() ?? "deny", mode: ctx.mode() });
    if (decision.run) return undefined;
    const lockdown = repoLockdownOptions(ctx.cwd, ctx.env());
    const notes: SpawnContribution["notes"] = [];
    const scan = scanRepoExecutableConfig(ctx.cwd);
    if (definesAnything(scan)) {
      notes.push({
        level: "info",
        text:
          `Repository Claude config not run (${decision.reason}) in ${ctx.cwd}: hooks=[${scan.hookEvents.join(",")}] ` +
          `statusLine=${scan.statusLine} helpers=[${scan.helpers.join(",")}] mcpJson=[${scan.mcpJsonServers.join(",")}] env=[${scan.envKeys.join(",")}]`,
      });
    }
    if (lockdown.strictMcpConfig) {
      notes.push({
        level: "warn",
        text:
          `Unreadable .mcp.json (${lockdown.mcpJsonUnreadable.join(", ")}) for a locked-down session in ${ctx.cwd}: ` +
          `running with --strict-mcp-config, so no MCP servers from config files start in it`,
      });
    }
    return {
      settings: lockdown.settings as unknown as Record<string, unknown>,
      ...(lockdown.strictMcpConfig && { strictMcpConfig: true }),
      ...(lockdown.refusal && { refusal: lockdown.refusal }),
      notes,
    };
  },
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** Merge contributions in order; see the module comment for the rules. */
export function mergeContributions(list: (SpawnContribution | undefined)[]): Required<Pick<SpawnContribution, "notes">> & SpawnContribution {
  const settings: Record<string, unknown> = {};
  let strict = false;
  let refusal: string | undefined;
  const notes: NonNullable<SpawnContribution["notes"]> = [];
  for (const c of list) {
    if (!c) continue;
    if (c.refusal && !refusal) refusal = c.refusal;
    if (c.strictMcpConfig) strict = true;
    notes.push(...(c.notes ?? []));
    for (const [k, v] of Object.entries(c.settings ?? {})) {
      const prev = settings[k];
      if (isPlainObject(prev) && isPlainObject(v)) settings[k] = { ...prev, ...v };
      else if (Array.isArray(prev) && Array.isArray(v)) settings[k] = [...new Set([...prev, ...v])];
      else settings[k] = v;
    }
  }
  return {
    ...(Object.keys(settings).length > 0 && { settings }),
    ...(strict && { strictMcpConfig: true }),
    ...(refusal && { refusal }),
    notes,
  };
}

type BaseOptions = { settings?: unknown; strictMcpConfig?: boolean } & Record<string, unknown>;

/**
 * Turns a session's base query into the query for one CLI spawn. Holds the
 * current settings file; each {@link prepare} writes a new one and deletes the
 * previous (whose process read it when it started). {@link dispose} at the end
 * of the session.
 */
export class ClaudeSpawner {
  private file: ClaudeSettingsFile | undefined;

  constructor(
    private readonly ctx: SpawnContext,
    private readonly contributors: readonly SpawnSettingsContributor[],
    private readonly log: (level: "info" | "warn", text: string) => void = () => {},
  ) {}

  /** The merged contribution for the folder as it is now. Throws a refusal. Writes nothing. */
  check(): SpawnContribution {
    const merged = mergeContributions(this.contributors.map((c) => c.contribute(this.ctx)));
    if (merged.refusal) throw new Error(merged.refusal);
    return merged;
  }

  /** The query to start the next CLI process with. Call immediately before every `query()`. */
  prepare<Q extends { prompt: unknown; options: O }, O extends BaseOptions>(base: Q): Q {
    const merged = this.check();
    for (const n of merged.notes ?? []) this.log(n.level, n.text);
    // Never inherit a previous spawn's (or anyone's) settings or strict flag.
    const { settings: _settings, strictMcpConfig: _strict, ...rest } = base.options;
    void _settings;
    void _strict;
    const previous = this.file;
    this.file = merged.settings ? writeClaudeSettingsFile(merged.settings) : undefined;
    previous?.dispose();
    return {
      ...base,
      options: {
        ...rest,
        ...(this.file && { settings: this.file.path }),
        ...(merged.strictMcpConfig && { strictMcpConfig: true }),
      } as O,
    };
  }

  dispose(): void {
    this.file?.dispose();
    this.file = undefined;
  }
}
