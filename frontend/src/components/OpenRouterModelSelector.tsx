import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { OpenRouterListScope, OpenRouterModelInfo, OpenRouterModelAliasInfo } from "../api";
import { useOpenRouterModelCatalog } from "../hooks/useModelCatalog";
import { useFitDropdown } from "../hooks/useFitDropdown";
import { ModelListAnnouncer, ModelListFooter, listInfoId, listLabel, optionId, useListHighlight, useModelListFooter } from "./ModelListFooter";

interface Props {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  /**
   * Float models whose slug starts with this prefix to the top of the list
   * (e.g. "anthropic/" for the Claude Code picker, "openai/" for Codex), while
   * still listing every model. Stable — relative order is otherwise preserved.
   */
  priorityPrefix?: string;
  /** Whose key's models to list. `null` while that isn't known yet: no list, just the field. */
  scope: OpenRouterListScope | null;
}

const MAX_RESULTS = 50;

const NO_MODELS: OpenRouterModelInfo[] = [];
const NO_ALIASES: OpenRouterModelAliasInfo[] = [];

// One dropdown row — either a user-defined alias (pinned first) or a model.
type Entry = { kind: "alias"; alias: OpenRouterModelAliasInfo } | { kind: "model"; model: OpenRouterModelInfo };

// Case-insensitive subsequence test: every char of `query` appears in `target`
// in order (not necessarily contiguous). "claop" matches "anthropic/claude-opus".
function isSubsequence(query: string, target: string): boolean {
  const q = query.toLowerCase();
  const t = target.toLowerCase();
  let i = 0;
  for (let j = 0; j < t.length && i < q.length; j++) {
    if (t[j] === q[i]) i++;
  }
  return i === q.length;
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

const inputStyle: React.CSSProperties = {
  width: "100%",
  padding: "10px 12px",
  borderRadius: 8,
  border: "1px solid var(--border)",
  background: "var(--surface)",
  color: "var(--text)",
  fontSize: 13,
  fontFamily: "monospace",
  boxSizing: "border-box",
};

const rowLabelStyle: React.CSSProperties = {
  fontFamily: "monospace",
  fontSize: 12,
  color: "var(--text)",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

export default function OpenRouterModelSelector({ id, value, onChange, placeholder, priorityPrefix, scope }: Props) {
  // Offline / not configured — empty, and the field still works as free text entry.
  const catalog = useOpenRouterModelCatalog(scope);
  const models = catalog.data?.models ?? NO_MODELS;
  const aliases = catalog.data?.aliases ?? NO_ALIASES;
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const footer = useModelListFooter(catalog, open);
  const listId = useId();

  // Close the dropdown when clicking outside the component.
  useEffect(() => {
    function onMouseDown(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", onMouseDown);
    return () => document.removeEventListener("mousedown", onMouseDown);
  }, []);

  // Aliases match on either the alias name or the target slug, and are
  // pinned above the model list so custom names surface first.
  const matches = useMemo(() => {
    const q = value.trim();
    const aliasMatches = q === "" ? aliases : aliases.filter((a) => isSubsequence(q, a.alias) || isSubsequence(q, a.modelId));
    let modelMatches = q === "" ? models : models.filter((m) => isSubsequence(q, m.id));
    // Float the harness's native family to the top (stable partition) when a
    // priority prefix is given, so e.g. anthropic/* surfaces first for Claude Code.
    if (priorityPrefix) {
      const prefixed = modelMatches.filter((m) => m.id.startsWith(priorityPrefix));
      const rest = modelMatches.filter((m) => !m.id.startsWith(priorityPrefix));
      modelMatches = [...prefixed, ...rest];
    }
    const entries: Entry[] = [
      ...aliasMatches.map((alias) => ({ kind: "alias" as const, alias })),
      ...modelMatches.map((model) => ({ kind: "model" as const, model })),
    ];
    return entries.slice(0, MAX_RESULTS);
  }, [models, aliases, value, priorityPrefix]);

  const [highlight, setHighlight] = useListHighlight(catalog.key, matches.length);

  // Keep the dropdown (and its footer) inside whatever box clips it.
  const popupRef = useFitDropdown<HTMLDivElement>(open, `${catalog.key}:${matches.length}:${listLabel(catalog) ?? catalog.loadFailed ?? ""}`);

  const select = (entry: Entry) => {
    onChange(entry.kind === "alias" ? entry.alias.alias : entry.model.id);
    setOpen(false);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      setOpen(true);
      return;
    }
    if (footer.onKeyDown(e, { open, highlight, count: matches.length, setHighlight, empty: value.trim() === "" })) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setHighlight((h) => Math.min(h + 1, matches.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setHighlight((h) => Math.max(h - 1, 0));
    } else if (e.key === "Enter") {
      if (open && matches[highlight]) {
        e.preventDefault();
        select(matches[highlight]);
      }
    } else if (e.key === "Escape") {
      setOpen(false);
    }
  };

  return (
    <div ref={containerRef} style={{ position: "relative" }}>
      <input
        id={id}
        type="text"
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
          setOpen(true);
          setHighlight(0);
          footer.onType();
        }}
        onFocus={() => setOpen(true)}
        onKeyDown={onKeyDown}
        placeholder={placeholder}
        autoComplete="off"
        spellCheck={false}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open && catalog.key !== null}
        aria-controls={`${listId}-list`}
        aria-describedby={listInfoId(`${listId}-refresh`, catalog, open && catalog.key !== null)}
        aria-activedescendant={open && !footer.footerActive && matches[highlight] ? optionId(listId, highlight) : undefined}
        style={inputStyle}
      />
      {open && <ModelListAnnouncer message={footer.announcement} />}
      {open && catalog.key !== null && (
        <div
          ref={popupRef}
          style={{
            position: "absolute",
            top: "calc(100% + 4px)",
            left: 0,
            right: 0,
            zIndex: 20,
            maxHeight: 280,
            overflowY: "auto",
            background: "var(--surface)",
            border: "1px solid var(--border)",
            borderRadius: 8,
            boxShadow: "var(--shadow-md)",
          }}
        >
          <div role="listbox" id={`${listId}-list`} aria-label="OpenRouter models">
            {matches.map((entry, i) => {
              const key = entry.kind === "alias" ? `alias:${entry.alias.alias}` : entry.model.id;
              const title = entry.kind === "alias" ? (entry.alias.name ?? entry.alias.modelId) : entry.model.name;
              const promptPrice = entry.kind === "alias" ? entry.alias.promptPrice : entry.model.promptPrice;
              const completionPrice = entry.kind === "alias" ? entry.alias.completionPrice : entry.model.completionPrice;
              const hasPricing = promptPrice !== undefined && completionPrice !== undefined;
              return (
                <div
                  key={key}
                  id={optionId(listId, i)}
                  role="option"
                  aria-selected={!footer.footerActive && i === highlight}
                  onMouseDown={(e) => {
                    // mousedown (not click) so it fires before the input blur.
                    e.preventDefault();
                    select(entry);
                  }}
                  onMouseEnter={() => {
                    setHighlight(i);
                    footer.setFooterActive(false);
                  }}
                  title={title}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 12,
                    padding: "8px 12px",
                    cursor: "pointer",
                    background: !footer.footerActive && i === highlight ? "var(--chatlist-item-active-bg)" : "transparent",
                    borderBottom: "1px solid var(--border)",
                  }}
                >
                  {entry.kind === "alias" ? (
                    <span style={rowLabelStyle}>
                      <span style={{ color: "var(--accent-text)" }}>{entry.alias.alias}</span>
                      <span style={{ color: "var(--text-muted)" }}> → {entry.alias.modelId}</span>
                    </span>
                  ) : (
                    <span style={rowLabelStyle}>{entry.model.id}</span>
                  )}
                  <span
                    title={hasPricing ? `Pricing per 1M tokens — in: ${formatPrice(promptPrice)}, out: ${formatPrice(completionPrice)}` : "Pricing unknown"}
                    style={{
                      flexShrink: 0,
                      fontSize: 11,
                      color: "var(--text-muted)",
                      fontVariantNumeric: "tabular-nums",
                    }}
                  >
                    {hasPricing ? `${formatPrice(promptPrice)} / ${formatPrice(completionPrice)}` : "—"}
                  </span>
                </div>
              );
            })}
          </div>
          {matches.length > 0 && (
            <div aria-hidden="true" style={{ padding: "4px 12px", fontSize: 10, color: "var(--text-muted)", textAlign: "right" }}>
              in / out per 1M tokens
            </div>
          )}
          <ModelListFooter id={`${listId}-refresh`} catalog={catalog} state={footer} count={matches.length} query={value} />
        </div>
      )}
    </div>
  );
}
