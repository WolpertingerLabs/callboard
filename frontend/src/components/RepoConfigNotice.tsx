/**
 * Says when a folder's own Claude config (hooks, statusLine, credential
 * helpers, `.mcp.json` servers) won't run in a Claude Code chat, and why, with
 * a "Trust this folder" button when trust is the only thing missing. Security
 * finding H-02; the decision itself is the backend's
 * (`backend/src/services/repo-config-trust.ts`), this only shows it.
 *
 * A quieter variant covers the other side effect of the lockdown: when the
 * folder defines nothing but the session still won't run folder config, the
 * operator's own hooks (`~/.claude`, or CLAUDE_CONFIG_DIR) are off too, and that is said if they have any.
 *
 * Keyed on the folder (the chat's cwd), never on a workspace: trust is about
 * what is in the directory. A status is shown only for the exact folder and
 * level it was fetched for, and the trust button trusts the folder of the
 * status on screen, so a slow response for one folder can never put a button
 * for it under another.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Info, ShieldAlert } from "lucide-react";
import { getRepoConfigStatus, trustFolder, type RepoConfigStatus } from "../api";
import { errorMessage } from "../utils/errorMessage";

type Level = "allow" | "ask" | "deny";

interface RepoConfigNoticeProps {
  /** The folder the chat runs in. Nothing renders without one. */
  folder: string;
  /** The chat's Code execution level, as it stands in the form. */
  codeExecution: Level;
  /** The chat's harness. Only Claude Code reads these files. */
  provider?: string;
  /** An existing chat: the change applies from its next message. */
  existingChat?: boolean;
  /** Shown inside a dialog with its own Save/Cancel, which trust does not wait for. */
  inDialog?: boolean;
  /** Wait this long after the last folder/level change before asking (the new-chat path box changes per keystroke). */
  debounceMs?: number;
}

type Defines = RepoConfigStatus["defines"];

