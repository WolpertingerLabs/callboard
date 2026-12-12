/**
 * The JSON editor for one OpenRouter request-parameters field
 * (`claudeCodeOpenRouterRequestParams`, `piOpenRouterRequestParams`,
 * `openRouterRequestParams`). The text is the form's value; it is validated
 * inline with the same validator the daemon runs on save, and the page refuses
 * to save while it is invalid.
 */
import type { ReactNode } from "react";
import { validateOpenRouterRequestParams } from "shared/types/index.js";

export const OPENROUTER_PROVIDER_ROUTING_DOCS = "https://openrouter.ai/docs/features/provider-routing";
export const OPENROUTER_PRESETS_DOCS = "https://openrouter.ai/docs/features/presets";

/** The placeholder: provider preferences for every model, and an exact-slug override. */
export const REQUEST_PARAMS_EXAMPLE = `{
  "*": { "provider": { "data_collection": "deny", "zdr": true } },
  "anthropic/claude-sonnet-4.6": { "provider": { "order": ["anthropic"], "allow_fallbacks": false } },
  "openai/gpt-5.5": { "provider": { "sort": "price", "max_price": { "prompt": 1, "completion": 4 } } },
  "openrouter/pareto-code": { "plugins": [{ "id": "pareto-router", "min_coding_score": 0.4 }] }
}`;

/** The validator's errors for the field's text, or [] when it is valid (or blank). */
export function requestParamsErrors(text: string): string[] {
  return validateOpenRouterRequestParams(text).errors;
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
  const errorId = `${id}-error`;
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
        placeholder={REQUEST_PARAMS_EXAMPLE}
        spellCheck={false}
        autoComplete="off"
        aria-invalid={errors.length > 0}
        aria-describedby={errors.length > 0 ? errorId : undefined}
        style={{ ...textareaStyle, ...(errors.length > 0 && { borderColor: "var(--error)" }) }}
      />
      {errors.length > 0 && (
        <div id={errorId} role="alert" style={{ ...helpStyle, color: "var(--error)" }}>
          {errors.map((e) => (
            <div key={e}>{e}</div>
          ))}
        </div>
      )}
      <div style={helpStyle}>
        JSON merged into the request body. Keys are model slugs, or <code>*</code> for every model; a slug&apos;s entry is merged over <code>*</code>. A slug
        must match the model field verbatim (case aside): <code>model:nitro</code> and <code>model@preset/x</code> are their own keys. Keys Callboard sets
        itself (model, messages, tools, max_tokens, reasoning, metadata, …) can&apos;t be overridden. See OpenRouter&apos;s{" "}
        <a href={OPENROUTER_PROVIDER_ROUTING_DOCS} target="_blank" rel="noopener noreferrer" style={linkStyle}>
          provider routing
        </a>{" "}
        docs.
      </div>
      {children && <div style={helpStyle}>{children}</div>}
    </div>
  );
}
