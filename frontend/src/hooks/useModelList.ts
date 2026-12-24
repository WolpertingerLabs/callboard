import { useMemo } from "react";
import type { CodexModelInfo, OpenRouterListScope, OpenRouterModelAliasInfo, OpenRouterModelInfo, PiModelInfo, SystemInfoModel } from "../api";
import { isSubsequence } from "../utils/isSubsequence";
import { useClaudeModelCatalog, useCodexModelCatalog, useOpenRouterModelCatalog, usePiModelCatalog, type ModelCatalog } from "./useModelCatalog";

/** One suggestion in a model field. */
export interface ModelRow {
  key: string;
  /** What picking it puts in the field. */
  value: string;
  /** The model a user-defined alias stands for. */
  aliasOf?: string;
  title?: string;
  /** The right-hand column: a name, or a price. */
  detail: string;
  detailTitle?: string;
}

/** What a model field lists: a catalog, and its rows that match what is typed. */
export interface ModelList {
  /** `key: null` while whose list to show isn't known. */
  catalog: ModelCatalog<unknown>;
  /** The listbox's accessible name. */
  name: string;
  /** At most {@link MAX_RESULTS}. */
  rows: ModelRow[];
  /** How many matched before the cap, for a list that says so. */
  total?: number;
  /** What the right-hand column holds. */
  caption?: string;
  /** Move the highlight back into a list that got shorter. */
  clampHighlight: boolean;
}

const MAX_RESULTS = 50;

/** pi's default provider, matching `DEFAULT_PI_PROVIDER_ID` on the backend. */
const DEFAULT_PI_PROVIDER_ID = "openrouter";

// Stable empty lists, so a catalog with no data doesn't re-filter every render.
const NO_NAMED: NamedModel[] = [];
const NO_CODEX: CodexModelInfo[] = [];
const NO_MODELS: OpenRouterModelInfo[] = [];
const NO_ALIASES: OpenRouterModelAliasInfo[] = [];

type NamedModel = Pick<SystemInfoModel & PiModelInfo, "value" | "displayName" | "description">;

// Anthropic model aliases the Claude Code CLI always accepts, pinned above
// the SDK-reported model list. "opusplan" runs Opus for plan mode and Sonnet
// otherwise.
const STATIC_ALIASES: NamedModel[] = [
  { value: "opus", displayName: "Opus", description: "Resolves to the default Opus model" },
  { value: "sonnet", displayName: "Sonnet", description: "Resolves to the default Sonnet model" },
  { value: "haiku", displayName: "Haiku", description: "Resolves to the default Haiku model" },
  { value: "opusplan", displayName: "Opus Plan", description: "Opus in plan mode, Sonnet otherwise" },
];

/** The rows of a catalog of named models, matched on id or name. */
function namedRows(models: NamedModel[], typed: string): { rows: ModelRow[]; total: number } {
  const q = typed.trim();
  const matches = q === "" ? models : models.filter((m) => isSubsequence(q, m.value) || isSubsequence(q, m.displayName));
  return {
    rows: matches.slice(0, MAX_RESULTS).map((m) => ({ key: m.value, value: m.value, title: m.description || m.displayName, detail: m.displayName })),
    total: matches.length,
  };
}

/** Claude Code's own models: the CLI's aliases, then what the SDK reports for the configured auth. */
export function useClaudeModelList(typed: string, enabled = true): ModelList {
  const catalog = useClaudeModelCatalog(enabled);
  const models = catalog.data ?? NO_NAMED;
  const { rows } = useMemo(() => {
    // The SDK also lists some aliases; keep the pinned one, drop the repeat.
    const all = enabled ? [...STATIC_ALIASES, ...models.filter((m) => !STATIC_ALIASES.some((a) => a.value === m.value))] : NO_NAMED;
    return namedRows(all, typed);
  }, [enabled, models, typed]);
  return { catalog, name: "Claude models", rows, clampHighlight: false };
}

/**
 * Codex's own models. No hardcoded list: the backend already serves its
 * last-resort one when the Codex CLI can't be read.
 */
