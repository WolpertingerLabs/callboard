/**
 * SDK Info Service — Caches account info and supported models from the Agent SDK.
 *
 * Spawns a lightweight query at startup to extract initialization data
 * (account info, supported models) without actually running a conversation.
 * Results are cached for the lifetime of the process.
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

interface SdkInfoCache {
  account: CachedAccountInfo | null;
  models: CachedModelInfo[];
  fetchedAt: number;
}

let cache: SdkInfoCache | null = null;
let fetchPromise: Promise<SdkInfoCache> | null = null;

/**
 * Fetch account info and supported models from the Agent SDK.
 * Uses a minimal query that is closed immediately after extracting init data.
 */
async function fetchSdkInfo(): Promise<SdkInfoCache> {
  log.info("Fetching SDK info (account + models)...");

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

    const conversation = getAgentProvider().query({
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

    // Read init data from the query object
    const [account, models] = await Promise.all([conversation.accountInfo(), conversation.supportedModels()]);

    // Close the query — we don't need to actually run a conversation
    conversation.close();

    const result: SdkInfoCache = {
      account: account || null,
      models: (models || []).map((m: any) => ({
        value: m.value,
        displayName: m.displayName,
        description: m.description,
      })),
      fetchedAt: Date.now(),
    };

    log.info(`SDK info fetched: ${result.models.length} models, account=${result.account?.email || "unknown"}`);
    return result;
  } catch (err: any) {
    log.error(`Failed to fetch SDK info: ${err.message}`);
    return { account: null, models: [], fetchedAt: Date.now() };
  }
}

/**
 * Initialize the SDK info cache. Call once at startup.
 * Non-blocking — runs in the background.
 */
export function initSdkInfoCache(): void {
  if (fetchPromise) return;
  fetchPromise = fetchSdkInfo().then((result) => {
    cache = result;
    return result;
  });
}

/**
 * Get cached SDK info, waiting for the initial fetch if needed.
 */
export async function getSdkInfoAsync(): Promise<SdkInfoCache> {
  if (cache) return cache;
  if (fetchPromise) return fetchPromise;
  // If init was never called, do it now
  initSdkInfoCache();
  return fetchPromise!;
}

/**
 * Invalidate the cached SDK info and re-fetch with the current env overrides.
 * Called when the user changes API / auth / model override settings so the
 * About page reflects the new account + supported models.
 */
export function refreshSdkInfoCache(): Promise<SdkInfoCache> {
  cache = null;
  fetchPromise = fetchSdkInfo().then((result) => {
    cache = result;
    return result;
  });
  return fetchPromise;
}
