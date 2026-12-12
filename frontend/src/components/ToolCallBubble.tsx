import { parseUiToolResult } from "./uiToolResult";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RotateCw, ChevronRight, ChevronDown } from "lucide-react";
import type { ParsedMessage } from "../api";
import { parseTodoItems, TodoList, MessageMetadata, ToolSourceBadge, ImageThumbnails } from "./MessageBubble";
import { getToolSummary, getToolDisplayName, getToolIntent } from "./toolFormatting";
import MediaRenderer from "./MediaRenderer";
import CanvasRenderer from "./CanvasRenderer";
import ArtifactRenderer from "./ArtifactRenderer";
import JsonContentView from "./JsonContentView";
import QuestionsCard from "./QuestionsCard";
import BackgroundTailPanel from "./BackgroundTailPanel";
import { bashCommandOf, looksDetachedWithRedirect } from "../utils/backgroundTasks";
import { parseAskedQuestions } from "./askUserQuestions";

interface ToolCallBubbleProps {
  toolUse: ParsedMessage;
  toolResult: ParsedMessage | null;
  isRunning: boolean;
  /**
   * The call launched a background task that has not reported back yet.
   *
   * Distinct from `isRunning`, and the two are never true together: a
   * backgrounded call *has* its result — a handle — so by every rule this
   * component otherwise uses it is finished. Only the work it started is not.
   */
  backgroundPending?: boolean;
  /**
   * The chat this call belongs to. With it, a background Bash call (or a
   * detached one that redirects to files) gets an "Output" row that tails what
   * it writes. A primitive, so memoisation still holds.
   */
  chatId?: string;
  /**
   * The chat this transcript is — always its real id, whatever the engine
   * (unlike `chatId`, which only a tail-capable engine gets). An artifact it
   * renders is held to this chat's live permissions; without it, the render
   * gets no storage.
   */
  ownerChatId?: string;
}

/** A detached launch reads "Live output" while its newest stream was written this recently. */
const RECENT_WRITE_MS = 2 * 60_000;

/** Below this, a running tool is just a fast tool and a timer is noise. */
const ELAPSED_VISIBLE_AFTER_MS = 5_000;

/**
 * How long a still-running tool call has been going, or null when it is not
 * running or has not been going long enough to be worth saying.
 *
 * Exists because a spinner alone cannot distinguish "working" from "wedged",
 * and some tool calls are genuinely opaque for minutes. OpenCode's `task`, on
 * the since-retired ACP harness, is the case that prompted it: the subagent ran
 * in a child session that the ACP protocol gave the client no window into —
 * OpenCode sent *no* update for it
 * between the call opening and its result, measured, so there is nothing to
 * stream no matter how the adapter is written. Two and a half minutes of one
 * collapsed row and a 12px spinner reads as a dead chat. A ticking clock is the
 * honest signal available: it says "still running, this long", which is exactly
 * what callboard knows.
 *
 * Timed from the tool call's own transcript timestamp rather than from mount,
 * so reloading the page mid-call shows the real age instead of restarting at
 * zero.
 */
function useRunningElapsed(isRunning: boolean, timestamp: string | undefined): string | null {
  const startedAt = useMemo(() => {
    const parsed = timestamp ? Date.parse(timestamp) : NaN;
    return Number.isFinite(parsed) ? parsed : null;
  }, [timestamp]);

  // Ticks only while the call is open, so a settled transcript costs no timers.
  // The first tick also refreshes a `now` that was captured at mount, which is
  // why nothing sets it eagerly here — the display can be at most one second
  // behind, and one second is not visible on a clock that counts in seconds.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!isRunning || startedAt === null) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [isRunning, startedAt]);

  if (!isRunning || startedAt === null) return null;
  const ms = now - startedAt;
  // A clock skewed backwards (the transcript is stamped server-side) would
  // otherwise render a negative age.
  if (ms < ELAPSED_VISIBLE_AFTER_MS) return null;
  return formatElapsed(ms);
}

