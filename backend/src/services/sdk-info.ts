/**
 * SDK Info Service — Caches account info and supported models from the Agent SDK.
 *
 * Spawns a lightweight query at startup to extract initialization data
 * (account info, supported models) without actually running a conversation.
 * Results are cached until something asks for a refresh: a settings or profile
 * save ({@link refreshSdkInfoCache}), or an explicit user action — the model
 * picker's "Refresh list" and the engine card's Recheck
 * ({@link forceRefreshSdkInfo}).
 *
 * ## Two kinds of refresh, and what a failure keeps
 *
 * - {@link refreshSdkInfoCache} means "the configuration changed". It bumps
 *   {@link generation} and drops the cache, so a fetch that fails afterwards
 *   reports an empty list rather than presenting the *previous*
 *   configuration's models as the current one's. A run that started before
 *   the bump cannot write over the newer answer.
 * - {@link forceRefreshSdkInfo} means "look again, same configuration". It
 *   joins a run already in flight, and a failure keeps the models it already
 *   had (with `ok: false`, so the picker can say the refresh failed).
 *
 * Account info is never carried forward: the engine card reads it to decide
 * whether Claude is configured, and a failed probe must not keep saying yes.
 */
import { getAgentProvider } from "../agents/factory.js";
import { tmpdir } from "os";
import { createLogger } from "../utils/logger.js";
import { getApiEnvOverrides } from "./agent-settings.js";
import { resolveEffectiveSettings } from "./effective-settings.js";
import { getClaudeCodeExecutablePath } from "./claude-binary.js";
import { claudeExecutableOptions } from "./claude-executable-options.js";

const log = createLogger("sdk-info");

/**
 * Mirrors the SDK's `AccountInfo`. Every field is optional and *which* ones are
 * present depends on how the user authenticated, so no single one of them
 * answers "is this configured" — see `services/engine-status.ts`.
 */
export interface CachedAccountInfo {
  email?: string;
  organization?: string;
  subscriptionType?: string;
  tokenSource?: string;
  /** `user | project | org | temporary | oauth` — the last of which is a subscription login, not a key. */
  apiKeySource?: string;
  /**
   * Active API backend. Anthropic OAuth login only applies when `"firstParty"`;
   * for a third-party provider the other fields are absent and auth is external
   * (AWS credentials, gcloud ADC, an enterprise gateway).
   */
  apiProvider?: "firstParty" | "bedrock" | "vertex" | "foundry" | "anthropicAws" | "mantle" | "gateway";
}

export interface CachedModelInfo {
  value: string;
  displayName: string;
  description: string;
}

export interface SdkInfoCache {
  account: CachedAccountInfo | null;
  models: CachedModelInfo[];
  fetchedAt: number;
  /** False when the last fetch failed (and `models` is whatever was carried forward). Absent ⇒ ok. */
  ok?: boolean;
  /** When `models` was last fetched successfully. Absent ⇒ never, in this configuration. */
  modelsFetchedAt?: number;
}

/**
 * Ceiling on the SDK init query. Without one, a CLI that starts and then hangs
 * would pin `fetchPromise` — and every model picker waiting on it — forever.
 */
export const SDK_INFO_TIMEOUT_MS = 30_000;

let cache: SdkInfoCache | null = null;
let fetchPromise: Promise<SdkInfoCache> | null = null;

/** Bumped by {@link refreshSdkInfoCache}; see the module comment. */
let generation = 0;

/**
 * Bumped by every fetch start. A result writes the cache only if nothing newer
 * has written it ({@link lastWrittenSeq}), and then only if it is the newest
 * fetch *or* a success: an older fetch that succeeds while its replacement is
 * still running is the best answer there is, and the replacement — if it then
 * fails — carries it forward flagged, rather than discarding it.
 */
let fetchSeq = 0;
let lastWrittenSeq = 0;

/** Closes the query of the newest in-flight fetch; a restart or reset calls it on the fetch it supersedes. */
let closeInFlight: (() => void) | null = null;

/**
 * Fetch account info and supported models from the Agent SDK.
 * Uses a minimal query that is closed immediately after extracting init data.
 */
