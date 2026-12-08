import { memo, useId, useState, useMemo, useEffect, useRef, type CSSProperties, type ReactNode } from "react";
import { Check, ClipboardType, Copy, CornerDownLeft, FileText, GitFork, RotateCw, Square, Star } from "lucide-react";
import type { ChatTreeNode, ForkProvider, ParsedMessage } from "../api";
import type { ChatRewriteAction } from "../utils/chatRewrite";
import { parseTaskList, splitAttachmentBlocks, type AttachedFile, type TaskListItem } from "shared/types/index.js";
import MarkdownRenderer from "./MarkdownRenderer";
import CopyButton from "./CopyButton";
import ForkPointMarker from "./ForkPointMarker";
import ReadAloudButton from "./ReadAloudButton";
import JsonContentView from "./JsonContentView";
import { useCopy } from "../hooks/useCopy";
import { useRelativeTime } from "../hooks/useRelativeTime";
import { copyToClipboard } from "../utils/clipboard";
import { markdownToHtml } from "../utils/markdownToHtml";
import { formatBytes } from "../utils/formatBytes";
import { getToolSummary, getToolDisplayName } from "./toolFormatting";
import ImageLightbox, { type LightboxItem } from "./gallery/ImageLightbox";
import { useGalleryItem } from "./gallery/ChatGallery";
import { CALLBOARD_NOTICE_SUBTYPE } from "shared/types/rideAlong.js";
import { isSyntheticApiError, linkifyErrorText } from "../utils/providerErrors";
import { formatProviderError } from "shared/types/providerError.js";

/**
 * The task list this message carries, or null when it is an ordinary tool call.
 *
 * Every engine with a list concept goes through here — see
 * `shared/types/taskList.ts` for the four wrapper keys and why the match is on
 * the tool name plus the payload shape rather than on either alone.
 */
export function parseTodoItems(message: Pick<ParsedMessage, "type" | "toolName" | "content">): TaskListItem[] | null {
  if (message.type !== "tool_use") return null;
  return parseTaskList(message.toolName, message.content);
}

/**
 * Box and type of a message bubble, before its background and border. Shared
 * with the optimistic in-flight bubble (InFlightBubbles) so the two stay the
 * same shape and the swap to the persisted message does not reflow.
 */
export const BUBBLE_BASE_STYLE: CSSProperties = {
  maxWidth: "92%",
  padding: "10px 14px",
  borderRadius: "var(--radius)",
  fontSize: 14,
  lineHeight: 1.5,
  wordBreak: "break-word",
};

// 16 distinct team colors that work well in dark mode
export const TEAM_COLORS = [
  "#ef4444", // Red
  "#f97316", // Orange
  "#eab308", // Yellow
  "#22c55e", // Green
  "#14b8a6", // Teal
  "#06b6d4", // Cyan
  "#3b82f6", // Blue
  "#6366f1", // Indigo
  "#8b5cf6", // Violet
  "#a855f7", // Purple
  "#d946ef", // Fuchsia
  "#ec4899", // Pink
  "#f43f5e", // Rose
  "#78716c", // Stone
  "#84cc16", // Lime
  "#0ea5e9", // Sky
] as const;

// Small pill marking tools executed on the provider's own servers rather than
// by the local agent process. Renders nothing for local tools so call sites can
// include it unconditionally.
//
// No harness callboard ships today emits `toolSource: "openrouter_server"` — the
// only one that did was the removed OpenRouter harness. The renderer stays
// because the wire field does (`shared/types/stream.ts` is a published
// interface, and fields are never removed): a new bundle talking to an older
// daemon still receives the value, and dropping the badge would silently
// mislabel those calls as local.
export function ToolSourceBadge({ toolSource }: { toolSource?: ParsedMessage["toolSource"] }) {
  if (toolSource !== "openrouter_server") return null;
  return (
    <span
      title="Executed on the provider's servers"
      style={{
        marginLeft: 6,
        padding: "1px 6px",
        borderRadius: 9999,
        fontSize: 10,
        fontWeight: 600,
        letterSpacing: 0.5,
        textTransform: "uppercase",
        verticalAlign: "middle",
        color: "var(--badge-info)",
        background: "var(--badge-info-bg)",
        flexShrink: 0,
      }}
    >
      Server
    </span>
  );
}

// Tool-call formatting (summaries, display names) lives in toolFormatting.ts —
// it handles every provider naming convention callboard sees (Claude Code,
// Codex, pi). Re-exported here for existing import sites.
export { getToolSummary };

const StatusIcon = ({ status }: { status: string }) => {
  switch (status) {
    case "completed":
      return <Check size={14} style={{ color: "var(--status-active)" }} />;
    case "in_progress":
      return <RotateCw size={14} style={{ color: "var(--accent-text)" }} />;
    case "pending":
    default:
      return <Square size={14} style={{ color: "var(--text-muted)" }} />;
  }
};

/**
 * A provider/API failure, rendered as a hard error block — unlike boundary
 * markers, the user needs to actually read this one. Shared by pi/Codex
 * `session_error` rows and Claude Code's `<synthetic>` API-error lines, so the
 * three engines show the same failure the same way.
 */
function ProviderErrorBlock({ content }: { content: string }) {
  const parts = useMemo(() => linkifyErrorText(content), [content]);
  return (
    <div
      data-testid="provider-error"
      style={{
        margin: "12px 0",
        padding: "10px 14px",
        background: "var(--danger-bg)",
        border: "1px solid var(--danger-border)",
        borderRadius: 8,
        fontSize: 13,
        color: "var(--danger)",
        wordBreak: "break-word",
      }}
    >
      <div style={{ fontWeight: 600, marginBottom: 4 }}>⚠ Model provider error</div>
      <div style={{ whiteSpace: "pre-wrap" }}>
        {parts.map((part, i) =>
          part.href ? (
            <a key={i} href={part.href} target="_blank" rel="noopener noreferrer" style={{ color: "var(--danger)", textDecoration: "underline" }}>
              {part.text}
            </a>
          ) : (
            part.text
          ),
        )}
      </div>
    </div>
  );
}