/** `42s` under a minute, `1m 42s` above it. */
export function formatElapsed(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

function ToolCallBubble({ toolUse, toolResult, isRunning, backgroundPending = false, chatId, ownerChatId }: ToolCallBubbleProps) {
  const [inputExpanded, setInputExpanded] = useState(false);
  const [resultExpanded, setResultExpanded] = useState(false);
  const [tailExpanded, setTailExpanded] = useState(false);
  // Both kinds of "still going" get the clock and the spinner. For a background
  // task the age is measured from the launching call, which is the honest
  // number: that is when the work started, whatever the turn did afterwards.
  const stillWorking = isRunning || backgroundPending;
  const elapsed = useRunningElapsed(stillWorking, toolUse.timestamp);

  // Special case: an agent's running task list renders as TodoList. Matched by
  // tool name AND payload shape so every engine that has a list hits it (Claude:
  // TodoWrite, Codex: update_plan) — the same cross-provider parity
  // render_file and the canvas tools get below, for the same reason.
  const todoItems = useMemo(() => parseTodoItems(toolUse), [toolUse]);

  // Special case: AskUserQuestion renders as QuestionsCard — the questions,
  // the options and the answer, so the decision stays findable in the
  // transcript. Matched by tool name AND a `questions` array.
  const askedQuestions = useMemo(() => parseAskedQuestions(toolUse), [toolUse]);

  // Special case: render_file renders as MediaRenderer. Matched by bare tool
  // name so all providers hit it (Claude: mcp__callboard-tools__render_file,
  // Codex: callboard-tools__render_file, pi: render_file).
  const uiData = useMemo(() => parseUiToolResult(toolUse, toolResult), [toolUse, toolResult]);
  const renderFileData = uiData?.type === "render_file" ? uiData : null;

  // A call whose work outlives it: an engine background task, or a command that
  // detaches itself and writes to files. The server decides what it can tail.
  const engineTask = !!toolResult?.backgroundTaskId;
  // Parsed only when it can matter: a chat with a tail, and no engine task to go by.
  const detached = useMemo(
    () => !!chatId && !engineTask && toolUse.toolName === "Bash" && looksDetachedWithRedirect(bashCommandOf(toolUse)),
    [chatId, engineTask, toolUse],
  );
  const hasTail = !!chatId && toolUse.toolName === "Bash" && !!toolUse.toolUseId && (engineTask || detached);
  // An engine task says when it is done. A self-detached command has no such
  // signal, so it is polled for as long as the panel stays open.
  const tailLive = engineTask ? backgroundPending : detached;
  // A detached launch has no "finished" signal, so it is only called live
  // while something is still being written: the newest stream the panel has
  // seen changed within the last couple of minutes.
  const [recentWrite, setRecentWrite] = useState(false);
  const recentTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onLatestWrite = useCallback((mtimeMs: number | null) => {
    if (recentTimer.current) clearTimeout(recentTimer.current);
    recentTimer.current = null;
    const left = mtimeMs === null ? 0 : mtimeMs + RECENT_WRITE_MS - Date.now();
    setRecentWrite(left > 0);
    if (left > 0) recentTimer.current = setTimeout(() => setRecentWrite(false), left + 50);
  }, []);
  useEffect(
    () => () => {
      if (recentTimer.current) clearTimeout(recentTimer.current);
    },
    [],
  );
  const showsLive = engineTask ? backgroundPending : recentWrite;
  const canvasData = uiData?.type === "render_canvas" ? uiData : null;
  const artifactData = uiData?.type === "render_artifact" ? uiData : null;

  // A shell call that says why it runs leads with the reason; the command
  // moves to a quiet second line. Without one the header is the summary.
  const { intent, summary } = useMemo(() => {
    const name = toolUse.toolName || "unknown";
    const intent = getToolIntent(name, toolUse.content);
    return { intent, summary: intent ? null : getToolSummary(name, toolUse.content) };
  }, [toolUse.toolName, toolUse.content]);
  const toggleInput = () => setInputExpanded((v) => !v);

  if (todoItems) {
    return <TodoList items={todoItems} />;
  }

  if (askedQuestions) {
    return <QuestionsCard questions={askedQuestions} toolUse={toolUse} toolResult={toolResult} isRunning={isRunning} />;
  }

  if (renderFileData) {
    return <MediaRenderer data={renderFileData} />;
  }

  if (canvasData) {
    return <CanvasRenderer data={canvasData} />;
  }

  if (artifactData) {
    return <ArtifactRenderer data={artifactData} owner={{ kind: "chat", chatId: ownerChatId }} />;
  }

  const toolName = toolUse.toolName || "unknown";
  const displayName = toolUse.toolName ? getToolDisplayName(toolUse.toolName) : "unknown";

  return (
    <div style={{ margin: "4px 0" }}>
      <div
        style={{
          borderLeft: "2px solid var(--accent)",
        }}
      >
        {/* Header row: tool name + summary + status */}
        <div
          onClick={toggleInput}
          style={{
            padding: intent?.detail ? "6px 12px 2px" : "6px 12px",
            fontSize: 13,
            color: "var(--text-muted)",
            cursor: "pointer",
            display: "flex",
            alignItems: "center",
            gap: 6,
          }}
        >
          <span style={{ flexShrink: 0, display: "flex", alignItems: "center" }}>
            {inputExpanded ? <ChevronDown size={12} style={{ opacity: 0.5 }} /> : <ChevronRight size={12} style={{ opacity: 0.5 }} />}
          </span>
          <span style={{ fontWeight: 500, flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={toolName}>
            {displayName}
            {intent ? (
              <>
                {" - "}
                <span style={{ color: "var(--text)" }} title={intent.description} data-testid="tool-intent">
                  {intent.description}
                </span>
              </>
            ) : (
              summary
            )}
            <ToolSourceBadge toolSource={toolUse.toolSource} />
          </span>
          {backgroundPending && (
            <span
              title="Started in the background — this chat stays open until it reports back"
              style={{
                flexShrink: 0,
                fontSize: 10,
                fontWeight: 600,
                letterSpacing: 0.3,
                textTransform: "uppercase",
                padding: "1px 6px",
                borderRadius: 999,
                color: "var(--warning)",
                border: "1px solid var(--warning)",
              }}
            >
              background
            </span>
          )}
          {elapsed && (
            <span
              style={{ flexShrink: 0, fontSize: 11, opacity: 0.7, fontVariantNumeric: "tabular-nums" }}
              title={backgroundPending ? "How long this background task has been running" : "How long this tool call has been running"}
            >
              {elapsed}
            </span>
          )}
          {stillWorking && (
            <RotateCw
              size={12}
              style={{
                flexShrink: 0,
                color: "var(--accent-text)",
                animation: "spin 1s linear infinite",
              }}
            />
          )}
        </div>

        {/* Second header line: the command behind the description. Part of the
            header, so it toggles the input too. Indented past the chevron
            (12px padding + 12px icon + 6px gap) to sit under the tool name. */}
        {intent?.detail && (
          <div
            onClick={toggleInput}
            title={intent.detailFull ?? undefined}
            data-testid="tool-intent-command"
            style={{
              padding: "0 12px 6px 30px",
              fontFamily: "var(--font-mono)",
              fontSize: 11.5,
              color: "var(--text-muted)",
              cursor: "pointer",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            $ {intent.detail}
          </div>
        )}

        {/* Expandable: tool input JSON */}
        {inputExpanded && (
          <JsonContentView
            content={toolUse.content}
            preStyle={{
              padding: "6px 12px",
              whiteSpace: "pre-wrap",
              wordBreak: "break-word",
              fontSize: 12,
              color: "var(--text-muted)",
              borderTop: "1px solid var(--border)",
              margin: 0,
              background: "transparent",
            }}
          />
        )}

        {/* Live output of a background task — polled only while open */}
        {hasTail && chatId && toolUse.toolUseId && (
          <div style={{ padding: "0 12px", fontSize: 12, color: "var(--text-muted)", borderTop: "1px dashed var(--border)" }}>
            <div
              role="button"
              tabIndex={0}
              aria-expanded={tailExpanded}
              onClick={(e) => {
                e.stopPropagation();
                setTailExpanded(!tailExpanded);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  setTailExpanded(!tailExpanded);
                }
              }}
              style={{ display: "flex", alignItems: "center", gap: 6, minHeight: 32, cursor: "pointer" }}
            >
              <span style={{ flexShrink: 0, display: "flex", alignItems: "center" }}>
                {tailExpanded ? <ChevronDown size={11} style={{ opacity: 0.5 }} /> : <ChevronRight size={11} style={{ opacity: 0.5 }} />}
              </span>
              <span style={{ fontStyle: "italic" }}>{showsLive ? "Live output" : "Output"}</span>
            </div>
            {tailExpanded && <BackgroundTailPanel chatId={chatId} toolUseId={toolUse.toolUseId} live={tailLive} onLatestWrite={onLatestWrite} />}
          </div>
        )}

        {/* Tool result section */}
        {toolResult && (
          <div
            onClick={(e) => {
              e.stopPropagation();
              setResultExpanded(!resultExpanded);
            }}
            style={{
              padding: "4px 12px 4px 12px",
              fontSize: 12,
              color: "var(--text-muted)",
              cursor: "pointer",
              borderTop: "1px dashed var(--border)",
              display: "flex",
              flexDirection: "column",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <span style={{ flexShrink: 0, display: "flex", alignItems: "center" }}>
                {resultExpanded ? <ChevronDown size={11} style={{ opacity: 0.5 }} /> : <ChevronRight size={11} style={{ opacity: 0.5 }} />}
              </span>
              <span style={{ fontStyle: "italic" }}>Result</span>
            </div>
            {resultExpanded && (
              <JsonContentView
                content={toolResult.content}
                preStyle={{
                  marginTop: 4,
                  whiteSpace: "pre-wrap",
                  wordBreak: "break-word",
                  fontSize: 12,
                  maxHeight: 300,
                  overflow: "auto",
                }}
              />
            )}
          </div>
        )}

        {/* Images the tool returned (e.g. Read on an image file) — always visible */}
        {toolResult?.imageIds && toolResult.imageIds.length > 0 && (
          <div style={{ padding: "0 12px 8px 12px" }}>
            <ImageThumbnails imageIds={toolResult.imageIds} />
          </div>
        )}
      </div>

      {/* Metadata: timestamp, model, expandable details */}
      <MessageMetadata message={toolResult || toolUse} align="left" />
    </div>
  );
}

// Memoized for the same reason as MessageBubble: Chat passes only stable
// message references and primitives, so unchanged calls skip re-rendering.
export default memo(ToolCallBubble);