function joinProse(parts: string[]): string {
  if (parts.length <= 1) return parts.join("");
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/** "hooks (SessionStart, PreToolUse), a credential helper (apiKeyHelper) and MCP servers in .mcp.json (evil)". */
export function describeDefines(d: Defines): string {
  const parts: string[] = [];
  if (d.hookEvents.length > 0) parts.push(`hooks (${d.hookEvents.join(", ")})`);
  if (d.statusLine) parts.push("a status line command");
  if (d.helpers.length > 0) parts.push(`${d.helpers.length === 1 ? "a credential helper" : "credential helpers"} (${d.helpers.join(", ")})`);
  if (d.mcpJsonSources && d.mcpJsonSources.length > 0) {
    for (const src of d.mcpJsonSources) {
      parts.push(
        src.inParent ? `MCP servers in ${src.path}, in a parent folder (${src.servers.join(", ")})` : `MCP servers in .mcp.json (${src.servers.join(", ")})`,
      );
    }
  } else if (d.mcpJsonServers.length > 0) {
    parts.push(`MCP servers in .mcp.json (${d.mcpJsonServers.join(", ")})`);
  }
  for (const path of d.mcpJsonUnreadable ?? []) parts.push(`an MCP config Callboard can't read (${path})`);
  if (d.envKeys && d.envKeys.length > 0) parts.push(`environment variables (${d.envKeys.join(", ")})`);
  if (d.envFallbackKeys && d.envFallbackKeys.length > 0) parts.push("a .claude settings file Callboard can't read");
  return joinProse(parts);
}

function definesAnything(d: Defines): boolean {
  return (
    d.hookEvents.length > 0 ||
    d.statusLine ||
    d.helpers.length > 0 ||
    d.mcpJsonServers.length > 0 ||
    (d.mcpJsonUnreadable?.length ?? 0) > 0 ||
    (d.envKeys?.length ?? 0) > 0 ||
    (d.envFallbackKeys?.length ?? 0) > 0
  );
}

/**
 * What Callboard won't do with what the folder defines, agreeing in number:
 * "run them" (commands), "apply it" (env alone), "use it" (an unreadable MCP
 * config alone), "run or apply them" (both kinds).
 */
export function withheldPhrase(d: Defines): string {
  const runnable = d.hookEvents.length > 0 || d.statusLine || d.helpers.length > 0 || (d.mcpJsonSources?.length ?? (d.mcpJsonServers.length > 0 ? 1 : 0)) > 0;
  const env = (d.envKeys?.length ?? 0) > 0 || (d.envFallbackKeys?.length ?? 0) > 0;
  const unreadable = (d.mcpJsonUnreadable?.length ?? 0) > 0;
  const count =
    (d.hookEvents.length > 0 ? 1 : 0) +
    (d.statusLine ? 1 : 0) +
    (d.helpers.length > 0 ? 1 : 0) +
    (d.mcpJsonSources?.length ?? (d.mcpJsonServers.length > 0 ? 1 : 0)) +
    (d.mcpJsonUnreadable?.length ?? 0) +
    ((d.envKeys?.length ?? 0) > 0 ? 1 : 0) +
    ((d.envFallbackKeys?.length ?? 0) > 0 ? 1 : 0);
  const pronoun = count === 1 ? "it" : "them";
  const verb = runnable && env ? "run or apply" : runnable ? "run" : env && unreadable ? "use or apply" : env ? "apply" : "use";
  return `${verb} ${pronoun}`;
}

/** "Your own ~/.claude hooks (Stop) and status line". */
function describeUserHooks(u: NonNullable<RepoConfigStatus["userDefines"]>): string {
  const parts: string[] = [];
  if (u.hookEvents.length > 0) parts.push(`hooks (${u.hookEvents.join(", ")})`);
  if (u.statusLine) parts.push("status line");
  return joinProse(parts);
}

const REASON_TEXT: Record<string, string> = {
  "code-execution-not-allowed": "Code execution for this chat isn't Allow",
  "untrusted-folder": "this folder isn't trusted",
  "setting-never": "the Repository Hooks setting is Never",
};

/** What is on screen: a status for one folder at one level, or a failure for one. */
type Shown = { path: string; level: Level; status: RepoConfigStatus } | { path: string; level: Level; error: string } | null;

export default function RepoConfigNotice({ folder, codeExecution, provider, existingChat = false, inDialog = false, debounceMs = 0 }: RepoConfigNoticeProps) {
  const [shown, setShown] = useState<Shown>(null);
  const [busy, setBusy] = useState(false);
  const [trustError, setTrustError] = useState<{ path: string; message: string } | null>(null);
  const isClaude = !provider || provider === "claude-code";
  const path = folder.trim();
  const wanted = isClaude && path.startsWith("/");

  // Only the newest request may land: each one bumps the sequence, aborts its
  // predecessor, and drops its own result if it is no longer the newest.
  const seq = useRef(0);
  const inflight = useRef<AbortController | null>(null);
  const load = useCallback((p: string, level: Level) => {
    inflight.current?.abort();
    const ctrl = new AbortController();
    inflight.current = ctrl;
    const mine = ++seq.current;
    getRepoConfigStatus(p, level, ctrl.signal)
      .then((status) => {
        if (mine === seq.current) setShown({ path: p, level, status });
      })
      .catch((err) => {
        if (mine === seq.current && !ctrl.signal.aborted) setShown({ path: p, level, error: errorMessage(err, "request failed") });
      });
  }, []);

  // The latest props, for the re-read after a trust that resolves later.
  const latest = useRef({ path, codeExecution, wanted });
  useEffect(() => {
    latest.current = { path, codeExecution, wanted };
  }, [path, codeExecution, wanted]);

  // Drop whatever is in flight: its answer, if it still comes, is not for the current props.
  const invalidate = useCallback(() => {
    seq.current++;
    inflight.current?.abort();
  }, []);

  useEffect(() => {
    if (!wanted) {
      invalidate(); // the render check below hides anything already shown
      return;
    }
    const timer = setTimeout(() => load(path, codeExecution), debounceMs);
    return () => {
      clearTimeout(timer);
      invalidate();
    };
  }, [wanted, path, codeExecution, debounceMs, load, invalidate]);

  // Never show a result for a folder or level other than the one asked about now.
  if (!wanted || !shown || shown.path !== path || shown.level !== codeExecution) return null;

  if ("error" in shown) {
    return (
      <div data-testid="repo-config-error" role="status" style={{ fontSize: 12, color: "var(--text-muted)", margin: "6px 0" }}>
        Couldn&apos;t check this folder&apos;s Claude config: {shown.error}
      </div>
    );
  }

  const { status } = shown;
  if (status.folder !== path || !status.decision || status.decision.run) return null;
  const reason = status.decision.reason;
  const reasonText = REASON_TEXT[reason] ?? reason;
  const user = status.userDefines;
  // Where the operator's own settings live: CLAUDE_CONFIG_DIR when set (the daemon resolves it).
  const userDir = user?.configDir ?? "~/.claude";
  const userAny = !!user && (user.hookEvents.length > 0 || user.statusLine);
  const nextMessage = existingChat ? " Changes apply from the next message." : "";

  if (!definesAnything(status.defines)) {
    if (!userAny) return null;
    return (
      <div
        data-testid="repo-config-user-hooks-notice"
        role="note"
        style={{
          display: "flex",
          gap: 8,
          alignItems: "flex-start",
          margin: "6px 0",
          fontSize: 12,
          lineHeight: 1.45,
          color: "var(--text-muted)",
        }}
      >
        <Info size={13} style={{ flexShrink: 0, marginTop: 2 }} />
        <span>
          Your own <code>{userDir}</code> {describeUserHooks(user)} won&apos;t run in this chat, because {reasonText}: Claude Code turns all settings hooks off
          together.{nextMessage}
        </span>
      </div>
    );
  }

  const anyFromParent = !!status.defines.mcpJsonSources?.some((s) => s.inParent);
  const trustTarget = status.folder;

  const onTrust = async () => {
    setBusy(true);
    setTrustError(null);
    try {
      await trustFolder(trustTarget);
    } catch (err) {
      setTrustError({ path: trustTarget, message: errorMessage(err, "Failed to trust folder") });
    } finally {
      setBusy(false);
    }
    const now = latest.current;
    if (now.wanted) load(now.path, now.codeExecution);
  };

  return (
    <div
      data-testid="repo-config-notice"
      role="note"
      style={{
        display: "flex",
        gap: 8,
        alignItems: "flex-start",
        padding: "8px 10px",
        margin: "8px 0",
        borderRadius: 6,
        fontSize: 12,
        lineHeight: 1.45,
        background: "var(--warning-bg)",
        border: "1px solid var(--warning)",
        color: "var(--text)",
      }}
    >
      <ShieldAlert size={14} style={{ color: "var(--warning)", flexShrink: 0, marginTop: 2 }} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div>
          {anyFromParent ? "This folder (or a parent folder) defines" : "This folder’s own Claude config defines"} {describeDefines(status.defines)}. Callboard
          won&apos;t {withheldPhrase(status.defines)} because {reasonText}.
          {(status.defines.envFallbackKeys?.length ?? 0) > 0 &&
            ` Because that file can't be read, Callboard holds ${status.defines.envFallbackKeys!.join(", ")} at their usual values in this chat.`}
          {(status.defines.mcpJsonUnreadable?.length ?? 0) > 0 && " No MCP servers from config files (including your own) will start in this chat."}
          {user ? (
            userAny && (
              <>
                {" "}
                Your own <code>{userDir}</code> {describeUserHooks(user)} are off for this chat too.
              </>
            )
          ) : (
            <>
              {" "}
              Your own <code>~/.claude</code> hooks are off for this chat too.
            </>
          )}
          {nextMessage}
        </div>
        {reason === "untrusted-folder" && (
          <div style={{ marginTop: 6, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <button
              type="button"
              onClick={onTrust}
              disabled={busy}
              style={{
                minHeight: 32,
                padding: "4px 12px",
                borderRadius: 4,
                fontSize: 12,
                border: "1px solid var(--border)",
                background: "var(--bg-secondary)",
                color: "var(--text)",
                cursor: busy ? "default" : "pointer",
              }}
            >
              {busy ? "Trusting…" : "Trust this folder"}
            </button>
            <span style={{ color: "var(--text-muted)" }}>
              Trust only a repository whose hooks you would run yourself.
              {anyFromParent && " Trusting it also lets the parent folder's .mcp.json servers run here."}
              {inDialog && " Trust is saved right away, whether or not you save this dialog."}
            </span>
          </div>
        )}
        {trustError && trustError.path === trustTarget && (
          <div role="alert" style={{ color: "var(--danger)", marginTop: 4 }}>
            {trustError.message}
          </div>
        )}
      </div>
    </div>
  );
}