/**
 * The message-level copy affordance in hover slot 0, revealed on
 * `.msg-bubble:hover`. A click copies the raw markdown straight away, as it
 * always has; for a bubble that renders as markdown it also opens a menu
 * offering "Copy formatted", which writes HTML alongside the markdown so pasting
 * into Slack or a doc keeps the bold, lists, links and code blocks.
 *
 * Without `formatted` (a built-in command, shown literally) it is a plain
 * `.copy-btn`, no menu.
 */
function MessageCopyButton({ text, formatted = true }: { text: string; formatted?: boolean }) {
  if (!formatted) {
    return <CopyButton text={text} title="Copy message" className="copy-btn" style={{ position: "absolute", top: 6, right: slotRight(0) }} />;
  }
  return <MessageCopyMenu text={text} />;
}

function MessageCopyMenu({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const [rawCopied, copyRaw] = useCopy();
  const [richCopied, copyRich] = useCopy();
  const wrapRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const formattedRef = useRef<HTMLButtonElement>(null);
  // Set by a successful "Copy formatted": the menu stays up showing "Copied
  // formatted", then closes when that feedback clears. Any other close drops
  // it, so a menu the user has closed and reopened is left alone.
  const closeWhenRichClears = useRef(false);

  useEffect(() => {
    if (richCopied === null && closeWhenRichClears.current) setOpen(false);
  }, [richCopied]);

  // Same dismissal as ForkButton, plus Escape from anywhere — the menu is
  // opened by a copy, so focus may never have entered it.
  useEffect(() => {
    if (!open) {
      closeWhenRichClears.current = false;
      return;
    }
    // Raw is already on the clipboard, so the useful next keypress is "formatted".
    formattedRef.current?.focus();
    const onDocClick = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const onMenuKeyDown = (e: React.KeyboardEvent) => {
    const items = [...(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    const index = items.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      items[(index + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
    } else if (e.key === "Tab") {
      setOpen(false);
    }
  };

  const copied = rawCopied !== null || richCopied !== null;

  return (
    // Like `.fork-affordance`: the hover-reveal class sits on this wrapper, a
    // DIRECT child of .msg-bubble, and `is-open` holds it visible while the
    // menu is up.
    <div ref={wrapRef} className={`copy-affordance${open ? " is-open" : ""}`} style={{ position: "absolute", top: 6, right: slotRight(0), zIndex: 2 }}>
      <button
        ref={triggerRef}
        onClick={(e) => {
          e.stopPropagation();
          void copyRaw(text);
          setOpen((v) => !v);
        }}
        title="Copy message"
        aria-label="Copy message"
        aria-haspopup="menu"
        aria-expanded={open}
        style={{
          padding: 4,
          background: "var(--surface)",
          border: "1px solid var(--border)",
          borderRadius: 6,
          cursor: "pointer",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {copied ? <Check size={14} style={{ color: "var(--success)" }} /> : <Copy size={14} style={{ color: "var(--text-muted)" }} />}
      </button>

      {open && (
        <div
          ref={menuRef}
          role="menu"
          aria-label="Copy options"
          onKeyDown={onMenuKeyDown}
          style={{
            position: "absolute",
            top: "calc(100% + 4px)",
            right: 0,
            minWidth: 210,
            background: "var(--surface)",
            border: "1px solid var(--border)",
            borderRadius: 8,
            boxShadow: "var(--shadow-md)",
            overflow: "hidden",
          }}
        >
          <button
            role="menuitem"
            tabIndex={-1}
            className="fork-point-menu-item"
            title="Copy the raw markdown"
            onClick={(e) => {
              e.stopPropagation();
              setOpen(false);
              void copyRaw(text);
            }}
            style={copyMenuItemStyle}
          >
            {rawCopied !== null ? <Check size={14} style={{ color: "var(--success)" }} /> : <Copy size={14} style={{ color: "var(--text-muted)" }} />}
            {rawCopied !== null ? "Copied raw" : "Copy raw"}
          </button>
          <button
            ref={formattedRef}
            role="menuitem"
            tabIndex={-1}
            className="fork-point-menu-item"
            title="Copy with formatting, for Slack, docs, email"
            onClick={(e) => {
              e.stopPropagation();
              // Rendered here, synchronously, so the clipboard write still runs
              // inside the click — Safari refuses one outside a user gesture.
              // The menu stays open either way: on success to show "Copied
              // formatted" (it may hang outside the bubble, where the button's
              // check is out of sight), on failure so raw can be picked instead.
              void copyRich(text, markdownToHtml(text)).then((ok) => {
                if (ok && menuRef.current) closeWhenRichClears.current = true;
              });
            }}
            style={copyMenuItemStyle}
          >
            {richCopied !== null ? <Check size={14} style={{ color: "var(--success)" }} /> : <ClipboardType size={14} style={{ color: "var(--text-muted)" }} />}
            {richCopied !== null ? "Copied formatted" : "Copy formatted"}
            <span style={{ marginLeft: "auto", paddingLeft: 12, fontSize: 11, color: "var(--text-muted)" }}>Slack, docs, email</span>
          </button>
        </div>
      )}
    </div>
  );
}

/** A row in the copy menu. Background is left to `.fork-point-menu-item` so its :hover / :focus-visible rules apply. */
const copyMenuItemStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  width: "100%",
  textAlign: "left",
  padding: "7px 10px",
  border: "none",
  color: "var(--text)",
  fontSize: 13,
  cursor: "pointer",
  whiteSpace: "nowrap",
};

/** The harnesses a conversation can be forked into, in menu order. */
const FORK_TARGETS: { kind: ForkProvider; label: string }[] = [
  { kind: "claude-code", label: "Claude Code" },
  { kind: "codex", label: "Codex" },
  { kind: "pi", label: "pi" },
];

/** The in-place actions, in menu order. Each makes a new chat that takes this one's place. */
const REWRITE_ACTIONS: { action: ChatRewriteAction; label: string; title: string }[] = [
  { action: "continue", label: "Continue from here", title: "Replace this chat with one that ends at this message; the original is kept as its child" },
  { action: "compress-before", label: "Compress earlier messages", title: "Summarise everything before this message; the original is kept as a child" },
  { action: "compress-after", label: "Compress later messages", title: "Summarise everything after this message; the original is kept as a child" },
];

/**
 * Fork affordance: opens a menu to fork (here, or into another harness) or to
 * rewrite this chat in place from this message.
 *
 * The menu has two sections:
 *
 * - "This chat" comes first and is always shown, because "Fork here" — the
 *   same-harness fork, and the menu's first item — is always on offer. It is
 *   the higher-fidelity path: the backend copies the native session log rather
 *   than replaying a flattened transcript. After it come "Rerun from here" and
 *   the rewrite actions, each only when the caller passes `onRerun` /
 *   `onRewrite`: unlike a fork, which adds a branch beside this chat, those
 *   replace the open chat in the sidebar, so the caller decides when they are
 *   on offer.
 * - "Continue in" lists the other harnesses to hand the conversation off to.
 */
function ForkButton({
  onFork,
  currentProvider,
  onRewrite,
  onRerun,
  right,
}: {
  right: number;
  onFork: (provider?: ForkProvider) => void;
  currentProvider: ForkProvider;
  onRewrite?: (action: ChatRewriteAction) => void;
  onRerun?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  // Dismiss on any outside click. Without this the menu survives scrolling
  // away from the message it belongs to and floats over unrelated bubbles.
  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, [open]);

  const choose = (provider?: ForkProvider) => {
    setOpen(false);
    onFork(provider);
  };

  return (
    // The hover-reveal class lives on this wrapper, not the button: index.css
    // matches it as a DIRECT child of .msg-bubble, and the button sits one
    // level deeper now that it shares a positioning context with the menu.
    // `is-open` keeps the affordance visible while the menu is open, so the
    // menu doesn't vanish when the pointer leaves the bubble to reach it.
    <div ref={wrapRef} className={`fork-affordance${open ? " is-open" : ""}`} style={{ position: "absolute", top: 6, right, zIndex: 2 }}>
      <button
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        title="Fork conversation from here"
        style={{
          padding: 4,
          background: "var(--surface)",
          border: "1px solid var(--border)",
          borderRadius: 6,
          cursor: "pointer",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <GitFork size={14} style={{ color: "var(--text-muted)" }} />
      </button>

      {open && (
        <div
          style={{
            position: "absolute",
            top: "calc(100% + 4px)",
            right: 0,
            minWidth: 210,
            background: "var(--surface)",
            border: "1px solid var(--border)",
            borderRadius: 8,
            boxShadow: "var(--shadow-md)",
            overflow: "hidden",
          }}
        >
          <div style={forkMenuHeaderStyle}>This chat</div>
          <button title={FORK_HERE_TITLE} onClick={() => choose()} style={forkMenuItemStyle}>
            Fork here
          </button>
          {onRerun && (
            <button
              title={RERUN_TITLE}
              onClick={() => {
                setOpen(false);
                onRerun();
              }}
              style={forkMenuItemStyle}
            >
              Rerun from here
            </button>
          )}
          {onRewrite &&
            REWRITE_ACTIONS.map((a) => (
              <button
                key={a.action}
                title={a.title}
                onClick={() => {
                  setOpen(false);
                  onRewrite(a.action);
                }}
                style={forkMenuItemStyle}
              >
                {a.label}
              </button>
            ))}
          <div style={{ height: 1, background: "var(--border)" }} />
          <div style={forkMenuHeaderStyle}>Continue in</div>
          {FORK_TARGETS.filter((t) => t.kind !== currentProvider).map((t) => (
            <button key={t.kind} onClick={() => choose(t.kind)} style={forkMenuItemStyle}>
              {t.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Hover-action geometry: the first sits 6px in from the bubble's right edge, then one every 30px (24px button + 6px gap). */
const HOVER_ACTION_EDGE = 6;
const HOVER_ACTION_PITCH = 30;

/** `right` offset of the hover action in slot `slot` (0 = the corner). */
function slotRight(slot: number): number {
  return HOVER_ACTION_EDGE + slot * HOVER_ACTION_PITCH;
}

const FORK_HERE_TITLE = "Branch a new chat from this message beside this one; this chat is unchanged";

const RERUN_TITLE = "Send this prompt again (for a reply, the prompt it answers) in a new chat that takes this one's place; the original is kept as its child";

/**
 * Star toggle, revealed on hover like copy and fork. A starred message also
 * gets a mark below the bubble (see {@link StarredIndicator}), so this one can
 * keep the hover contract without hiding the state.
 */
function StarButton({ starred, onToggle, right }: { starred: boolean; onToggle: () => void; right: number }) {
  return (
    <button
      className="star-affordance"
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
      title={starred ? "Unstar message" : "Star message"}
      aria-label={starred ? "Unstar message" : "Star message"}
      aria-pressed={starred}
      style={{
        position: "absolute",
        top: 6,
        right,
        zIndex: 2,
        padding: 4,
        background: "var(--surface)",
        border: "1px solid var(--border)",
        borderRadius: 6,
        cursor: "pointer",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <Star size={14} fill={starred ? "currentColor" : "none"} style={{ color: starred ? "var(--warning)" : "var(--text-muted)" }} />
    </button>
  );
}

/**
 * The always-visible mark on a starred message. Not a control: unstarring is
 * the toggle's job, which says "Unstar message" and carries `aria-pressed`, and
 * a second, glyph-sized tap target that unstars with no undo would be one a
 * thumb hits by accident. Hidden from assistive tech for the same reason — the
 * toggle already announces the state.
 */
function StarredIndicator() {
  return (
    <span title="Starred" aria-hidden="true" data-testid="starred-indicator" style={{ marginRight: 4, color: "var(--warning)", verticalAlign: "-1px" }}>
      <Star size={10} fill="currentColor" />
    </span>
  );
}

const forkMenuItemStyle: CSSProperties = {
  display: "block",
  width: "100%",
  textAlign: "left",
  padding: "7px 10px",
  background: "transparent",
  border: "none",
  color: "var(--text)",
  fontSize: 13,
  cursor: "pointer",
};

const forkMenuHeaderStyle: CSSProperties = {
  padding: "6px 10px 2px",
  fontSize: 10,
  textTransform: "uppercase",
  letterSpacing: 0.4,
  color: "var(--text-muted)",
};

export function TodoList({ items }: { items: TaskListItem[] }) {
  const completedCount = items.filter((t) => t.status === "completed").length;
  const total = items.length;
  const progressPct = total > 0 ? (completedCount / total) * 100 : 0;

  return (
    <div
      style={{
        margin: "6px 0",
        border: "1px solid var(--border)",
        borderRadius: 10,
        overflow: "hidden",
        background: "var(--assistant-bg)",
        maxWidth: "92%",
      }}
    >
      <div
        style={{
          padding: "10px 14px 8px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          borderBottom: "1px solid var(--border)",
        }}
      >
        <span style={{ fontWeight: 600, fontSize: 14 }}>Tasks</span>
        {/* An empty list is the agent clearing its plan (a TodoWrite with no
            todos, say — or the retired ACP harness's `plan_removed`), not a list that failed to load. It
            has to render, and say so: this bubble is the newest thing in the
            transcript, and falling back to nothing would leave the previous
            list on screen as the agent's current plan. */}
        <span style={{ fontSize: 12, color: "var(--text-muted)" }}>{total === 0 ? "cleared" : `${completedCount}/${total} done`}</span>
      </div>

      <div
        style={{
          height: 3,
          background: "var(--border)",
        }}
      >
        <div
          style={{
            height: "100%",
            width: `${progressPct}%`,
            background: "var(--accent)",
            borderRadius: 2,
            transition: "width 0.3s ease",
          }}
        />
      </div>

      <div style={{ padding: "6px 0" }}>
        {items.map((item, i) => (
          <div
            key={i}
            style={{
              display: "flex",
              alignItems: "flex-start",
              gap: 8,
              padding: "5px 14px",
              fontSize: 13,
              lineHeight: 1.4,
              opacity: item.status === "completed" ? 0.65 : 1,
            }}
          >
            <span style={{ flexShrink: 0, lineHeight: "18px", display: "flex", alignItems: "center" }}>
              <StatusIcon status={item.status} />
            </span>
            <span
              style={{
                textDecoration: item.status === "completed" ? "line-through" : "none",
                color: item.status === "in_progress" ? "var(--accent)" : undefined,
                fontWeight: item.status === "in_progress" ? 500 : 400,
              }}
            >
              {item.content}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * A message's (or tool result's) attached images. Inside a chat each one is
 * part of the chat-wide gallery, so the viewer swipes across messages; with no
 * `ChatGalleryProvider` above, they open a viewer of just this message's images.
 */
export function ImageThumbnails({ imageIds }: { imageIds: string[] }) {
  const [openIndex, setOpenIndex] = useState<number | null>(null);
  const items = useMemo(() => imageIds.map((id) => ({ src: `/api/images/${id}`, alt: "Attached image" })), [imageIds]);

  return (
    <>
      {openIndex !== null && <ImageLightbox items={items} startIndex={openIndex} onClose={() => setOpenIndex(null)} />}
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: 6,
          marginTop: 8,
        }}
      >
        {items.map((item, i) => (
          <ImageThumbnail
            key={imageIds[i]}
            item={item}
            label={imageIds.length > 1 ? `Open image ${i + 1} of ${imageIds.length}` : "Open image"}
            onOpenLocal={() => setOpenIndex(i)}
          />
        ))}
      </div>
    </>
  );
}

function ImageThumbnail({ item, label, onOpenLocal }: { item: LightboxItem; label: string; onOpenLocal: () => void }) {
  const ref = useRef<HTMLButtonElement>(null);
  const openInGallery = useGalleryItem(ref, item);
  return (
    <button
      ref={ref}
      type="button"
      onClick={openInGallery ? () => openInGallery() : onOpenLocal}
      aria-label={label}
      style={{ padding: 0, border: "none", background: "none", borderRadius: 8, cursor: "zoom-in", lineHeight: 0 }}
    >
      <img
        src={item.src}
        alt={item.alt}
        style={{
          maxHeight: 200,
          maxWidth: 300,
          borderRadius: 8,
          objectFit: "cover",
          border: "1px solid var(--border)",
        }}
      />
    </button>
  );
}

/**
 * Non-image files attached to a user message. Each links to its stored copy;
 * the tooltip says whether the agent got the contents or only the path.
 * `files` from the in-flight bubble have only a name.
 */
export function AttachedFileChips({ files }: { files: (Partial<AttachedFile> & { name: string })[] }) {
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
      {files.map((file, i) => {
        const title = file.path
          ? `${file.path}\n${file.inline ? "Contents included in the message" : "Referenced by path; the agent reads it if needed"}`
          : file.name;
        const chip = (
          <>
            <FileText size={14} style={{ flexShrink: 0 }} />
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{file.name}</span>
            {file.size !== undefined && <span style={{ color: "var(--text-muted)", flexShrink: 0 }}>{formatBytes(file.size)}</span>}
          </>
        );
        const style: CSSProperties = {
          display: "inline-flex",
          alignItems: "center",
          gap: 6,
          maxWidth: 280,
          padding: "4px 8px",
          borderRadius: 6,
          border: "1px solid var(--border)",
          background: "var(--surface)",
          color: "var(--text)",
          fontSize: 12,
          textDecoration: "none",
        };
        return file.id ? (
          <a key={`${file.id}-${i}`} href={`/api/images/${encodeURIComponent(file.id)}`} download={file.name} title={title} style={style}>
            {chip}
          </a>
        ) : (
          <span key={`${file.name}-${i}`} title={title} style={style}>
            {chip}
          </span>
        );
      })}
    </div>
  );
}

interface Props {
  message: ParsedMessage;
  teamColorMap?: Map<string, number>;
  /**
   * When set (and the message has a timestamp), shows a hover button that
   * forks the conversation at this message. Called with the message's
   * timestamp, plus no provider to fork within the current harness or a
   * target harness to hand the conversation over to another engine.
   *
   * Takes the timestamp rather than closing over it so the parent can pass one
   * stable callback to every bubble — a per-message closure would defeat the
   * memo below.
   */
  onFork?: (timestamp: string, provider?: ForkProvider) => void;
  /** The harness this chat runs on — omitted from the "continue in" choices. */
  forkCurrentProvider?: ForkProvider;
  /**
   * When set alongside `onFork`, the fork menu also offers the in-place
   * actions (continue from here, compress earlier/later). Called with the
   * message's timestamp; stable for the same reason as `onFork`.
   */
  onRewrite?: (timestamp: string, action: ChatRewriteAction) => void;
  /**
   * When set alongside `onFork`, the bubble's fork menu offers Rerun, called
   * with the message's timestamp and role. Stable for the same reason as
   * `onFork`.
   */
  onRerun?: (timestamp: string, role: ParsedMessage["role"]) => void;
  /**
   * Forks of this chat that branched off at this message, shown as a chip
   * under the bubble. Must be identity-stable between renders (see the memo).
   */
  forks?: ChatTreeNode[];
  /**
   * The message's star key (utils/starredMessages.ts). With `onToggleStar`,
   * shows the star toggle; absent for messages that cannot be starred.
   */
  starKey?: string;
  starred?: boolean;
  /** Called with the key and the new state. Stable for the same reason as `onFork`. */
  onToggleStar?: (key: string, starred: boolean) => void;
  /**
   * In an aside's transcript: shows "Insert into main chat" under the reply,
   * called with the message (the page quotes it into the main chat's tray).
   * Returns whether it was added (false: already there). Stable for the same
   * reason as `onFork`.
   */
  onInsertIntoMain?: (message: ParsedMessage) => boolean;
  /**
   * Read aloud: with this set, a text bubble's hover row gets a speaker that
   * reads the message aloud, `aria-disabled` with `reason` as its tooltip
   * when `available` is false. Absent (system-info not loaded yet) = no
   * speaker. Must be identity-stable between renders (see the memo).
   */
  readAloud?: { available: boolean; reason?: string };
}

/** "Insert into main chat", with a moment of "Inserted" after a click. */
function InsertIntoMainButton({ onInsert, align }: { onInsert: () => boolean; align: "left" | "right" }) {
  const [state, setState] = useState<"idle" | "inserted" | "already">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const timer = setTimeout(() => setState("idle"), 2000);
    return () => clearTimeout(timer);
  }, [state]);
  return (
    <button
      type="button"
      onClick={() => setState(onInsert() ? "inserted" : "already")}
      title="Quote this reply in the main chat's composer"
      style={{
        alignSelf: align === "right" ? "flex-end" : "flex-start",
        display: "inline-flex",
        alignItems: "center",
        gap: 4,
        marginTop: 4,
        fontSize: 11,
        fontWeight: 500,
        padding: "2px 6px",
        borderRadius: 4,
        background: "var(--surface)",
        // "Already in main chat" is not a success: muted, like the idle label.
        color: state === "inserted" ? "var(--success)" : "var(--text-muted)",
        border: "1px solid var(--border)",
        cursor: "pointer",
      }}
    >
      {state === "idle" ? <CornerDownLeft size={11} aria-hidden /> : <Check size={11} aria-hidden />}
      <span role={state === "idle" ? undefined : "status"}>
        {state === "inserted" ? "Inserted into main chat" : state === "already" ? "Already in main chat" : "Insert into main chat"}
      </span>
    </button>
  );
}

/** Format a millisecond delta as a human-readable duration */
function formatDelta(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = Math.floor(sec / 60);
  const remSec = (sec % 60).toFixed(0);
  return `${min}m ${remSec}s`;
}

/** Format ms-per-output-token as a throughput string */
function formatMsPerToken(msPerTok: number): string {
  if (msPerTok < 1) return `${msPerTok.toFixed(2)} ms/tok`;
  if (msPerTok < 10) return `${msPerTok.toFixed(1)} ms/tok`;
  return `${Math.round(msPerTok)} ms/tok`;
}

/** Format usage object into a readable string */
function formatUsage(usage: NonNullable<ParsedMessage["usage"]>): string {
  const parts: string[] = [];
  if (usage.input_tokens != null) parts.push(`${usage.input_tokens.toLocaleString()} in`);
  if (usage.output_tokens != null) parts.push(`${usage.output_tokens.toLocaleString()} out`);
  if (usage.cache_read_input_tokens) parts.push(`${usage.cache_read_input_tokens.toLocaleString()} cache read`);
  if (usage.cache_creation_input_tokens) parts.push(`${usage.cache_creation_input_tokens.toLocaleString()} cache write`);
  if (usage.reasoning_tokens) parts.push(`${usage.reasoning_tokens.toLocaleString()} reasoning`);
  return parts.join(", ");
}

/** Format USD cost with adaptive precision — small numbers need more decimals. */
function formatCost(usd: number): string {
  if (usd >= 1) return `$${usd.toFixed(2)}`;
  if (usd >= 0.01) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(4)}`;
}

export function MessageMetadata({ message, align = "right", leading }: { message: ParsedMessage; align?: "left" | "right"; leading?: ReactNode }) {
  const relativeTime = useRelativeTime(message.timestamp);
  const [detailsExpanded, setDetailsExpanded] = useState(false);

  if (!relativeTime) return null;

  const displayModel = message.model || null;
  const hasDetails = !!(
    message.usage ||
    message.serviceTier ||
    message.stopReason ||
    message.deltaMs != null ||
    message.costUsd != null ||
    message.durationMs != null
  );

  return (
    <div
      style={{
        fontSize: 10,
        color: "var(--text-muted)",
        opacity: 0.6,
        marginTop: 4,
        textAlign: align,
      }}
    >
      <span>
        {leading}
        {relativeTime}
        {displayModel && <span> · {displayModel}</span>}
        {message.speed && message.speed !== "standard" && <span> · {message.speed}</span>}
        {message.gitBranch && <span> · {message.gitBranch}</span>}
        {message.deltaMs != null && <span> · {formatDelta(message.deltaMs)}</span>}
        {hasDetails && (
          <span
            onClick={(e) => {
              e.stopPropagation();
              setDetailsExpanded(!detailsExpanded);
            }}
            style={{
              cursor: "pointer",
              marginLeft: 4,
              textDecoration: "underline",
              textDecorationStyle: "dotted" as const,
            }}
          >
            ({detailsExpanded ? "less" : "more"})
          </span>
        )}
      </span>

      {detailsExpanded && hasDetails && (
        <div
          style={{
            marginTop: 3,
            fontSize: 10,
            lineHeight: 1.6,
            textAlign: align,
          }}
        >
          {message.serviceTier && (
            <div>
              Tier: {message.serviceTier}
              {message.speed ? ` · ${message.speed}` : ""}
            </div>
          )}
          {message.stopReason && <div>Stop: {message.stopReason}</div>}
          {message.usage && <div>Tokens: {formatUsage(message.usage)}</div>}
          {message.costUsd != null && <div>Cost: {formatCost(message.costUsd)}</div>}
          {message.durationMs != null && <div>Duration: {formatDelta(message.durationMs)}</div>}
          {message.cacheCreation && (
            <div>
              Ephemeral cache: {message.cacheCreation.ephemeral1h?.toLocaleString() ?? 0} 1h, {message.cacheCreation.ephemeral5m?.toLocaleString() ?? 0} 5m
            </div>
          )}
          {message.deltaMs != null && (
            <div>
              Delta: {formatDelta(message.deltaMs)}
              {message.msPerOutputToken != null && <span> · {formatMsPerToken(message.msPerOutputToken)}</span>}
            </div>
          )}
          {message.inferenceGeo && <div>Geo: {message.inferenceGeo}</div>}
          {message.serverToolUse && (message.serverToolUse.webSearchRequests || message.serverToolUse.webFetchRequests) ? (
            <div>
              Server tools: {message.serverToolUse.webSearchRequests ?? 0} search, {message.serverToolUse.webFetchRequests ?? 0} fetch
            </div>
          ) : null}
          {message.requestId && (
            <div
              style={{ cursor: "pointer", textDecoration: "underline", textDecorationStyle: "dotted" as const }}
              onClick={(e) => {
                e.stopPropagation();
                void copyToClipboard(message.requestId!);
              }}
              title="Click to copy request ID"
            >
              Req: {message.requestId}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function MessageBubble({
  message,
  teamColorMap,
  onFork,
  forkCurrentProvider = "claude-code",
  onRewrite,
  onRerun,
  forks,
  starKey,
  starred = false,
  onToggleStar,
  onInsertIntoMain,
  readAloud,
}: Props) {
  const [expanded, setExpanded] = useState(false);
  // Identifies this message to the page-wide read-aloud playback: its star key
  // (role@timestamp#ordinal) where it has one, so the owner follows the
  // message when older ones load above and the position-keyed bubble is
  // handed another message. Team messages have none and keep a per-bubble id.
  // Called before the early returns below so the hook order never changes.
  const bubbleId = useId();
  const readAloudOwner = starKey ? `msg:${starKey}` : bubbleId;
  const isUser = message.role === "user";
  const isTeamMessage = !!message.teamName;

  // Get team color if this is a team message
  const teamColor = useMemo(() => {
    if (!isTeamMessage || !teamColorMap || !message.teamName) return null;
    const colorIndex = teamColorMap.get(message.teamName);
    if (colorIndex === undefined) return TEAM_COLORS[0];
    return TEAM_COLORS[colorIndex % TEAM_COLORS.length];
  }, [isTeamMessage, teamColorMap, message.teamName]);

  // Special rendering for an agent's running task list, whichever engine sent it
  const todoItems = useMemo(() => parseTodoItems(message), [message]);

  if (todoItems) {
    return <TodoList items={todoItems} />;
  }

  // A Claude Code API error. The CLI writes it into the transcript as an
  // assistant line under the model name `<synthetic>`; it is not something the
  // model said, and pi and Codex chats show the same failure as a
  // `session_error` row — so it renders as one.
  if (isSyntheticApiError(message)) {
    // Same formatter as the backend's pi/Codex rows: `API Error: 500 {json}`
    // reads as `API Error: 500 <message>`.
    return <ProviderErrorBlock content={formatProviderError(message.content)} />;
  }

  if (message.type === "system" && message.subtype === "agent_message") {
    const agent = message.collaboration;
    const label =
      agent?.kind === "FINAL_ANSWER" ? "Agent final result" : agent?.kind === "MESSAGE" ? "Agent message" : `Agent message (${agent?.kind ?? "unknown kind"})`;
    return (
      <div
        className="msg-bubble"
        style={{ position: "relative", margin: "12px 0", padding: "12px 16px", border: "1px solid var(--border)", borderRadius: 8, overflowWrap: "anywhere" }}
      >
        <div style={{ color: "var(--text-muted)", fontSize: 12 }}>
          {label} · {agent?.author ?? "Unknown agent"} → {agent?.recipient ?? "Unknown recipient"}
        </div>
        {agent?.id && <div style={{ color: "var(--text-muted)", fontSize: 11 }}>Message ID: {agent.id}</div>}
        <MarkdownRenderer content={message.content} />
        <MessageCopyButton text={message.content} />
      </div>
    );
  }

  if (message.type === "system") {
    // Provider/API failure persisted on the session record (e.g. an upstream
    // gateway error with provider attempts and routing detail).
    // Rendered as a hard error block — unlike boundary markers, the user
    // needs to actually read this one.
    if (message.subtype === "session_error") {
      return <ProviderErrorBlock content={message.content} />;
    }
    // A ride-along notice block, split off the front of the human's message:
    // what Callboard told the agent at the start of that turn (a withdrawn
    // computer-control request, say). Its own row, so it never reads as
    // something the human typed.
    if (message.subtype === CALLBOARD_NOTICE_SUBTYPE) {
      return (
        <div data-testid="callboard-notice" style={{ display: "flex", justifyContent: "center", margin: "12px 0", padding: "0 8px" }}>
          <div
            style={{
              maxWidth: "100%",
              padding: "6px 12px",
              background: "var(--surface)",
              border: "1px solid var(--border)",
              borderRadius: 8,
              fontSize: 12,
              color: "var(--text-muted)",
              wordBreak: "break-word",
            }}
          >
            <div style={{ fontWeight: 600, marginBottom: 2 }}>Callboard told the agent</div>
            <div style={{ whiteSpace: "pre-wrap" }}>{message.content}</div>
          </div>
        </div>
      );
    }
    // A background task (background Bash shell, or a subagent) reporting in.
    // Not a boundary marker: this one carries a result the user is waiting on,
    // and the summary is a full sentence — so it gets a badge that wraps
    // rather than the nowrap divider below, which would clip it.
    if (message.subtype === "background_task") {
      const status = message.backgroundTaskStatus;
      const tone = status === "failed" ? "var(--danger)" : status === "completed" ? "var(--success)" : "var(--warning)";
      return (
        <div style={{ display: "flex", justifyContent: "center", margin: "12px 0", padding: "0 8px" }}>
          <div
            style={{
              display: "flex",
              alignItems: "baseline",
              gap: 8,
              maxWidth: "100%",
              padding: "6px 12px",
              background: "var(--surface)",
              border: "1px solid var(--border)",
              borderRadius: 8,
              fontSize: 12,
              color: "var(--text-muted)",
              wordBreak: "break-word",
            }}
          >
            <span aria-hidden style={{ color: tone, fontSize: 9, lineHeight: "16px" }}>
              ●
            </span>
            <span style={{ whiteSpace: "pre-wrap" }}>{message.content}</span>
          </div>
        </div>
      );
    }
    return (
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 10,
          margin: "12px 0",
          padding: "0 8px",
        }}
      >
        <div style={{ flex: 1, height: 1, background: "var(--border)" }} />
        <div
          style={{
            fontSize: 11,
            color: "var(--text-muted)",
            fontStyle: "italic",
            whiteSpace: "nowrap",
            userSelect: "none",
          }}
        >
          {message.content}
        </div>
        <div style={{ flex: 1, height: 1, background: "var(--border)" }} />
      </div>
    );
  }

  if (message.type === "thinking") {
    const hasContent = !!message.content;
    return (
      <div style={{ margin: "4px 0" }}>
        <div
          onClick={hasContent ? () => setExpanded(!expanded) : undefined}
          style={{
            padding: "6px 12px",
            fontSize: 13,
            color: "var(--text-muted)",
            cursor: hasContent ? "pointer" : "default",
            borderLeft: "2px solid var(--border)",
          }}
        >
          {hasContent ? (
            <>
              <span style={{ fontStyle: "italic" }}>{expanded ? "Thinking:" : "Thinking... (tap to expand)"}</span>
              {expanded && <pre style={{ marginTop: 4, whiteSpace: "pre-wrap", wordBreak: "break-word", fontSize: 12 }}>{message.content}</pre>}
            </>
          ) : (
            <span
              style={{ fontStyle: "italic", opacity: 0.6 }}
              title="Claude's extended thinking is encrypted by Anthropic and not viewable. The signature is used to verify the block on multi-turn echo-back."
            >
              🔒 Thinking (encrypted)
            </span>
          )}
        </div>
        <MessageMetadata message={message} align="left" />
      </div>
    );
  }

  if (message.type === "tool_use") {
    return (
      <div style={{ margin: "4px 0" }}>
        <div
          onClick={() => setExpanded(!expanded)}
          style={{
            padding: "6px 12px",
            fontSize: 13,
            color: "var(--text-muted)",
            cursor: "pointer",
            borderLeft: "2px solid var(--accent)",
          }}
        >
          <span style={{ fontWeight: 500 }} title={message.toolName}>
            Tool: {message.toolName ? getToolDisplayName(message.toolName) : "unknown"}
            {getToolSummary(message.toolName || "", message.content)}
            <ToolSourceBadge toolSource={message.toolSource} />
          </span>
          {expanded && <JsonContentView content={message.content} preStyle={{ marginTop: 4, whiteSpace: "pre-wrap", wordBreak: "break-word", fontSize: 12 }} />}
        </div>
        <MessageMetadata message={message} align="left" />
      </div>
    );
  }

  if (message.type === "tool_result") {
    return (
      <div style={{ margin: "4px 0" }}>
        <div
          onClick={() => setExpanded(!expanded)}
          style={{
            padding: "6px 12px",
            fontSize: 13,
            color: "var(--text-muted)",
            cursor: "pointer",
            borderLeft: "2px solid var(--border)",
          }}
        >
          <span style={{ fontStyle: "italic" }} title={message.toolName}>
            {expanded
              ? `Result${message.toolName ? `: ${getToolDisplayName(message.toolName)}` : ""}`
              : `Tool result${message.toolName ? `: ${getToolDisplayName(message.toolName)}` : ""} (tap to expand)`}
            <ToolSourceBadge toolSource={message.toolSource} />
          </span>
          {expanded && (
            <JsonContentView
              content={message.content}
              preStyle={{ marginTop: 4, whiteSpace: "pre-wrap", wordBreak: "break-word", fontSize: 12, maxHeight: 300, overflow: "auto" }}
            />
          )}
        </div>
        <MessageMetadata message={message} align="left" />
      </div>
    );
  }

  // Use different colors for built-in commands
  const getBackgroundColor = () => {
    if (message.isBuiltInCommand) {
      return isUser ? "var(--builtin-user-bg)" : "var(--builtin-assistant-bg)";
    }
    return isUser ? "var(--user-bg)" : "var(--assistant-bg)";
  };

  const getBorderColor = () => {
    if (message.isBuiltInCommand) {
      return isUser ? "var(--builtin-user-border)" : "var(--builtin-assistant-border)";
    }
    return isUser ? "transparent" : "var(--border)";
  };

  // Team messages render on the left with team color accent
  if (isTeamMessage && teamColor) {
    const teamReadAloud = !!readAloud && !!message.content.trim();
    return (
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          alignItems: "flex-start",
          margin: "6px 0",
        }}
      >
        <div
          style={{
            fontSize: 11,
            fontWeight: 600,
            color: teamColor,
            marginBottom: 2,
            marginLeft: 2,
          }}
        >
          {message.teamName}
        </div>
        <div
          className="msg-bubble"
          style={{
            maxWidth: "92%",
            ...(teamReadAloud && { minWidth: HOVER_ACTION_EDGE + 2 * HOVER_ACTION_PITCH }),
            padding: "10px 14px",
            borderRadius: "var(--radius)",
            background: "var(--assistant-bg)",
            borderLeft: `3px solid ${teamColor}`,
            borderTop: "1px solid var(--border)",
            borderRight: "1px solid var(--border)",
            borderBottom: "1px solid var(--border)",
            fontSize: 14,
            lineHeight: 1.5,
            wordBreak: "break-word",
          }}
        >
          <MessageCopyButton text={message.content} />
          {teamReadAloud && (
            <ReadAloudButton
              ownerId={readAloudOwner}
              markdown={message.content}
              available={readAloud.available}
              reason={readAloud.reason}
              right={slotRight(1)}
            />
          )}
          <MarkdownRenderer content={message.content} className="message-markdown" />
          {message.imageIds && message.imageIds.length > 0 && <ImageThumbnails imageIds={message.imageIds} />}
        </div>
        <MessageMetadata message={message} align="left" />
      </div>
    );
  }

  // Non-image attachments ride in a user message's text as blocks; show the
  // typed text, and the files as chips. A slash command is no exception: the
  // blocks arrive inside its arguments.
  const { text: bodyText, files: attachedFiles } = isUser ? splitAttachmentBlocks(message.content) : { text: message.content, files: [] };
  const canFork = !!onFork && !!message.timestamp;
  const toggleStar = starKey && onToggleStar ? () => onToggleStar(starKey, !starred) : undefined;
  const rerun = canFork && onRerun ? () => onRerun(message.timestamp!, message.role) : undefined;
  // The hover actions line up right-to-left from the bubble's right edge: copy,
  // fork, star, read aloud — each present one taking the next slot. On a bubble narrower
  // than the row they stick out past its LEFT edge — for a left-aligned reply,
  // out of the message column and under the sidebar, where they cannot be
  // clicked. A reply is therefore never narrower than its actions. User bubbles
  // are right-aligned, so their overflow lands in the column and needs nothing.
  const starSlot = canFork ? 2 : 1;
  const readAloudSlot = starSlot + (toggleStar ? 1 : 0);
  // Not on a built-in command: what it shows is a command line, not prose.
  const showReadAloud = !!readAloud && !message.isBuiltInCommand && !!bodyText.trim();
  const actionSlots = readAloudSlot + (showReadAloud ? 1 : 0);
  const actionsMinWidth = isUser ? undefined : HOVER_ACTION_EDGE + actionSlots * HOVER_ACTION_PITCH;

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: isUser ? "flex-end" : "flex-start",
        margin: "6px 0",
      }}
    >
      <div
        className="msg-bubble"
        style={{
          ...BUBBLE_BASE_STYLE,
          ...(actionsMinWidth && { minWidth: actionsMinWidth }),
          background: getBackgroundColor(),
          border: `1px solid ${getBorderColor()}`,
          ...(message.isBuiltInCommand && {
            fontFamily: 'monaco, "Courier New", monospace',
            color: "var(--builtin-text)",
            fontWeight: 500,
            whiteSpace: "pre-wrap",
          }),
        }}
      >
        <MessageCopyButton text={bodyText} formatted={!message.isBuiltInCommand} />
        {canFork && (
          <ForkButton
            right={slotRight(1)}
            onFork={(provider) => onFork!(message.timestamp!, provider)}
            currentProvider={forkCurrentProvider}
            onRewrite={onRewrite ? (action) => onRewrite(message.timestamp!, action) : undefined}
            onRerun={rerun}
          />
        )}
        {toggleStar && <StarButton starred={starred} onToggle={toggleStar} right={slotRight(starSlot)} />}
        {showReadAloud && (
          <ReadAloudButton
            ownerId={readAloudOwner}
            markdown={bodyText}
            available={readAloud.available}
            reason={readAloud.reason}
            right={slotRight(readAloudSlot)}
          />
        )}
        {/* The quotable text, and only it: selection-to-quote clips to this
            element, so the buttons above, the metadata line below and any
            open menu stay out of a quote (hooks/useMessageTextSelection.ts). */}
        <div data-quote-content="">
          {message.isBuiltInCommand ? bodyText : bodyText && <MarkdownRenderer content={bodyText} className="message-markdown" />}
        </div>
        {attachedFiles.length > 0 && <AttachedFileChips files={attachedFiles} />}
        {message.imageIds && message.imageIds.length > 0 && <ImageThumbnails imageIds={message.imageIds} />}
      </div>
      <MessageMetadata message={message} align={isUser ? "right" : "left"} leading={starred && toggleStar ? <StarredIndicator /> : undefined} />
      {forks && forks.length > 0 && <ForkPointMarker forks={forks} align={isUser ? "right" : "left"} />}
      {onInsertIntoMain && !isUser && bodyText.trim() && <InsertIntoMainButton onInsert={() => onInsertIntoMain(message)} align={isUser ? "right" : "left"} />}
    </div>
  );
}

// Memoized: Chat re-renders on every stream event, poll and composer keystroke,
// and a long transcript re-rendering (and re-parsing its markdown) each time is
// the dominant cost. Chat keeps every prop identity-stable between refetches.
export default memo(MessageBubble);
