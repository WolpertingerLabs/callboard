import { useState } from "react";
import { Maximize2, Minimize2 } from "lucide-react";
import {
  CU_ACTION_TOOL_NAME,
  CU_REQUEST_CONTROL_TOOL_NAME,
  SANDBOX_PROFILE_PROPOSE_TOOL_NAME,
  sandboxDesktopText,
  type SandboxDesktopVariant,
} from "shared/types/index.js";
import MarkdownRenderer from "./MarkdownRenderer";
import SandboxProfileProposalCard, { promptProfileProposal } from "./SandboxProfileProposalCard";
import type { PendingAction } from "../api";
import { readQuestionRoute, type QuestionRoute } from "../utils/questionRouting";

/**
 * How the daemon runs the sandbox this prompt is about (`input.sandbox`), read
 * strictly: anything else, or an older daemon that sends nothing, reads as the
 * shared container — the stricter description.
 */
/**
 * The Sandbox desktop profile a consent card asks about (`input.profile`),
 * checked field by field: `input` is an opaque record, and an older daemon
 * sends none (the base desktop).
 */
export function promptSandboxProfile(
  input: Record<string, unknown> | undefined,
): { name: string; description?: string; gl?: string; limits?: { cpus: number; memoryMb: number; homeMb: number; sessionMinutes: number } } | undefined {
  const value = input?.profile as { name?: unknown; description?: unknown; gl?: unknown; limits?: Record<string, unknown> } | undefined;
  if (!value || typeof value.name !== "string" || !value.name) return undefined;
  const l = value.limits;
  const limits =
    l && ["cpus", "memoryMb", "homeMb", "sessionMinutes"].every((key) => typeof l[key] === "number" && Number.isFinite(l[key]))
      ? { cpus: l.cpus as number, memoryMb: l.memoryMb as number, homeMb: l.homeMb as number, sessionMinutes: l.sessionMinutes as number }
      : undefined;
  return {
    name: value.name,
    ...(typeof value.description === "string" ? { description: value.description } : {}),
    ...(typeof value.gl === "string" ? { gl: value.gl } : {}),
    ...(limits ? { limits } : {}),
  };
}
const mb = (value: number) => (value >= 1024 && value % 1024 === 0 ? `${value / 1024} GiB` : `${value} MiB`);

export function promptSandboxVariant(input: Record<string, unknown> | undefined): SandboxDesktopVariant {
  const value = input?.sandbox as { mode?: unknown; network?: unknown } | undefined;
  if (!value || typeof value !== "object") return {};
  const mode = value.mode === "managed" || value.mode === "endpoint" || value.mode === "off" ? value.mode : undefined;
  const network = value.network === "internet" || value.network === "none" ? value.network : undefined;
  return { ...(mode ? { mode } : {}), ...(network ? { network } : {}) };
}

export type { PendingAction };

/**
 * One AskUserQuestion question, as far as this panel reads it. The wire type
 * (`PendingAction.questions`) is `unknown[]` — the tool input passes through
 * unvalidated — so this is the shape trusted here, not one checked anywhere.
 */
interface Question {
  question: string;
  multiSelect?: boolean;
  options?: { label: string; description?: string }[];
}

interface Props {
  responding?: boolean;
  action: PendingAction;
  onRespond: (allow: boolean, updatedInput?: Record<string, unknown>) => void;
  /** Display name of the harness running this chat (e.g. "Claude", "Codex", "pi") */
  agentName?: string;
  /**
   * A computer-control card's approve button is disabled: the card replaced
   * another moments ago, so a click already on its way was aimed at that one.
   * Set by the chat page (`usePendingFeedback`); clears itself.
   */
  approveLocked?: boolean;
  /** Open another chat (the parent a question is routed to). Without it, the parent is named but not linked. */
  onOpenChat?: (chatId: string) => void;
}

const HELD_TEXT: Record<"parent" | "parent_decides", string> = {
  parent_decides: "Held for the parent chat — it will answer or pass it to you. You can answer now instead.",
  parent: "Routed to the parent chat, which answers this chat's questions. You can answer now instead.",
};

