/**
 * The chat header's list menus (asides, artifacts): a button that opens a
 * portalled menu of rows under it. Shared so both behave alike:
 *
 * - The menu is portalled and fixed-positioned under the button: the mobile
 *   action bar scrolls sideways (overflow-x: auto), which would clip a menu
 *   positioned inside it. It follows the button when anything scrolls, and
 *   re-renders only when that actually moved it — the transcript scrolls on
 *   every streamed frame.
 * - Keyboard: the menu takes focus on open, arrows move, Escape closes and
 *   returns focus to the button, Tab closes. A press outside closes.
 *
 * Not PopupMenu: that one follows its trigger up and down only, and these
 * buttons sit in an action bar that scrolls sideways on mobile.
 */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";

export type MenuPos = { top: number; right: number };

/** Gap kept between the menu and the viewport's edge. */
const EDGE = 8;
/** The menu's minWidth. */
export const HEADER_MENU_MIN_WIDTH = 260;

/**
 * Where the menu goes, in viewport coordinates: under the button and
 * right-aligned with it, but pulled back on screen when the button sits near
 * the left edge. Clamped by the constant minWidth, never the menu's rendered
 * width: placed by `right` with `left: auto`, the menu shrinks to fit the
 * room left of it, so a measured width feeds back into `right` and the menu
 * creeps wider on every scroll. Shrink-to-fit already keeps its left edge on
 * screen when it grows toward its maxWidth.
 */
export function measureHeaderMenu(trigger: HTMLElement | null): MenuPos | null {
  const rect = trigger?.getBoundingClientRect();
  if (!rect) return null;
  const viewport = window.innerWidth;
  const right = Math.max(EDGE, Math.min(viewport - rect.right, viewport - HEADER_MENU_MIN_WIDTH - EDGE));
  return { top: rect.bottom + 4, right };
}

/** The menu box, placed at `pos` (hidden until placed). */
export function headerMenuStyle(pos: MenuPos | null): CSSProperties {
  return {
    position: "fixed",
    top: pos?.top ?? 0,
    right: pos?.right ?? 0,
    visibility: pos ? undefined : "hidden",
    zIndex: 50,
    minWidth: HEADER_MENU_MIN_WIDTH,
    maxWidth: "min(360px, 90vw)",
    maxHeight: 320,
    overflowY: "auto",
    background: "var(--surface)",
    border: "1px solid var(--border)",
    borderRadius: 8,
    boxShadow: "var(--shadow-md)",
    padding: "4px 0",
  };
}

/** The trigger's look, shared by the header's list buttons. */
export const HEADER_LIST_BUTTON_STYLE: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 4,
  background: "var(--bg-secondary)",
  color: "var(--text)",
  padding: "7px 8px",
  borderRadius: 6,
  border: "1px solid var(--border)",
  cursor: "pointer",
  fontSize: 12,
};

/** `onClose` runs on every close (a choice, Escape, Tab, a press outside). */
export function useHeaderMenu(onClose?: () => void) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<MenuPos | null>(null);
  const onCloseRef = useRef(onClose);
  useLayoutEffect(() => {
    onCloseRef.current = onClose;
  });

  const close = (refocus = false) => {
    setOpen(false);
    setMenuPos(null);
    onCloseRef.current?.();
    if (refocus) triggerRef.current?.focus();
  };

  // Placed before opening, so the menu's first render is already visible and
  // the focus effect below can focus its first row (a hidden element takes
  // no focus, and on a click that effect runs before any layout re-render).
  const openMenu = () => {
    setMenuPos(measureHeaderMenu(triggerRef.current));
    setOpen(true);
  };

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const next = measureHeaderMenu(triggerRef.current);
      if (!next) return;
      setMenuPos((prev) => (prev && prev.top === next.top && prev.right === next.right ? prev : next));
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!wrapRef.current?.contains(target) && !menuRef.current?.contains(target)) {
        setOpen(false);
        setMenuPos(null);
        onCloseRef.current?.();
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  const onMenuKeyDown = (e: KeyboardEvent) => {
    const items = [...(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    const index = items.indexOf(document.activeElement as HTMLElement);
    const focusAt = (i: number) => items[(i + items.length) % items.length]?.focus();
    if (e.key === "Escape") {
      e.preventDefault();
      close(true);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      focusAt(index + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      focusAt(index - 1);
    } else if (e.key === "Tab") {
      close();
    }
  };

  const onTriggerKeyDown = (e: KeyboardEvent) => {
    if (open && e.key === "Escape") {
      e.preventDefault();
      close(true);
    }
  };

  const toggle = () => (open ? close() : openMenu());

  return { open, menuPos, wrapRef, menuRef, triggerRef, close, toggle, onMenuKeyDown, onTriggerKeyDown };
}
