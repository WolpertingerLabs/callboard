import { normalizePermissions } from "shared/types/permissions.js";
import type { PermissionReviewSettings } from "shared/types/permissions.js";
import { DefaultPermissions, PermissionLevel } from "../api";
import type { QuestionRouting } from "shared/types/permissions.js";

interface PermissionSettingsProps {
  permissions: DefaultPermissions;
  onChange: (permissions: DefaultPermissions) => void;
  title?: string;
  /**
   * Which harness these permissions will govern, when that is known.
   *
   * Only used to say when an axis governs *nothing* on the chosen harness. An
   * axis that silently does nothing is the decorative-gate failure the retired
   * ACP harness's vendor table named as disqualifying — it just wears a different
   * costume when the control is real and the tool behind it is absent.
   */
  provider?: string;
  /**
   * The "When a tool asks" toggles — who besides the human may answer an ask.
   * Omitted where they do not apply (e.g. agent chats).
   */
  review?: {
    value: PermissionReviewSettings;
    onChange: (next: PermissionReviewSettings) => void;
    /**
     * Render "Parent can answer". `available: false` greys it with a hint
     * (an existing chat with no parent). Omit entirely where no chat can have
     * a parent — a new chat from the New Chat panel never does.
     */
    parent?: { available: boolean };
  };
  /**
   * "Questions from this chat" — who answers the chat's AskUserQuestions.
   * Omit where it does not apply: a chat with no parent, or not on Claude Code.
   */
  questions?: {
    value: QuestionRouting;
    onChange: (next: QuestionRouting) => void;
  };
}

const QUESTION_ROUTING_OPTIONS: { value: QuestionRouting; label: string; description: string }[] = [
  { value: "user", label: "Ask me", description: "Questions come to you. The parent chat can see them." },
  { value: "parent_decides", label: "Parent decides", description: "The parent chat answers, or passes the question to you." },
  { value: "parent", label: "Parent answers", description: "The parent chat answers; you can still answer first." },
];

function QuestionRoutingRow({ value, onChange }: { value: QuestionRouting; onChange: (next: QuestionRouting) => void }) {
  return (
    <div data-testid="question-routing-settings" role="radiogroup" aria-label="Questions from this chat" style={{ marginTop: 12 }}>
      <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text-muted)", marginBottom: 2 }}>Questions from this chat</div>
      {QUESTION_ROUTING_OPTIONS.map((option) => (
        <label
          key={option.value}
          style={{
            display: "flex",
            alignItems: "flex-start",
            gap: 10,
            padding: "8px 0",
            borderBottom: "1px solid var(--border-light)",
            cursor: "pointer",
          }}
        >
          <input
            type="radio"
            name="questionRouting"
            value={option.value}
            checked={value === option.value}
            onChange={() => onChange(option.value)}
            style={{ margin: "3px 0 0" }}
          />
          <div style={{ flex: 1 }}>
            <div style={{ fontWeight: 500, fontSize: 14 }}>{option.label}</div>
            <div style={{ fontSize: 12, color: "var(--text-muted)" }}>{option.description}</div>
          </div>
        </label>
      ))}
    </div>
  );
}

function ToggleRow({
  label,
  description,
  checked,
  disabled,
  hint,
  onChange,
}: {
  label: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  hint?: string;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label
      style={{
        display: "flex",
        alignItems: "flex-start",
        gap: 10,
        padding: "8px 0",
        borderBottom: "1px solid var(--border-light)",
        cursor: disabled ? "default" : "pointer",
        opacity: disabled ? 0.55 : 1,
      }}
    >
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} style={{ margin: "3px 0 0" }} />
      <div style={{ flex: 1 }}>
        <div style={{ fontWeight: 500, fontSize: 14 }}>{label}</div>
        <div style={{ fontSize: 12, color: "var(--text-muted)" }}>{description}</div>
        {hint && <div style={{ fontSize: 11, color: "var(--text-muted)", fontStyle: "italic", marginTop: 2 }}>{hint}</div>}
      </div>
    </label>
  );
}

function PermissionRow({
  label,
  description,
  category,
  permissions,
  onUpdate,
}: {
  label: string;
  description: string;
  category: keyof DefaultPermissions;
  permissions: DefaultPermissions;
  onUpdate: (category: keyof DefaultPermissions, level: PermissionLevel) => void;
}) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        padding: "8px 0",
        borderBottom: "1px solid var(--border-light)",
      }}
    >
      <div style={{ flex: 1 }}>
        <div style={{ fontWeight: 500, fontSize: 14 }}>{label}</div>
        <div style={{ fontSize: 12, color: "var(--text-muted)" }}>{description}</div>
      </div>
      <div style={{ display: "flex", gap: 8 }}>
        {(["allow", "ask", "deny"] as PermissionLevel[]).map((level) => (
          <label
            key={level}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 4,
              fontSize: 12,
              cursor: "pointer",
            }}
          >
            <input
              type="radio"
              name={category}
              value={level}
              checked={permissions[category] === level}
              onChange={() => onUpdate(category, level)}
              style={{ margin: 0 }}
            />
            <span
              style={{
                color: level === "allow" ? "var(--success)" : level === "deny" ? "var(--error)" : "var(--text-muted)",
              }}
            >
              {level.charAt(0).toUpperCase() + level.slice(1)}
            </span>
          </label>
        ))}
      </div>
    </div>
  );
}