/**
 * What a child chat's question card says about its parent chat
 * (`questionRoute`). Nothing at all without a route: an older daemon, or a chat
 * with no parent, gets today's card unchanged.
 */
function QuestionRouteNotice({ route, onOpenChat }: { route: QuestionRoute | undefined; onOpenChat?: (chatId: string) => void }) {
  if (!route) return null;
  const parentLink = onOpenChat && (
    <button type="button" data-testid="question-route-parent-link" onClick={() => onOpenChat(route.parentChatId)} style={linkBtn}>
      Open parent chat
    </button>
  );
  if (route.heldForParent) {
    return (
      <div data-testid="question-route-held" style={heldBannerStyle}>
        {HELD_TEXT[route.mode === "parent" ? "parent" : "parent_decides"]} {parentLink}
      </div>
    );
  }
  if (route.escalation) {
    const { by, reason, note } = route.escalation;
    return (
      <div data-testid="question-route-escalated" style={{ ...notesStyle, flexShrink: 0 }}>
        {reason && <div>{reason}</div>}
        {by === "parent" && note && (
          <div data-testid="question-route-parent-note" style={{ marginTop: reason ? 6 : 0, color: "var(--text)" }}>
            <span style={{ fontWeight: 600 }}>Note from the parent chat: </span>
            {note}
          </div>
        )}
        {parentLink && <div style={{ marginTop: 4 }}>{parentLink}</div>}
      </div>
    );
  }
  return (
    <div data-testid="question-route-visible" style={{ fontSize: 12, color: "var(--text-muted)", marginBottom: 8, flexShrink: 0 }}>
      Your parent chat can see this question. {parentLink}
    </div>
  );
}