async function fetchSdkInfo(gen: number, onQuery: (close: () => void) => void): Promise<SdkInfoCache> {
  log.info("Fetching SDK info (account + models)...");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let conversation: { close(): void } | undefined;
  const closeQuietly = () => {
    try {
      conversation?.close();
    } catch {
      // already closed
    }
  };

  try {
    // Use streaming input mode so the query waits for input instead of auto-completing
    const inputStream = (async function* () {
      // Yield nothing — we just need the query to initialize
      // and then we'll close it after reading init data
      yield {
        type: "user" as const,
        message: { role: "user" as const, content: "hi" },
        parent_tool_use_id: null,
        session_id: "",
      };
    })();

    const claudeExecutable = await getClaudeCodeExecutablePath();

    const query = getAgentProvider().query({
      prompt: inputStream,
      options: {
        cwd: tmpdir(),
        ...claudeExecutableOptions(claudeExecutable),
        tools: [],
        maxTurns: 1,
        persistSession: false,
        // Load-bearing (H-02, see repo-config-trust.ts): this process is not behind the
        // chat lockdown, so it must not read any folder config. With no "project"/"local"
        // setting source the CLI loads no project settings and no `.mcp.json` at all
        // (checked against the real CLI). Omit `settingSources` and it would: from cwd
        // AND every parent directory, and a throwaway cwd under the world-writable
        // tmpdir means anyone on the machine could plant a `.mcp.json` server there.
        // ["user"] only: the user's own settings, never the folder's.
        settingSources: ["user"],
        permissionMode: "bypassPermissions",
        allowDangerouslySkipPermissions: true,
        env: {
          ...process.env,
          // Apply user-configured API / auth / model overrides so the
          // account + supported models reported here match what the
          // actual sessions will use.
          // No prompt is sent (account + model list only), so request parameters don't apply.
          ...getApiEnvOverrides(resolveEffectiveSettings({ kind: "background", ifUnreadable: "defaults" }), { sendsNoContent: true }),
          CLAUDECODE: undefined,
        },
      },
    });

    conversation = query;
    onQuery(closeQuietly);

    // Read init data from the query object, bounded: see SDK_INFO_TIMEOUT_MS.
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${SDK_INFO_TIMEOUT_MS / 1000}s`)), SDK_INFO_TIMEOUT_MS);
      timer.unref?.();
    });
    const [account, models] = await Promise.race([Promise.all([query.accountInfo(), query.supportedModels()]), timeout]);

    const now = Date.now();
    const result: SdkInfoCache = {
      account: account || null,
      models: (models || []).map((m: any) => ({
        value: m.value,
        displayName: m.displayName,
        description: m.description,
      })),
      fetchedAt: now,
      ok: true,
      modelsFetchedAt: now,
    };

    log.info(`SDK info fetched: ${result.models.length} models, account=${result.account?.email || "unknown"}`);
    return result;
  } catch (err: unknown) {
    // Read the cache *now*, not when this fetch started: an older fetch may
    // have succeeded meanwhile. Nothing after a configuration change (the
    // generation moved on, and the cache was dropped with it), so this only
    // ever carries forward the same configuration's list.
    const previous = gen === generation ? cache : null;
    const carried = previous?.models.length ? previous : null;
    log.error(
      `Failed to fetch SDK info: ${err instanceof Error ? err.message : String(err)}${carried ? ` (keeping ${carried.models.length} cached models)` : ""}`,
    );
    return {
      account: null,
      models: carried ? carried.models : [],
      fetchedAt: Date.now(),
      ok: false,
      ...(carried?.modelsFetchedAt !== undefined && { modelsFetchedAt: carried.modelsFetchedAt }),
    };
  } finally {
    if (timer) clearTimeout(timer);
    // Close the query — we never run a conversation — on every path,
    // including a timeout, so a hung CLI does not outlive the fetch.
    closeQuietly();
  }
}

/** Start a fetch in the current generation and publish it as the in-flight one. */
function startFetch(): Promise<SdkInfoCache> {
  // A fetch this one supersedes is closed, not left running alongside it (a
  // Recheck restart, or a configuration change): two CLIs at once for one
  // answer, and engine installs can stack Rechecks.
  closeInFlight?.();
  closeInFlight = null;
  const gen = generation;
  const seq = ++fetchSeq;
  const run = fetchSdkInfo(gen, (close) => {
    if (seq === fetchSeq) closeInFlight = close;
    else close(); // superseded before its query even existed
  })
    .then((result) => {
      if (gen === generation && seq > lastWrittenSeq && (seq === fetchSeq || result.ok)) {
        cache = result;
        lastWrittenSeq = seq;
      }
      return result;
    })
    .finally(() => {
      if (seq === fetchSeq) closeInFlight = null;
      if (gen === generation && fetchPromise === run) fetchPromise = null;
    });
  fetchPromise = run;
  return run;
}

/**
 * Initialize the SDK info cache. Call once at startup.
 * Non-blocking — runs in the background.
 */
export function initSdkInfoCache(): void {
  if (fetchPromise || cache) return;
  void startFetch();
}

/**
 * Get cached SDK info, waiting for the initial fetch if needed.
 */
export async function getSdkInfoAsync(): Promise<SdkInfoCache> {
  if (cache) return cache;
  if (fetchPromise) return fetchPromise;
  // If init was never called, do it now
  return startFetch();
}

/** The cached answer without waiting or starting anything; `null` while cold. */
export function getSdkInfoSnapshot(): SdkInfoCache | null {
  return cache;
}

/**
 * Re-fetch with the same configuration — the picker's "Refresh list" and the
 * engine card's Recheck. A failure keeps the models already held (with
 * `ok: false`).
 *
 * Joins a fetch already in flight, unless `restart`: Recheck drops the cached
 * executable path first and must not join a fetch spawned on the old one.
 */
export function forceRefreshSdkInfo(opts?: { restart?: boolean }): Promise<SdkInfoCache> {
  if (fetchPromise && !opts?.restart) return fetchPromise;
  return startFetch();
}

/**
 * Invalidate the cached SDK info and re-fetch with the current env overrides.
 * Called when the user changes API / auth / model override settings so the
 * About page reflects the new account + supported models.
 */
export function refreshSdkInfoCache(): Promise<SdkInfoCache> {
  generation++;
  cache = null;
  fetchPromise = null;
  return startFetch();
}

/** Test-only: drop the cache, any in-flight fetch, and orphan running ones. */
export function resetSdkInfoCacheForTesting(): void {
  generation++;
  cache = null;
  fetchPromise = null;
  closeInFlight = null;
}
