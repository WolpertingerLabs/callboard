import { useEffect, useId, useRef, useState } from "react";
import type { ModelList } from "../hooks/useModelList";
import { useFitDropdown } from "../hooks/useFitDropdown";
import { ModelListAnnouncer, ModelListFooter, listInfoId, listLabel, optionId, useListHighlight, useModelListFooter } from "./ModelListFooter";

export interface ModelFieldProps {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
}

interface Props extends ModelFieldProps {
  list: ModelList;
  /**
   * Said in place of a list there is nothing to load for yet (no profile has
   * been chosen). Without it, a list whose owner isn't known reads "Loading…".
   */
  unlistedNote?: string;
  /** Smaller metrics for the inline (sidebar) placement. */
  compact?: boolean;
}

function inputStyle(compact: boolean): React.CSSProperties {
  return {
    width: "100%",
    padding: compact ? "6px 8px" : "10px 12px",
    borderRadius: compact ? 6 : 8,
    border: "1px solid var(--border)",
    background: "var(--surface)",
    color: "var(--text)",
    fontSize: compact ? 12 : 13,
    fontFamily: "monospace",
    boxSizing: "border-box",
  };
}

const rowLabelStyle: React.CSSProperties = {
  fontFamily: "monospace",
  fontSize: 12,
  color: "var(--text)",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

/**
 * The model field: free text with suggestions, for every engine and list.
 *
 * What is listed is data ({@link ModelList}), so a field whose list changes —
 * its API profile became known, or was switched to one on other models — keeps
 * its input, and with it the focus, caret and any IME composition. Anything
 * typed is accepted as-is: the list may be empty (still loading, failed,
 * offline) and never blocks the field.
 */
export default function ModelCombobox({ id, value, onChange, placeholder, list, unlistedNote, compact = false }: Props) {
  const { catalog, rows } = list;
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const footer = useModelListFooter(catalog, open);
  const listId = useId();
  const footerId = `${listId}-refresh`;
  const note = catalog.key === null ? unlistedNote : undefined;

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

  const [highlight, setHighlight] = useListHighlight(catalog.key, rows.length, list.clampHighlight);

  // Keep the dropdown (and its footer) inside whatever box clips it.
  const popupRef = useFitDropdown<HTMLDivElement>(open, `${catalog.key}:${rows.length}:${listLabel(catalog) ?? catalog.loadFailed ?? ""}`);

  const select = (index: number) => {
    onChange(rows[index].value);
    setOpen(false);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      setOpen(true);
      return;
    }
    if (footer.onKeyDown(e, { open, highlight, count: rows.length, setHighlight, empty: value.trim() === "" })) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setHighlight((h) => Math.min(h + 1, rows.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setHighlight((h) => Math.max(h - 1, 0));
    } else if (e.key === "Enter") {
      if (open && rows[highlight]) {
        e.preventDefault();
        select(highlight);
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
        aria-describedby={listInfoId(footerId, catalog, open)}
        aria-activedescendant={open && !footer.footerActive && rows[highlight] ? optionId(listId, highlight) : undefined}
        style={inputStyle(compact)}
      />
      {open && <ModelListAnnouncer message={note ? "" : footer.announcement} />}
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
          {list.total !== undefined && list.total > rows.length && (
            <div
              style={{
                padding: "6px 12px",
                fontSize: 11,
                color: "var(--text-muted)",
                borderBottom: "1px solid var(--border)",
                position: "sticky",
                top: 0,
                background: "var(--surface)",
              }}
            >
              {/* Silence about the cap would read as "these are all of them" on a
                  300-model catalog. Saying so is what turns the cap from a
                  truncation into a prompt to type more. */}
              Showing {rows.length} of {list.total} — keep typing to narrow
            </div>
          )}
          <div role="listbox" id={`${listId}-list`} aria-label={list.name}>
            {rows.map((row, i) => {
              const active = !footer.footerActive && i === highlight;
              return (
                <div
                  key={row.key}
                  id={optionId(listId, i)}
                  role="option"
                  aria-selected={active}
                  onMouseDown={(e) => {
                    // mousedown (not click) so it fires before the input blur.
                    e.preventDefault();
                    select(i);
                  }}
                  onMouseEnter={() => {
                    setHighlight(i);
                    footer.setFooterActive(false);
                  }}
                  title={row.title}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 12,
                    padding: "8px 12px",
                    cursor: "pointer",
                    background: active ? "var(--chatlist-item-active-bg)" : "transparent",
                    borderBottom: "1px solid var(--border)",
                  }}
                >
                  <span style={rowLabelStyle}>
                    {row.aliasOf === undefined ? (
                      row.value
                    ) : (
                      <>
                        <span style={{ color: "var(--accent-text)" }}>{row.value}</span>
                        <span style={{ color: "var(--text-muted)" }}> → {row.aliasOf}</span>
                      </>
                    )}
                  </span>
                  <span
                    title={row.detailTitle}
                    style={{
                      flexShrink: 0,
                      fontSize: 11,
                      color: "var(--text-muted)",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                      maxWidth: "50%",
                      fontVariantNumeric: list.caption ? "tabular-nums" : undefined,
                    }}
                  >
                    {row.detail}
                  </span>
                </div>
              );
            })}
          </div>
          {list.caption && rows.length > 0 && (
            <div aria-hidden="true" style={{ padding: "4px 12px", fontSize: 10, color: "var(--text-muted)", textAlign: "right" }}>
              {list.caption}
            </div>
          )}
          {note ? (
            <div
              id={`${footerId}-info`}
              data-testid="model-list-note"
              style={{ padding: compact ? "8px" : "10px 12px", fontSize: compact ? 11 : 12, color: "var(--text-muted)" }}
            >
              {note}
            </div>
          ) : (
            <ModelListFooter id={footerId} catalog={catalog} state={footer} count={rows.length} query={value} compact={compact} />
          )}
        </div>
      )}
    </div>
  );
}