export default function FeedbackPanel(props: Props) {
  return (
    <fieldset disabled={props.responding} aria-busy={props.responding} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
      {props.responding && <div role="status">Submitting response — waiting for the result…</div>}
      <FeedbackContent {...props} />
    </fieldset>
  );
}
function FeedbackContent({ action, onRespond, agentName = "Claude", approveLocked = false, onOpenChat }: Props) {
  const [answers, setAnswers] = useState<Record<number, string | string[]>>({});
  const [otherText, setOtherText] = useState<Record<number, string>>({});
  const [planExpanded, setPlanExpanded] = useState(false);

  if (
    action.type === "permission_request" &&
    action.toolName === CU_REQUEST_CONTROL_TOOL_NAME &&
    action.humanOnly === true &&
    action.controlRequest === true &&
    action.requestId
  ) {
    // `kind` is the backend's target kind: "browser" | "desktop" | "sandbox".
    const desktop = action.input?.kind === "desktop";
    const sandbox = action.input?.kind === "sandbox";
    const label = desktop ? "desktop" : sandbox ? "Sandbox desktop" : "browser";
    const profile = sandbox ? promptSandboxProfile(action.input) : undefined;
    const minutes = typeof action.input?.durationMinutes === "number" && action.input.durationMinutes > 0 ? action.input.durationMinutes : 15;
    return (
      <div style={questionPanelStyle}>
        <strong>Enable {label} control</strong>
        <div style={questionScrollArea}>
          <p>Target: {String(action.input?.target ?? "")}</p>
          <p style={{ whiteSpace: "pre-wrap" }}>{String(action.input?.reason ?? "")}</p>
          <p>Screenshots of this target are sent to the configured model when requested. Pixel actions may transmit data, change files or execute code.</p>
          <p>
            {action.input?.permission === "ask"
              ? "Ask: each agent action requires a separate confirmation here in chat."
              : "Allow: the agent can act unattended after you enable control."}
          </p>
          {profile && (
            <div data-testid="consent-sandbox-profile" style={{ border: "1px solid var(--border)", borderRadius: 6, padding: "6px 10px", margin: "6px 0" }}>
              <p style={{ margin: 0 }}>
                <strong>Profile: {profile.name}</strong>
                {profile.description ? ` — ${profile.description}` : ""}
              </p>
              {profile.limits && (
                <p style={{ margin: "4px 0 0 0" }}>
                  {profile.limits.cpus} CPU{profile.limits.cpus === 1 ? "" : "s"}, {mb(profile.limits.memoryMb)} memory, {mb(profile.limits.homeMb)} home (in
                  memory, counted toward it), {profile.limits.sessionMinutes}-minute session{profile.gl === "software" ? ", software OpenGL" : ""}. A fresh
                  container from this profile&apos;s image, hardened like the base desktop.
                </p>
              )}
            </div>
          )}
          <p>Grant duration: up to {minutes} minutes. You can Stop computer control at any time.</p>
          {action.nonBlocking && (
            <p>
              {agentName} isn’t waiting on this: it will be told your answer. The request stays open until you enable or deny it — or it is withdrawn by Stop
              (while a run is going), Stop computer control, a permission change, or archiving or deleting the chat.
            </p>
          )}
          {desktop && (
            <p>Native desktop control covers the full desktop and existing app windows on the service host, not an isolated browser or your viewing device.</p>
          )}
          {sandbox && (
            <p>
              The Sandbox desktop is {sandboxDesktopText(promptSandboxVariant(action.input)).what}, not this machine or the service host&apos;s own desktop.{" "}
              {sandboxDesktopText(promptSandboxVariant(action.input)).persistence} {sandboxDesktopText(promptSandboxVariant(action.input)).network}
            </p>
          )}
          <p>Subagents running inside this chat’s turn share this grant and this chat’s permissions.</p>
        </div>
        <div style={{ display: "flex", gap: 8, flexShrink: 0 }}>
          <button onClick={() => !approveLocked && onRespond(true)} disabled={approveLocked} style={allowBtn}>
            Enable {label} control
          </button>
          <button onClick={() => onRespond(false)} style={denyBtn}>
            Deny
          </button>
        </div>
      </div>
    );
  }

  // A Sandbox desktop profile an agent proposed: only the host raises this
  // name, as a human-only open approval (exact match; see the shared constant).
  if (
    action.type === "permission_request" &&
    action.toolName === SANDBOX_PROFILE_PROPOSE_TOOL_NAME &&
    action.humanOnly === true &&
    action.controlRequest === true &&
    action.requestId
  ) {
    const proposal = promptProfileProposal(action.input);
    if (proposal)
      return (
        <SandboxProfileProposalCard
          input={proposal}
          agentName={agentName}
          approveLocked={approveLocked}
          nonBlocking={action.nonBlocking}
          onRespond={(allow) => onRespond(allow)}
        />
      );
    // Malformed: never fall through to the generic card with an Allow button.
    return (
      <div style={panelStyle} role="alert">
        <strong>Sandbox desktop profile proposal</strong>
        <p>This proposal could not be shown safely, so it cannot be approved here. Refuse it, or reload this tab.</p>
        <button onClick={() => onRespond(false)} style={denyBtn}>
          Refuse
        </button>
      </div>
    );
  }

  if (action.type === "permission_request") {
    const guiAction = isComputerUseAction(action.toolName);
    const sandboxAction = guiAction && action.input?.kind === "sandbox";
    // A reviewer hard stop: suspected prompt injection or a self-destructive
    // act. Only a signed-in human may answer it, so it must look different.
    const hardStop = action.reviewerVerdict === "kill";
    return (
      <div style={hardStop ? hardStopPanelStyle : panelStyle} data-testid={hardStop ? "hard-stop-prompt" : undefined} role={hardStop ? "alert" : undefined}>
        <div style={{ fontSize: 13, color: hardStop ? "var(--danger)" : "var(--text-muted)", marginBottom: 4, fontWeight: hardStop ? 600 : undefined }}>
          {hardStop ? "Hard stop — safety review blocked this call" : guiAction ? "Confirm this GUI action" : "Permission requested"}
        </div>
        <div style={{ fontSize: 15, fontWeight: 600, marginBottom: 8 }}>{guiAction ? "Computer control" : action.toolName}</div>
        {action.reviewerNotes && (
          <div data-testid="reviewer-notes" style={hardStop ? hardStopNotesStyle : notesStyle}>
            {action.reviewerNotes}
          </div>
        )}
        {action.offeredToParent && (
          <div style={{ fontSize: 12, color: "var(--text-muted)", marginBottom: 8 }}>
            Also offered to the parent chat — it may answer within its own permissions. Whoever answers first wins.
          </div>
        )}
        {action.input && <pre style={preStyle}>{formatInput(action.toolName!, action.input)}</pre>}
        {hardStop && (
          <p style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 0, marginBottom: 10 }}>
            The call stays blocked until you decide. Only allow it if you are sure this is what you asked for.
          </p>
        )}
        {guiAction && (
          <p style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 0, marginBottom: 10 }}>
            This chat asks before every GUI action: a pixel action may transmit data, change files or execute code.
            {sandboxAction && ` This action is on the Sandbox desktop, ${sandboxDesktopText(promptSandboxVariant(action.input)).what}, not this machine.`}
            {action.nonBlocking &&
              ` ${agentName} isn’t waiting on this: it will be told your answer, and a confirmed action runs only if the screen it was aimed at hasn’t changed. It is withdrawn if you press Stop (while a run is going), Stop computer control, take over or revoke the session, or the session ends.`}
          </p>
        )}
        <div style={{ display: "flex", gap: 8 }}>
          <button onClick={() => !(guiAction && approveLocked) && onRespond(true)} disabled={guiAction && approveLocked} style={allowBtn}>
            {guiAction ? "Confirm" : "Allow"}
          </button>
          <button onClick={() => onRespond(false)} style={denyBtn}>
            Deny
          </button>
        </div>
      </div>
    );
  }

  if (action.type === "user_question") {
    const questions = (action.questions || []) as Question[];
    // A single-select answer is the clicked label or the Other text, whichever
    // came last. A multi-select answer keeps only clicked labels in `answers`;
    // the Other text is its own entry, appended here.
    const answerFor = (qi: number): string | undefined => {
      const val = answers[qi];
      if (!questions[qi].multiSelect) return (val as string | undefined) || undefined;
      const entries = [...((val as string[] | undefined) || []), ...(otherText[qi]?.trim() ? [otherText[qi]] : [])];
      return entries.length > 0 ? entries.join(", ") : undefined;
    };
    const submitAnswers = () => {
      // The SDK schema expects answers as Record<questionText, string>,
      // with multi-select answers joined into a comma-separated string.
      const formatted: Record<string, string> = {};
      questions.forEach((q, qi) => {
        const val = answerFor(qi);
        if (val) formatted[q.question] = val;
      });
      onRespond(true, { answers: formatted });
    };
    return (
      <div style={questionPanelStyle}>
        <div style={{ fontSize: 13, color: "var(--text-muted)", marginBottom: 8, flexShrink: 0 }}>{agentName} is asking</div>
        {/* One live region for the card's life, so a held → escalated change
            (same request, same mounted card) is announced. */}
        <div role="status" data-testid="question-route-status" style={{ flexShrink: 0 }}>
          <QuestionRouteNotice route={readQuestionRoute(action.questionRoute)} onOpenChat={onOpenChat} />
        </div>
        <div style={questionScrollArea}>
          {questions.map((q, qi) => (
            <div key={qi} style={{ marginBottom: 12 }}>
              <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 6 }}>{q.question}</div>
              {(q.options || []).map((opt, oi) => {
                const selected = q.multiSelect ? ((answers[qi] as string[]) || []).includes(opt.label) : answers[qi] === opt.label;
                return (
                  <button
                    key={oi}
                    onClick={() => {
                      if (q.multiSelect) {
                        const cur = (answers[qi] as string[]) || [];
                        setAnswers((prev) => ({
                          ...prev,
                          [qi]: selected ? cur.filter((l) => l !== opt.label) : [...cur, opt.label],
                        }));
                      } else {
                        setAnswers((prev) => ({ ...prev, [qi]: opt.label }));
                        // The option replaces the Other answer, so the box must
                        // not keep showing text that is no longer submitted.
                        setOtherText((prev) => ({ ...prev, [qi]: "" }));
                      }
                    }}
                    style={{
                      ...optionBtn,
                      border: selected ? "2px solid var(--accent)" : "1px solid var(--border)",
                      background: selected ? "var(--accent-light)" : "var(--surface)",
                    }}
                  >
                    <div style={{ fontWeight: 500 }}>{opt.label}</div>
                    {opt.description && <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>{opt.description}</div>}
                  </button>
                );
              })}
              <input
                placeholder="Other..."
                value={otherText[qi] || ""}
                onChange={(e) => {
                  const value = e.target.value;
                  const previous = otherText[qi] || "";
                  setOtherText((prev) => ({ ...prev, [qi]: value }));
                  if (q.multiSelect) return;
                  if (value) {
                    setAnswers((prev) => ({ ...prev, [qi]: value }));
                  } else if (answers[qi] === previous) {
                    // Emptying the box withdraws the Other answer it gave.
                    setAnswers((prev) => {
                      const next = { ...prev };
                      delete next[qi];
                      return next;
                    });
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return;
                  e.preventDefault();
                  e.stopPropagation();
                  // The button still allows a partial submit on purpose; Enter
                  // is a shortcut, so it only fires once every question has an
                  // answer — a stray Enter must not skip the rest.
                  if (questions.every((_, i) => answerFor(i))) submitAnswers();
                }}
                style={{ ...inputStyle, marginTop: 4 }}
              />
            </div>
          ))}
        </div>
        <button onClick={submitAnswers} style={{ ...allowBtn, flexShrink: 0 }}>
          Submit
        </button>
      </div>
    );
  }

  if (action.type === "plan_review") {
    const planContent = extractPlanFromContent(action.content);

    return (
      <div style={panelStyle}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 4 }}>
          <div style={{ fontSize: 13, color: "var(--text-muted)" }}>Plan review</div>
          <button onClick={() => setPlanExpanded((e) => !e)} title={planExpanded ? "Contract" : "Expand"} style={expandToggleBtn}>
            {planExpanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          </button>
        </div>
        <div
          style={{
            ...planContainerStyle,
            maxHeight: planExpanded ? "75vh" : 300,
            transition: "max-height 0.3s ease",
          }}
        >
          <MarkdownRenderer content={planContent} className="plan-review-markdown" />
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <button onClick={() => onRespond(true)} style={allowBtn}>
            Approve
          </button>
          <button onClick={() => onRespond(false)} style={denyBtn}>
            Reject
          </button>
        </div>
      </div>
    );
  }

  return null;
}