export function useCodexModelList(typed: string, enabled = true): ModelList {
  const catalog = useCodexModelCatalog(enabled);
  const models = catalog.data ?? NO_CODEX;
  const { rows } = useMemo(
    () =>
      namedRows(
        models.map((m) => ({ value: m.id, displayName: m.name, description: m.description ?? m.id })),
        typed,
      ),
    [models, typed],
  );
  return { catalog, name: "Codex models", rows, clampHighlight: false };
}

/**
 * A pi provider's models (empty id: `openrouter`), for `apiProfile`'s key where
 * the provider has a list per key. `null`: not known yet.
 */
export function usePiModelList(typed: string, providerId: string | undefined, apiProfile: string | null): ModelList {
  const catalog = usePiModelCatalog(providerId?.trim() || DEFAULT_PI_PROVIDER_ID, apiProfile);
  const models = catalog.data ?? NO_NAMED;
  const { rows, total } = useMemo(() => namedRows(models, typed), [models, typed]);
  return { catalog, name: "pi models", rows, total, clampHighlight: true };
}

// Convert OpenRouter's per-token USD price into a clean per-1M-token display:
//  - free  -> "0"
//  - whole dollars >= 1 -> no decimals ("$30")
//  - otherwise -> two decimals ("$1.25", "$0.08")
function formatPrice(perToken: string): string {
  const perMillion = parseFloat(perToken) * 1_000_000;
  if (!isFinite(perMillion) || perMillion <= 0) return "0";
  const rounded = Math.round(perMillion * 100) / 100;
  if (rounded >= 1 && Number.isInteger(rounded)) return `$${rounded}`;
  return `$${rounded.toFixed(2)}`;
}

function price(prompt: string | undefined, completion: string | undefined): Pick<ModelRow, "detail" | "detailTitle"> {
  if (prompt === undefined || completion === undefined) return { detail: "—", detailTitle: "Pricing unknown" };
  const [input, output] = [formatPrice(prompt), formatPrice(completion)];
  return { detail: `${input} / ${output}`, detailTitle: `Pricing per 1M tokens — in: ${input}, out: ${output}` };
}

/**
 * The OpenRouter models `scope`'s key can use, user-defined aliases first.
 * `priorityPrefix` floats one family ("anthropic/" for Claude Code) to the top,
 * still listing every model. `null` scope: whose key isn't known yet.
 */
export function useOpenRouterModelList(typed: string, scope: OpenRouterListScope | null, priorityPrefix?: string): ModelList {
  const catalog = useOpenRouterModelCatalog(scope);
  const models = catalog.data?.models ?? NO_MODELS;
  const aliases = catalog.data?.aliases ?? NO_ALIASES;
  const rows = useMemo(() => {
    const q = typed.trim();
    // Aliases match on either the alias name or the target slug.
    const aliasMatches = q === "" ? aliases : aliases.filter((a) => isSubsequence(q, a.alias) || isSubsequence(q, a.modelId));
    let modelMatches = q === "" ? models : models.filter((m) => isSubsequence(q, m.id));
    if (priorityPrefix) {
      // A stable partition: the order is otherwise kept.
      const prefixed = modelMatches.filter((m) => m.id.startsWith(priorityPrefix));
      const rest = modelMatches.filter((m) => !m.id.startsWith(priorityPrefix));
      modelMatches = [...prefixed, ...rest];
    }
    return [
      ...aliasMatches.map((a) => ({
        key: `alias:${a.alias}`,
        value: a.alias,
        aliasOf: a.modelId,
        title: a.name ?? a.modelId,
        ...price(a.promptPrice, a.completionPrice),
      })),
      ...modelMatches.slice(0, MAX_RESULTS).map((m) => ({ key: m.id, value: m.id, title: m.name, ...price(m.promptPrice, m.completionPrice) })),
    ].slice(0, MAX_RESULTS);
  }, [models, aliases, typed, priorityPrefix]);
  return { catalog, name: scope ? "OpenRouter models" : "Models", rows, caption: "in / out per 1M tokens", clampHighlight: true };
}
