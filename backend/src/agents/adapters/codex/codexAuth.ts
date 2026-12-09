/**
 * Codex auth-readiness check, surfaced to the frontend via
 * `GET /api/system-info`'s `codexConfigured` flag. The New Chat panel / ApiSettings use it to enable
 * or gray-out the Codex provider toggle without ever exposing credentials.
 *
 * "Configured" mirrors the three auth paths the Codex CLI accepts:
 *   - api-key mode  → a non-empty `codexApiKey` is set in agent settings.
 *   - subscription  → `$CODEX_HOME/auth.json` exists and parses as JSON
 *                     (written by `codex login`). We don't validate token
 *                     freshness here; the CLI refreshes on use.
 *   - config.toml   → `$CODEX_HOME/config.toml` declares a `model_provider`
 *                     or `[model_providers.*]` block (custom provider with
 *                     `env_key` / `experimental_bearer_token`). This is the
 *                     manual-setup path that bypasses `codex login`.
 *
 * Trust-only config.toml files (just `[projects.*]` blocks) don't count —
 * they're not an auth signal, and the CLI would still fail without `auth.json`.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { EffectiveSettings } from "../../../services/effective-settings.js";
import { effectiveProvenance } from "../../../services/settings-provenance.js";

/**
 * "Route the ChatGPT subscription through OpenRouter". Defined in
 * `agent-settings.ts` (whose `getApiEnvOverrides` needs it, and which this
 * module imports) and re-exported here beside {@link isCodexRoutedThroughOpenRouter}.
 */
export { isCodexSubscriptionRoutedThroughOpenRouter } from "../../../services/agent-settings.js";
import { resolveCodexHome } from "./sessionParser.js";

/** Which credential source backs the configured-state, or `null` when none. */
export type CodexAuthSource = "api-key" | "auth.json" | "config.toml" | null;

/** Heuristic: does this config.toml declare a provider (and therefore auth)? */
function tomlDeclaresProvider(content: string): boolean {
  // `model_provider = "..."` (top-level active-provider selector) OR
  // `[model_providers.<id>]` (custom provider definition). Either is enough
  // signal that the user has set up Codex auth manually via TOML.
  return /^\s*model_provider\s*=/m.test(content) || /^\s*\[model_providers\./m.test(content);
}

/**
 * Resolve which credential source (if any) backs Codex. Auth.json wins over
 * config.toml when both exist — it's the canonical `codex login` output and
 * matches the built-in `openai` provider's auth path.
 */
export function getCodexAuthSource(settings: EffectiveSettings): CodexAuthSource {
  if (settings.codexAuthMode === "api-key") {
    return settings.codexApiKey?.trim() ? "api-key" : null;
  }

  const home = resolveCodexHome();

  try {
    const authPath = join(home, "auth.json");
    if (existsSync(authPath)) {
      JSON.parse(readFileSync(authPath, "utf-8"));
      return "auth.json";
    }
  } catch {
    // auth.json present but malformed — fall through to config.toml.
  }

  try {
    const tomlPath = join(home, "config.toml");
    if (existsSync(tomlPath) && tomlDeclaresProvider(readFileSync(tomlPath, "utf-8"))) {
      return "config.toml";
    }
  } catch {
    // ignore — treat as unconfigured
  }

  return null;
}

/**
 * Detect whether the ambient environment already routes the native Codex
 * harness through OpenRouter — either OPENAI_BASE_URL points at openrouter.ai,
 * or `$CODEX_HOME/config.toml` declares an openrouter base_url. Surfaced via
 * /api/system-info so Settings → API can say so beside the OpenRouter key
 * fields. It does not seed the Credentials control, and here that matters twice
 * over: {@link isCodexRoutedThroughOpenRouter} needs an endpoint override on top
 * of a detected env before callboard routes anything, so a control defaulted on
 * from this alone would relabel the page while every chat stayed on the user's
 * own wiring.
 */
export function detectCodexOpenRouterEnv(): boolean {
  if (/openrouter\.ai/i.test(process.env.OPENAI_BASE_URL ?? "")) return true;
  try {
    const tomlPath = join(resolveCodexHome(), "config.toml");
    if (existsSync(tomlPath) && /openrouter\.ai/i.test(readFileSync(tomlPath, "utf-8"))) {
      return true;
    }
  } catch {
    // ignore — treat as not detected
  }
  return false;
}

/**
 * Whether callboard should route the native Codex harness through OpenRouter —
 * i.e. whether the options adapter injects its `[model_providers.openrouter]`
 * block (base_url + `env_key = OPENROUTER_API_KEY`).
 *
 * Toggle plus credentials, with the same environment fallback as the Claude Code
 * side (`isClaudeCodeRoutedThroughOpenRouter`) but deliberately narrower on the
 * env half. When the ambient env / config.toml already routes Codex through
 * OpenRouter, callboard takes the provider block over only if the user actually
 * asked for a different endpoint: with no override there is nothing for us to
 * add, and injecting the block anyway would replace a working hand-written
 * provider with our own base_url/env_key assumptions. With an override there is
 * no other way to honor it — a base URL typed into Settings that loses to
 * $OPENAI_BASE_URL is a setting that does nothing.
 */
export function isCodexRoutedThroughOpenRouter(s: EffectiveSettings): boolean {
  if (!s.codexUseOpenRouter) return false;
  if (s.codexOpenRouterApiKey?.trim()) return true;
  // A named profile never borrows an ambient OpenRouter setup: blank is blank.
  if (effectiveProvenance(s)?.namedProviders.includes("codex")) return false;
  return Boolean(s.codexOpenRouterBaseUrl?.trim()) && detectCodexOpenRouterEnv();
}