/**
 * The chat's per-action computer-control gate.
 *
 * Exact equality, never a pattern. Matching here is trust-side: it grants the
 * computer-control header AND makes {@link formatInput} render only `summary` +
 * `action`, dropping every other input key. A looser match would let a
 * third-party MCP server exposing its own `cu_action` — the bare spelling the
 * pi custom-tool bridge uses — render as a Callboard GUI confirmation
 * with, say, its `command` field never shown. The backend raises exactly one
 * name; recognize exactly that one.
 */
function isComputerUseAction(toolName?: string): boolean {
  return toolName === CU_ACTION_TOOL_NAME;
}

function formatInput(toolName: string, input: Record<string, unknown>): string {
  // The backend already wrote this one for a human: what will happen, where.
  // The raw action follows so nothing is hidden behind the summary.
  if (isComputerUseAction(toolName) && typeof input.summary === "string") {
    return [String(input.summary), input.action ? JSON.stringify(input.action) : ""].filter(Boolean).join("\n\n");
  }
  if (toolName === "Bash" && input.command) return String(input.command);
  if (toolName === "Write" && input.file_path) return `Write to ${input.file_path}`;
  if (toolName === "Edit" && input.file_path) return `Edit ${input.file_path}`;
  if (toolName === "Read" && input.file_path) return `Read ${input.file_path}`;
  return JSON.stringify(input, null, 2).slice(0, 500);
}

