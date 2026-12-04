import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { MenuRoleContext } from "./MenuRow";

/** Where the popup sits, in viewport coordinates (it is `position: fixed`). */
export interface PopupMenuPosition {
  top?: number;
  bottom?: number;
  left?: number;
  right?: number;
}

/** How long a touch-opened menu ignores its backdrop — see `openedByTouch`. */
const TOUCH_GRACE_MS = 300;

/** How close to the viewport's top or bottom edge a menu following its trigger may get. */
const VIEWPORT_MARGIN = 8;

/**
 * The sidebar's popup menu: ChatListItem's kebab menu and ChatTreeList's
 * right-click / long-press menu are both this, so they open, close and read
 * the same way.
 *
 * Portaled to the body, not rendered in place. A dimmed row carries `opacity`,
 * which fades every descendant — `position: fixed` does not opt a child out of
 * its parent's alpha — and makes the row a stacking context the popup's
 * z-index cannot escape. React events still bubble through the React tree, so
 * the stopPropagation calls below keep a click in the menu (or on the
 * backdrop) from reaching the row's own onClick.
 *
 * Closes on a backdrop click or right-click, on Escape, on a resize, and on a
 * scroll of anything the trigger is inside (the sidebar list, the document),
 * which would leave the menu floating over the wrong row. Any other scroll is
 * ignored: the transcript scrolls itself on every new message.
 *
 * A list refresh can also move the trigger without a scroll — a new message
 * reorders the rows — and then the menu follows it, vertically.
 *
 * Escape hands focus back to `triggerRef`.
 *
 * Keyboard: the first item takes focus on open, ArrowUp/ArrowDown move between
 * items, Tab closes.
 */
export default function PopupMenu({
  position,
  onClose,
  label,
  minWidth = 180,
  openedByTouch = false,
  triggerRef,
  children,
}: {
  position: PopupMenuPosition;
  onClose: () => void;
  /** Accessible name for the menu. */
  label: string;
  minWidth?: number;
  /**
   * The menu was opened by a long press. The finger that held it is still
   * down, and its release can land as a click on the backdrop that just
   * appeared under it — closing the menu the instant it opened. Backdrop
   * clicks are ignored for a moment after a touch open.
   */
  openedByTouch?: boolean;
  /**
   * What the menu hangs off: scrolling something it is inside closes the menu,
   * the menu follows it when a re-render moves it, and Escape focuses it again.
   */
  triggerRef: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  // When the menu mounted — a lazy initializer, read once, so render stays pure.
  const [openedAt] = useState(() => Date.now());
  // Read through a ref so the listeners are bound once per open, not per render.
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });

  // Follow the trigger. No dependency array: the row that owns this menu
  // re-renders with its list, so this runs after every commit that can have
  // moved it. `anchor` is the geometry at open, so clamping never accumulates.
  const anchor = useRef<{ triggerTop: number; offset: number } | null>(null);
  const [followedTop, setFollowedTop] = useState<number | null>(null);
  // Cannot loop: the trigger does not move with the menu, so a second pass sets the same value.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!trigger || !menu) return;
    const triggerTop = trigger.getBoundingClientRect().top;
    const { top, height } = menu.getBoundingClientRect();
    anchor.current ??= { triggerTop, offset: top - triggerTop };
    if (followedTop === null && triggerTop === anchor.current.triggerTop) return;
    const lowest = window.innerHeight - height - VIEWPORT_MARGIN;
    setFollowedTop(Math.max(VIEWPORT_MARGIN, Math.min(triggerTop + anchor.current.offset, lowest)));
  });

  // Scroll anchoring off around the trigger while the menu is open. When a
  // refresh reorders the rows, the browser's adjustment scrolls the list by
  // itself (Chrome can send it to the top), and that scroll would close the
  // menu as if the user had made it.
  useLayoutEffect(() => {
    const restore: (() => void)[] = [];
    for (let el = triggerRef.current?.parentElement; el; el = el.parentElement) {
      const { style } = el;
      const previous = style.getPropertyValue("overflow-anchor");
      style.setProperty("overflow-anchor", "none");
      restore.push(() => (previous ? style.setProperty("overflow-anchor", previous) : style.removeProperty("overflow-anchor")));
    }
    return () => restore.forEach((undo) => undo());
  }, [triggerRef]);

  useEffect(() => {
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])')?.focus();
    const close = () => onCloseRef.current();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Claimed, so page-level Escape handlers (the quote bar) leave it be.
      e.preventDefault();
      close();
      triggerRef.current?.focus();
    };
    const onScroll = (e: Event) => {
      const trigger = triggerRef.current;
      if (trigger && e.target instanceof Node && !e.target.contains(trigger)) return;
      close();
    };
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", close);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [triggerRef]);

  const onMenuKeyDown = (e: React.KeyboardEvent) => {
    const items = [...(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])') ?? [])];
    const index = items.indexOf(document.activeElement as HTMLElement);
    const focusAt = (i: number) => items[(i + items.length) % items.length]?.focus();
    if (e.key === "ArrowDown") {
      e.preventDefault();
      focusAt(index + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      focusAt(index - 1);
    } else if (e.key === "Tab") {
      onClose();
    }
  };

  const backdropClose = () => {
    if (openedByTouch && Date.now() - openedAt < TOUCH_GRACE_MS) return;
    onClose();
  };

  return createPortal(
    <>
      <div
        onClick={(e) => {
          e.stopPropagation();
          backdropClose();
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          backdropClose();
        }}
        style={{ position: "fixed", inset: 0, zIndex: 50 }}
      />
      <div
        ref={menuRef}
        role="menu"
        aria-label={label}
        onClick={(e) => e.stopPropagation()}
        onContextMenu={(e) => e.stopPropagation()}
        onKeyDown={onMenuKeyDown}
        style={{
          position: "fixed",
          ...position,
          ...(followedTop !== null && { top: followedTop, bottom: undefined }),
          minWidth,
          zIndex: 51,
          padding: 6,
          borderRadius: 10,
          background: "var(--surface)",
          border: "1px solid var(--border)",
          boxShadow: "var(--shadow-md)",
        }}
      >
        <MenuRoleContext.Provider value={true}>{children}</MenuRoleContext.Provider>
      </div>
    </>,
    document.body,
  );
}

/**
 * Place a menu of roughly `estimatedHeight` against a point: below it, or
 * above when it would run off the bottom of the viewport. `align` picks which
 * edge of the menu meets `x` — "right" for a menu hanging off a trigger at the
 * row's right edge, "left" for one opening at the pointer.
 */
export function placePopupMenu({
  x,
  below,
  above = below,
  align,
  estimatedHeight,
  width = 0,
}: {
  x: number;
  /** y to open downward from. */
  below: number;
  /** y to open upward from, when flipping (defaults to `below`). */
  above?: number;
  align: "left" | "right";
  estimatedHeight: number;
  /** Menu width, to keep a left-aligned menu inside the viewport. */
  width?: number;
}): PopupMenuPosition {
  const vertical = below + estimatedHeight > window.innerHeight ? { bottom: window.innerHeight - above } : { top: below };
  const horizontal = align === "right" ? { right: Math.max(8, window.innerWidth - x) } : { left: Math.max(8, Math.min(x, window.innerWidth - width - 8)) };
  return { ...vertical, ...horizontal };
}
