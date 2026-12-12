/**
 * The JSON editor for one OpenRouter request-parameters field
 * (`claudeCodeOpenRouterRequestParams`, `piOpenRouterRequestParams`,
 * `openRouterRequestParams`). The text is the form's value; it is validated
 * with the same validator the daemon runs on save, and the page refuses to
 * save while a visible one is invalid.
 *
 * Accessibility: `aria-invalid` follows every keystroke, but the error text
 * itself is shown (and announced, politely) only once typing pauses, since
 * nearly every intermediate state of hand-typed JSON is invalid. The help text
 * is part of the field's description, so the matching rules are read out.
 */
import { useEffect, useState, type ReactNode } from "react";
import { validateOpenRouterRequestParamsText } from "shared/types/index.js";

export const OPENROUTER_PROVIDER_ROUTING_DOCS = "https://openrouter.ai/docs/features/provider-routing";
export const OPENROUTER_PRESETS_DOCS = "https://openrouter.ai/docs/features/presets";

/** Placeholder text: short, and plainly an example rather than a value. */
export const REQUEST_PARAMS_PLACEHOLDER = 'e.g. {"*": {"provider": {"zdr": true}}}';

/** The full examples shown under the field. */
export const REQUEST_PARAMS_EXAMPLE = `{
  "*": { "provider": { "data_collection": "deny", "zdr": true } },
  "anthropic/claude-sonnet-4.6": { "provider": { "order": ["anthropic"], "allow_fallbacks": false } },
  "openai/gpt-5.5": { "provider": { "sort": "price", "max_price": { "prompt": 1, "completion": 4 } } },
  "openrouter/pareto-code": { "plugins": [{ "id": "pareto-router", "min_coding_score": 0.4 }] }
}`;

/** How long typing must pause before the error text is shown and announced. */
export const REQUEST_PARAMS_ERROR_DELAY_MS = 400;

/** The validator's errors for the field's text, or [] when it is valid (or blank). */
export function requestParamsErrors(text: string): string[] {
  return validateOpenRouterRequestParamsText(text).errors;
}

/** `errors`, but only once they have held still for `delayMs`; nothing while they are changing or gone. */
function useSettledErrors(errors: string[], delayMs: number): string[] {
  const key = errors.join("\n");
  // Which set of errors has held still long enough to show. Set only from the timer.
  const [settled, setSettled] = useState("");
  useEffect(() => {
    if (!key) return;
    const timer = setTimeout(() => setSettled(key), delayMs);
    return () => clearTimeout(timer);
  }, [key, delayMs]);
  return key && settled === key ? errors : [];
}

const textareaStyle: React.CSSProperties = {
  width: "100%",
  minHeight: 120,
  padding: "10px 12px",
  borderRadius: 8,
  border: "1px solid var(--border)",
  background: "var(--surface)",
  color: "var(--text)",
  fontSize: 12,
  fontFamily: "var(--font-mono)",
  boxSizing: "border-box",
  resize: "vertical",
};

const labelStyle: React.CSSProperties = { display: "block", fontSize: 13, fontWeight: 500, color: "var(--text)", marginBottom: 4 };
const envLabelStyle: React.CSSProperties = { fontSize: 11, fontFamily: "monospace", color: "var(--text-muted)", marginLeft: 8 };
const helpStyle: React.CSSProperties = { fontSize: 11, color: "var(--text-muted)", marginTop: 4 };
const linkStyle: React.CSSProperties = { color: "var(--accent-text)" };
const exampleStyle: React.CSSProperties = {
  fontSize: 11,
  fontFamily: "var(--font-mono)",
  color: "var(--text-muted)",
  margin: "4px 0 0",
  whiteSpace: "pre-wrap",
};

interface Props {
  id: string;
  label: string;
  /** Shown beside the label, like the env-variable names elsewhere on the page. */
  envLabel?: string;
  value: string;
  onChange: (value: string) => void;
  /** What these parameters apply to, and anything specific to this harness. */
  children?: ReactNode;
}

export default function OpenRouterRequestParamsField({ id, label, envLabel, value, onChange, children }: Props) {
  const errors = requestParamsErrors(value);
  const shownErrors = useSettledErrors(errors, REQUEST_PARAMS_ERROR_DELAY_MS);
  const errorId = `${id}-error`;
  const helpId = `${id}-help`;
  return (
    <div style={{ marginBottom: 14 }}>
      <label htmlFor={id} style={labelStyle}>
        {label}
        {envLabel && <span style={envLabelStyle}>{envLabel}</span>}
      </label>
      <textarea
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={REQUEST_PARAMS_PLACEHOLDER}
        spellCheck={false}
        autoComplete="off"
        aria-invalid={errors.length > 0}
        aria-describedby={`${errorId} ${helpId}`}
        style={{ ...textareaStyle, ...(errors.length > 0 && { borderColor: "var(--error)" }) }}
      />
      {/* Always present, so assistive technology tracks it; polite, and only updated once typing pauses. */}
      <div id={errorId} aria-live="polite" style={{ ...helpStyle, color: "var(--error)", ...(shownErrors.length === 0 && { marginTop: 0 }) }}>
        {shownErrors.map((e, i) => (
          <div key={i}>{e}</div>
        ))}
      </div>
      {/* The field's description: short, so a screen reader can read it every time focus enters. */}
      <div id={helpId} style={helpStyle}>
        A JSON object keyed by model slug, or <code>*</code> for every model, merged into the request body.
      </div>
      <div style={helpStyle}>
        A slug&apos;s entry is merged over <code>*</code>. A slug must match the model exactly, ignoring case (and, for Claude Code, a trailing{" "}
        <code>[1m]</code>): <code>model:nitro</code> and <code>model@preset/x</code> are their own keys. Keys Callboard sets itself (model, messages, tools,
        max_tokens, reasoning, metadata, …) can&apos;t be overridden. Sampling keys such as <code>temperature</code> and <code>top_k</code> are allowed, but
        Anthropic models reject them while extended thinking is on. See OpenRouter&apos;s{" "}
        <a href={OPENROUTER_PROVIDER_ROUTING_DOCS} target="_blank" rel="noopener noreferrer" style={linkStyle}>
          provider routing
        </a>{" "}
        docs. For example:
        <pre style={exampleStyle}>{REQUEST_PARAMS_EXAMPLE}</pre>
        {children && <div style={{ marginTop: 4 }}>{children}</div>}
      </div>
    </div>
  );
}
