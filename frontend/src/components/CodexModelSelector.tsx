import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { CodexModelInfo } from "../api";
import { useCodexModelCatalog } from "../hooks/useModelCatalog";
import { useFitDropdown } from "../hooks/useFitDropdown";
import { ModelListAnnouncer, ModelListFooter, optionId, useModelListFooter } from "./ModelListFooter";

interface Props {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
}

const MAX_RESULTS = 50;

interface CodexModelOption {
  value: string;
  displayName: string;
  description: string;
}

// Fallback suggestions used only when the backend cannot read the live Codex
// catalog. Free text is always accepted, so this list never blocks newer slugs.
// Mirrors the backend's last-resort `STATIC_MODELS` (services/codex-models.ts):
// slugs the bundled codex-cli 0.172.0 catalog serves. Keep the two in step.
const STATIC_MODELS: CodexModelOption[] = [
  { value: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", description: "Fast, go-to model for coding and everyday work." },
  { value: "gpt-6.2-astra", displayName: "GPT-6.2-Astra", description: "Our most capable model for complex coding and professional work." },
  { value: "gpt-6-luna", displayName: "GPT-6-Luna", description: "Fast and affordable model for easier tasks." },
];

// Case-insensitive subsequence test: every char of `query` appears in `target`
// in order (not necessarily contiguous). "g62s" matches "gpt-6.2-sol".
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

/**
 * OpenAI model picker for Codex chats. Free-text input with live suggestions
 * from the backend's startup-warmed Codex catalog. Anything typed is accepted
 * as-is — the CLI validates the model server-side, so the field never blocks.
 * Mirrors {@link ClaudeModelSelector}'s interaction model.
 */
export default function CodexModelSelector({ id, value, onChange, placeholder }: Props) {
  const catalog = useCodexModelCatalog();
  // Offline / unsupported Codex CLI — the static list, and the field still works as free text.
  const models = useMemo<CodexModelOption[]>(
    () =>
      catalog.data && catalog.data.length > 0
        ? catalog.data.map((m: CodexModelInfo) => ({ value: m.id, displayName: m.name, description: m.description ?? m.id }))
        : STATIC_MODELS,
    [catalog.data],
  );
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
    const filtered = q === "" ? models : models.filter((m) => isSubsequence(q, m.value) || isSubsequence(q, m.displayName));
    return filtered.slice(0, MAX_RESULTS);
  }, [models, value]);

  // Keep the dropdown (and its footer) inside whatever box clips it.
  const popupRef = useFitDropdown<HTMLDivElement>(open, matches.length);

  const select = (model: CodexModelOption) => {
    onChange(model.value);
    setOpen(false);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      setOpen(true);
      return;
    }
    if (footer.onKeyDown(e, { open, highlight, count: matches.length, setHighlight })) return;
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
          footer.setFooterActive(false);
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
          <div role="listbox" id={`${listId}-list`} aria-label="Codex models">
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