export default function PermissionSettings({ permissions, onChange, title, provider, review, questions }: PermissionSettingsProps) {
  permissions = normalizePermissions(permissions);
  const updatePermission = (category: keyof DefaultPermissions, level: PermissionLevel) => {
    onChange({
      ...permissions,
      [category]: level,
    });
  };

  return (
    <div
      style={{
        background: "var(--surface)",
        border: "1px solid var(--border)",
        borderRadius: 8,
        padding: 12,
        marginBottom: 12,
      }}
    >
      <div
        style={{
          fontSize: 12,
          fontWeight: 600,
          color: "var(--text-muted)",
          marginBottom: 8,
        }}
      >
        {title ?? "Default Permissions for New Chat"}
      </div>

      <PermissionRow label="File Read" description="Read, search and list files" category="fileRead" permissions={permissions} onUpdate={updatePermission} />

      <PermissionRow label="File Write" description="Create and edit files" category="fileWrite" permissions={permissions} onUpdate={updatePermission} />

      <PermissionRow
        label="Code Execution"
        description="Run commands and scripts"
        category="codeExecution"
        permissions={permissions}
        onUpdate={updatePermission}
      />

      <PermissionRow
        label="Web Access"
        description="Fetch pages and search the web"
        category="webAccess"
        permissions={permissions}
        onUpdate={updatePermission}
      />

      {/* pi ships eight built-in tools — read, bash, powershell (Windows only),
          edit, write, grep, find, ls — and none of them reaches the network.
          Leaving the control looking functional would be a gate that governs
          nothing. */}
      {provider === "pi" && (
        <div style={{ fontSize: 11, color: "var(--text-muted)", padding: "6px 0 2px", lineHeight: 1.5 }}>
          <strong style={{ color: "var(--warning)" }}>Not used by pi.</strong> pi has no built-in web tool, so this axis governs nothing on a pi chat. It still
          applies to any Callboard tool categorised as web access.
        </div>
      )}

      <PermissionRow
        label="Browser Use"
        description="A managed browser on this host, with its own network access."
        category="browserControl"
        permissions={permissions}
        onUpdate={updatePermission}
      />

      {/* Shown even against a daemon that predates the sandbox (a rollback):
          the frontend has no daemon-feature signal here, and such a daemon
          drops the key, so the row reads back as Deny and grants nothing. */}
      <PermissionRow
        label="Sandbox desktop"
        description="An isolated Linux desktop in a container. Internet by default; can always reach this host."
        category="sandboxControl"
        permissions={permissions}
        onUpdate={updatePermission}
      />

      <PermissionRow
        label="Computer Use"
        description="Your real desktop on this host. Needs File Read/Write, Code, Web and Browser Use on Allow."
        category="computerControl"
        permissions={permissions}
        onUpdate={updatePermission}
      />

      {review && (
        <div data-testid="permission-review-settings" style={{ marginTop: 12 }}>
          <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text-muted)", marginBottom: 2 }}>When a tool asks</div>
          <ToggleRow
            label="Model safety review"
            description="A reviewer model screens each ask before it reaches you."
            checked={review.value.modelReview}
            onChange={(modelReview) => review.onChange({ ...review.value, modelReview })}
            hint={provider === "codex" ? "Not used by Codex — it has no per-call permission hook." : undefined}
          />
          {review.parent && (
            <ToggleRow
              label="Parent can answer"
              description="The parent chat may answer prompts it is itself allowed."
              checked={review.value.parentAnswers}
              disabled={!review.parent.available}
              hint={!review.parent.available ? "This chat has no parent chat." : provider === "codex" ? "Not used by Codex." : undefined}
              onChange={(parentAnswers) => review.onChange({ ...review.value, parentAnswers })}
            />
          )}
        </div>
      )}

      {questions && <QuestionRoutingRow value={questions.value} onChange={questions.onChange} />}

      <div
        style={{
          fontSize: 11,
          color: "var(--text-muted)",
          marginTop: 8,
          fontStyle: "italic",
        }}
      >
        These settings can be changed for individual requests during the conversation.
      </div>
    </div>
  );
}
