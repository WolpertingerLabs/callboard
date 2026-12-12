import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { SystemInfoModel } from "../api";
import { useClaudeModelCatalog } from "../hooks/useModelCatalog";
import { useFitDropdown } from "../hooks/useFitDropdown";
import { ModelListAnnouncer, ModelListFooter, optionId, useModelListFooter } from "./ModelListFooter";

interface Props {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
}

const MAX_RESULTS = 50;

// Anthropic model aliases the Claude Code CLI always accepts, pinned above
// the SDK-reported model list. "opusplan" runs Opus for plan mode and Sonnet
// otherwise.
const STATIC_ALIASES: SystemInfoModel[] = [
  { value: "opus", displayName: "Opus", description: "Resolves to the default Opus model" },
  { value: "sonnet", displayName: "Sonnet", description: "Resolves to the default Sonnet model" },
  { value: "haiku", displayName: "Haiku", description: "Resolves to the default Haiku model" },
  { value: "opusplan", displayName: "Opus Plan", description: "Opus in plan mode, Sonnet otherwise" },
];

// Case-insensitive subsequence test: every char of `query` appears in `target`
// in order (not necessarily contiguous). "son46" matches "claude-sonnet-4-6".
function isSubsequence(query: string, target: string): boolean {
  const q = query.toLowerCase();
  const t = target.toLowerCase();
  let i = 0;
  for (let j = 0; j < t.length && i < q.length; j++) {
    if (t[j] === q[i]) i++;
  }
  return i === q.length;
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

const NO_MODELS: SystemInfoModel[] = [];

/**
 * Anthropic model picker for Claude Code chats. Free-text input with
 * suggestions: the static CLI aliases (opus/sonnet/haiku/opusplan) pinned
 * first, then the models the SDK reports as available for the configured
 * auth (from /system-info). Anything typed is accepted as-is — the list can
 * be empty (cold cache, fetch failure) and must never block selection.
 */
export default function ClaudeModelSelector({ id, value, onChange, placeholder }: Props) {
  // Shared across every Claude picker in the tab (NewChatPanel, composer
  // popover, cron form), so mounting one doesn't re-hit /system-info. Offline /
  // cache not warm — empty, and the field still works as free text entry.
  const catalog = useClaudeModelCatalog();
  const models = catalog.data ?? NO_MODELS;
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(0);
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

  const matches = useMemo(() => {
    const q = value.trim();
    // The SDK also lists some aliases; keep the pinned one, drop the repeat.
    const all = [...STATIC_ALIASES, ...models.filter((m) => !STATIC_ALIASES.some((a) => a.value === m.value))];
    const filtered = q === "" ? all : all.filter((m) => isSubsequence(q, m.value) || isSubsequence(q, m.displayName));
    return filtered.slice(0, MAX_RESULTS);
  }, [models, value]);

  // Keep the dropdown (and its footer) inside whatever box clips it.
  const popupRef = useFitDropdown<HTMLDivElement>(open, matches.length);

  const select = (model: SystemInfoModel) => {
    onChange(model.value);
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
        aria-expanded={open}
        aria-controls={`${listId}-list`}
        aria-activedescendant={open && !footer.footerActive && matches[highlight] ? optionId(listId, highlight) : undefined}
        style={inputStyle}
      />
      {open && <ModelListAnnouncer message={footer.announcement} />}
      {open && (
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
          <div role="listbox" id={`${listId}-list`} aria-label="Claude models">
            {matches.map((model, i) => (
              <div
                key={model.value}
                id={optionId(listId, i)}
                role="option"
                aria-selected={!footer.footerActive && i === highlight}
                onMouseDown={(e) => {
                  // mousedown (not click) so it fires before the input blur.
                  e.preventDefault();
                  select(model);
                }}
                onMouseEnter={() => {
                  setHighlight(i);
                  footer.setFooterActive(false);
                }}
                title={model.description || model.displayName}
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
                <span style={rowLabelStyle}>{model.value}</span>
                <span
                  style={{
                    flexShrink: 0,
                    fontSize: 11,
                    color: "var(--text-muted)",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    maxWidth: "50%",
                  }}
                >
                  {model.displayName}
                </span>
              </div>
            ))}
          </div>
          <ModelListFooter id={`${listId}-refresh`} catalog={catalog} state={footer} />
        </div>
      )}
    </div>
  );
}