function extractPlanFromContent(content: string | undefined): string {
  if (!content) return "(No plan content)";

  try {
    const parsed = JSON.parse(content);
    return parsed.plan || content;
  } catch {
    // If it's not valid JSON, return as-is
    return content;
  }
}

const panelStyle: React.CSSProperties = {
  padding: "12px 16px",
  borderTop: "1px solid var(--border)",
  background: "var(--surface)",
  flexShrink: 0,
};

const hardStopPanelStyle: React.CSSProperties = {
  ...panelStyle,
  borderTop: "2px solid var(--danger)",
  background: "var(--danger-bg)",
};

const notesStyle: React.CSSProperties = {
  fontSize: 12,
  color: "var(--text-muted)",
  background: "var(--bg)",
  border: "1px solid var(--border)",
  borderRadius: 6,
  padding: "6px 10px",
  marginBottom: 8,
  whiteSpace: "pre-wrap",
  wordBreak: "break-word",
};

const hardStopNotesStyle: React.CSSProperties = {
  ...notesStyle,
  color: "var(--text)",
  border: "1px solid var(--danger-border)",
};

const questionPanelStyle: React.CSSProperties = {
  padding: "12px 16px",
  borderTop: "1px solid var(--border)",
  background: "var(--surface)",
  display: "flex",
  flexDirection: "column",
  minHeight: 0,
  maxHeight: "60vh",
};

