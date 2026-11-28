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
 * Contributions merge in list order: plain objects merge recursively (so two
 * contributors' `env` or `permissions` combine), arrays concatenate without
 * duplicates at any depth (so `permissions.ask` rules from two contributors
 * all apply), anything else is replaced by the later contributor,
 * **except** that an `authoritative` contribution (the H-02 lockdown) is
 * applied after all others, wherever it sits in the list: none of its keys,
 * nor any key inside its `env`, can be changed by another contributor, so
 * nothing can turn hooks back on, set a helper or replace an env pin.
 *
 * A contribution that is NOT authoritative may only make the CLI stricter: it
 * may set {@link NON_AUTHORITATIVE_SETTINGS} (`permissions.ask`,
 * `permissions.deny`, each an array of strings) and nothing else. Anything
 * that could widen what the CLI approves without `canUseTool` —
 * `permissions.allow`, `permissions.defaultMode`,
 * `permissions.additionalDirectories`, `env`, hooks, helpers… — refuses the
 * spawn. Every
 * contribution, and the merged result, must be plain JSON (strings, finite
 * numbers, booleans, arrays and plain objects of those): a `null` or
 * `undefined` anywhere makes the CLI drop the whole flag layer, which fails
 * open, so such a value refuses the spawn instead. A `refusal` from any
 * contributor stops the spawn. The merged object reaches the CLI only as the
 * path of a 0600 file (`claude-settings-file.ts`), never inline.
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
  /** Applied after every other contribution, so its settings win every conflict. Set by the H-02 lockdown. */
  authoritative?: boolean;
  /** Who contributed this, for error messages. Filled in by {@link ClaudeSpawner}. */
  source?: string;
}

export interface SpawnSettingsContributor {
  name: string;
  /**
   * May be async: a contributor that reads the disk or runs git must not block
   * the event loop (every chat in the daemon shares it). A throw or rejection
   * refuses the spawn.
   */
  contribute(ctx: SpawnContext): SpawnContribution | undefined | Promise<SpawnContribution | undefined>;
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
      authoritative: true,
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

/**
 * The path of the first value in `v` that isn't plain JSON (see the module
 * comment), or undefined when it all is.
 */
export function firstNonJsonValue(v: unknown, path: string): string | undefined {
  if (typeof v === "string" || typeof v === "boolean") return undefined;
  if (typeof v === "number") return Number.isFinite(v) ? undefined : path;
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      const bad = i in v ? firstNonJsonValue(v[i], `${path}[${i}]`) : `${path}[${i}]`;
      if (bad) return bad;
    }
    return undefined;
  }
  if (isPlainObject(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v))) {
    for (const [k, x] of Object.entries(v)) {
      const bad = firstNonJsonValue(x, `${path}.${k}`);
      if (bad) return bad;
    }
    return undefined;
  }
  return path; // null, undefined, a function, a symbol, a bigint, a class instance…
}

/** Set an own property, whatever the key (`__proto__`, `constructor`): never a prototype write. */
function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function mergeInto(settings: Record<string, unknown>, add: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(add)) {
    const prev = Object.hasOwn(settings, k) ? settings[k] : undefined;
    if (isPlainObject(prev) && isPlainObject(v)) {
      const next: Record<string, unknown> = {};
      for (const [pk, pv] of Object.entries(prev)) setOwn(next, pk, pv);
      mergeInto(next, v);
      setOwn(settings, k, next);
    } else if (Array.isArray(prev) && Array.isArray(v)) setOwn(settings, k, [...new Set([...prev, ...v])]);
    else setOwn(settings, k, v);
  }
}

/**
 * What a non-authoritative contribution may set: rules that only send calls to
 * `canUseTool` (`ask`) or refuse them (`deny`). Path → required shape.
 */
export const NON_AUTHORITATIVE_SETTINGS: Readonly<Record<string, Readonly<Record<string, "string[]">>>> = {
  permissions: { ask: "string[]", deny: "string[]" },
};

/** The first path in a non-authoritative contribution outside {@link NON_AUTHORITATIVE_SETTINGS}, or undefined. */
export function firstDisallowedSetting(settings: Record<string, unknown>): string | undefined {
  // Own-property lookups only: `constructor`, `toString` or `__proto__` must
  // not resolve to something on Object.prototype and pass as allowed.
  for (const [k, v] of Object.entries(settings)) {
    const allowed = Object.hasOwn(NON_AUTHORITATIVE_SETTINGS, k) ? NON_AUTHORITATIVE_SETTINGS[k] : undefined;
    if (!allowed || !isPlainObject(v)) return `settings.${k}`;
    for (const [inner, x] of Object.entries(v)) {
      if (!Object.hasOwn(allowed, inner)) return `settings.${k}.${inner}`;
      if (!Array.isArray(x) || !x.every((r) => typeof r === "string")) return `settings.${k}.${inner}`;
    }
  }
  return undefined;
}

/** Merge contributions; see the module comment for the rules. */
export function mergeContributions(list: (SpawnContribution | undefined)[]): Required<Pick<SpawnContribution, "notes">> & SpawnContribution {
  const settings: Record<string, unknown> = {};
  let strict = false;
  let refusal: string | undefined;
  const notes: NonNullable<SpawnContribution["notes"]> = [];
  const present = list.filter((c): c is SpawnContribution => !!c);
  // Authoritative contributions (the lockdown) last, so they win every conflict.
  const ordered = [...present.filter((c) => !c.authoritative), ...present.filter((c) => c.authoritative)];
  for (const c of ordered) {
    if (c.refusal && !refusal) refusal = c.refusal;
    if (c.strictMcpConfig) strict = true;
    notes.push(...(c.notes ?? []));
    if (c.settings === undefined) continue;
    const bad = firstNonJsonValue(c.settings, "settings");
    if (bad) {
      refusal ??= `Refusing to start Claude Code: ${c.source ?? "a settings contributor"} produced an invalid value at ${bad} (null, undefined or not JSON), which would make Claude Code ignore every flag setting.`;
      continue;
    }
    const widening = c.authoritative ? undefined : firstDisallowedSetting(c.settings);
    if (widening) {
      refusal ??= `Refusing to start Claude Code: ${c.source ?? "a settings contributor"} tried to set ${widening}; only permissions.ask and permissions.deny (string arrays) may be contributed there, because anything else could widen what Claude Code approves without asking.`;
      continue;
    }
    mergeInto(settings, c.settings);
  }
  const badMerged = firstNonJsonValue(settings, "settings");
  if (badMerged) refusal ??= `Refusing to start Claude Code: the merged flag settings have an invalid value at ${badMerged}.`;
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

  /**
   * The merged contribution for the folder as it is now. Rejects with a
   * refusal, or when any contributor throws. Writes nothing. Contributors run
   * concurrently; each call has its own results, so concurrent checks (or a
   * check racing a prepare) share no mutable state.
   */
  async check(): Promise<SpawnContribution> {
    const outs = await Promise.all(
      this.contributors.map(async (c) => {
        const out = await c.contribute(this.ctx);
        return out && { ...out, source: `the "${c.name}" contributor` };
      }),
    );
    const merged = mergeContributions(outs);
    if (merged.refusal) throw new Error(merged.refusal);
    return merged;
  }

  /** The query to start the next CLI process with. Await immediately before every `query()`. */
  async prepare<Q extends { prompt: unknown; options: O }, O extends BaseOptions>(base: Q): Promise<Q> {
    const merged = await this.check();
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
