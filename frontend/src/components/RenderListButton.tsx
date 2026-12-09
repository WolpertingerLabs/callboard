/**
 * The chat header's list of this chat's artifacts and renders (see
 * utils/chatRenders.ts for what counts): an "N artifacts" button opening a
 * menu, newest first. Choosing a row scrolls the transcript to that render
 * and flashes it; it opens from there with its own fullscreen button.
 *
 * It scrolls rather than opening the render from here because an HTML
 * artifact's fullscreen is its one live frame restyled (a second mount would
 * fork its storage bridge), and a render only becomes usable once its own
 * grant check has passed — both belong to the render in the transcript.
 *
 * Rendered only when the chat has renders. Keyboard and placement are the
 * asides list's (useHeaderMenu).
 */
import { createPortal } from "react-dom";
import { FileText, Paintbrush, Shapes } from "lucide-react";
import type { ChatRender } from "../utils/chatRenders";
import { renderCountLabel } from "../utils/chatRenders";
import { HEADER_LIST_BUTTON_STYLE, headerMenuStyle, useHeaderMenu } from "./useHeaderMenu";

function KindIcon({ kind }: { kind: ChatRender["kind"] }) {
  const Icon = kind === "artifact" ? Shapes : kind === "canvas" ? Paintbrush : FileText;
  return <Icon size={14} aria-hidden style={{ flexShrink: 0, color: "var(--text-muted)" }} />;
}

export default function RenderListButton({
  renders,
  onSelect,
  compact = false,
}: {
  renders: readonly ChatRender[];
  onSelect: (index: number) => void;
  /** The mobile action bar: icon and count only (the bar is tight at phone widths); the accessible name keeps the words. */
  compact?: boolean;
}) {
  const { open, menuPos, wrapRef, menuRef, triggerRef, close, toggle, onMenuKeyDown, onTriggerKeyDown } = useHeaderMenu();
  const label = renderCountLabel(renders.length);
  const newestFirst = [...renders].reverse();

  return (
    <div ref={wrapRef} style={{ position: "relative", flexShrink: 0 }}>
      <button
        ref={triggerRef}
        type="button"
        onClick={toggle}
        onKeyDown={onTriggerKeyDown}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`${label} in this chat`}
        title={`This chat's artifacts and renders: ${label}`}
        style={HEADER_LIST_BUTTON_STYLE}
      >
        <Shapes size={16} aria-hidden />
        <span>{compact ? renders.length : label}</span>
      </button>
      {open &&
        createPortal(
          <div ref={menuRef} role="menu" aria-label="Artifacts of this chat" onKeyDown={onMenuKeyDown} style={headerMenuStyle(menuPos)}>
            {newestFirst.map((render) => (
              <button
                key={render.index}
                type="button"
                role="menuitem"
                tabIndex={-1}
                className="fork-point-menu-item"
                onClick={() => {
                  // Focus back to the button: the row goes with the menu, and
                  // nothing at the scroll target takes it (unlike an aside,
                  // whose panel does), so it would otherwise fall to <body>.
                  close(true);
                  onSelect(render.index);
                }}
                title={`${render.label} — ${render.detail}`}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  width: "100%",
                  padding: "6px 12px",
                  border: "none",
                  textAlign: "left",
                  cursor: "pointer",
                  minWidth: 0,
                }}
              >
                <KindIcon kind={render.kind} />
                <span style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
                  <span style={{ fontSize: 12, color: "var(--text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{render.label}</span>
                  <span style={{ fontSize: 11, color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {render.detail}
                  </span>
                </span>
              </button>
            ))}
          </div>,
          document.body,
        )}
    </div>
  );
}
