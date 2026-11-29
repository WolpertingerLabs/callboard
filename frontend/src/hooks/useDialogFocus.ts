import { useEffect, useRef, type RefObject } from "react";

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Focus for a modal dialog that `ModalOverlay` doesn't manage:
 * - on open, focus moves to `initial` (or the dialog itself);
 * - Tab and Shift+Tab cycle inside the dialog;
 * - on close, focus goes back to what had it before, or — when that element
 *   is gone (the banner that opened the dialog unmounted) — to `fallback()`.
 */
export function useDialogFocus(
  dialogRef: RefObject<HTMLElement | null>,
  { initial, fallback }: { initial?: RefObject<HTMLElement | null>; fallback?: () => HTMLElement | null } = {},
) {
  const fallbackRef = useRef(fallback);
  useEffect(() => {
    fallbackRef.current = fallback;
  });

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    (initial?.current ?? dialog).focus({ preventScroll: true });

    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      const focusable = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)];
      if (focusable.length === 0) {
        e.preventDefault();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      const inside = active instanceof Node && dialog.contains(active);
      if (e.shiftKey && (!inside || active === first || !focusable.includes(active as HTMLElement))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (!inside || active === last)) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      const target = previous?.isConnected ? previous : fallbackRef.current?.();
      target?.focus({ preventScroll: true });
    };
    // Open and close only: the dialog element and its initial target are fixed for its life.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}