const questionScrollArea: React.CSSProperties = {
  flex: 1,
  overflowY: "auto",
  minHeight: 0,
  marginBottom: 8,
  WebkitOverflowScrolling: "touch",
};

const heldBannerStyle: React.CSSProperties = {
  fontSize: 13,
  color: "var(--text)",
  background: "var(--info-bg)",
  border: "1px solid var(--accent)",
  borderRadius: 6,
  padding: "8px 10px",
  marginBottom: 8,
  flexShrink: 0,
};

const linkBtn: React.CSSProperties = {
  background: "none",
  border: "none",
  padding: 0,
  font: "inherit",
  color: "var(--accent-text)",
  textDecoration: "underline",
  cursor: "pointer",
};

const preStyle: React.CSSProperties = {
  background: "var(--bg)",
  border: "1px solid var(--border)",
  borderRadius: 6,
  padding: "8px 10px",
  fontSize: 13,
  overflow: "auto",
  maxHeight: 200,
  marginBottom: 10,
  whiteSpace: "pre-wrap",
  wordBreak: "break-word",
};

const allowBtn: React.CSSProperties = {
  background: "var(--accent)",
  color: "var(--text-on-accent)",
  padding: "8px 20px",
  borderRadius: 6,
  fontSize: 14,
  fontWeight: 500,
};

const denyBtn: React.CSSProperties = {
  background: "var(--danger-solid)",
  color: "var(--text-on-danger)",
  padding: "8px 20px",
  borderRadius: 6,
  fontSize: 14,
  fontWeight: 500,
};

const optionBtn: React.CSSProperties = {
  display: "block",
  width: "100%",
  textAlign: "left",
  borderRadius: 8,
  padding: "8px 12px",
  fontSize: 14,
  marginBottom: 4,
  cursor: "pointer",
};

const inputStyle: React.CSSProperties = {
  width: "100%",
  background: "var(--surface)",
  border: "1px solid var(--border)",
  borderRadius: 8,
  padding: "8px 12px",
  fontSize: 14,
};

const planContainerStyle: React.CSSProperties = {
  background: "var(--bg)",
  border: "1px solid var(--border)",
  borderRadius: 6,
  padding: "12px",
  marginBottom: 10,
  overflow: "auto",
  fontSize: 14,
  lineHeight: 1.5,
};

const expandToggleBtn: React.CSSProperties = {
  background: "transparent",
  border: "none",
  color: "var(--text-muted)",
  cursor: "pointer",
  padding: "2px 4px",
  borderRadius: 4,
  display: "flex",
  alignItems: "center",
};
