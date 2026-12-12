import { useLayoutEffect, useRef } from "react";

/** The dropdown's usual ceiling (the pickers' `maxHeight: 280`). */
const PREFERRED_MAX_PX = 280;
/** Never squeeze it below this many pixels: a few rows and the footer. */
const MIN_PX = 112;
/**
 * Below this much room, open upward if there is more room above. Above it,
 * stay downward (the convention) and just cap the height.
 */
const COMFORT_PX = 160;
/** Gap between the dropdown and the edge of whatever clips it. */
const MARGIN_PX = 8;

/** The visible box: the viewport, narrowed by every ancestor that clips overflow. */
function visibleBounds(el: HTMLElement): { top: number; bottom: number } {
  let top = 0;
  let bottom = window.innerHeight;
  for (let p = el.parentElement; p; p = p.parentElement) {
    const { overflowY } = getComputedStyle(p);
    if (overflowY === "auto" || overflowY === "scroll" || overflowY === "hidden" || overflowY === "clip") {
      const r = p.getBoundingClientRect();
      top = Math.max(top, r.top);
      bottom = Math.min(bottom, r.bottom);
    }
  }
  return { top, bottom };
}

/**
 * Keep a model picker's dropdown — and so its sticky "Refresh list" footer —
 * inside whatever box clips it, rather than past the bottom of a scrolling
 * panel (New chat's panel scrolls, and used to hide the footer and the last
 * rows below its edge).
 *
 * Caps the height to the room below the field; when that is under
 * {@link COMFORT_PX} (and less than the list needs) and there is more room
 * above, opens upward instead. Attach the ref to the absolutely
 * positioned dropdown, whose parent is the field's `position: relative`
 * container. Writes the dropdown's own style directly (no state, no extra
 * render), again on resize and on any scroll, and only where there is a
 * clipping problem to solve: with room to
 * spare the result is the pickers' usual 280px, downward.
 */
export function useFitDropdown<T extends HTMLElement>(open: boolean, contentKey: unknown) {
  const ref = useRef<T>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    const anchor = el?.parentElement;
    if (!open || !el || !anchor) return;
    const fit = () => {
      const field = anchor.getBoundingClientRect();
      const bounds = visibleBounds(anchor);
      const below = bounds.bottom - field.bottom - MARGIN_PX;
      const above = field.top - bounds.top - MARGIN_PX;
      const wanted = Math.min(PREFERRED_MAX_PX, el.scrollHeight || PREFERRED_MAX_PX);
      const up = below < Math.min(wanted, COMFORT_PX) && above > below;
      const room = up ? above : below;
      el.style.maxHeight = `${Math.max(MIN_PX, Math.min(PREFERRED_MAX_PX, room))}px`;
      el.style.top = up ? "auto" : "calc(100% + 4px)";
      el.style.bottom = up ? "calc(100% + 4px)" : "auto";
    };
    fit();
    window.addEventListener("resize", fit);
    // Capture: a scrolling panel's own scroll events do not bubble to window.
    window.addEventListener("scroll", fit, true);
    return () => {
      window.removeEventListener("resize", fit);
      window.removeEventListener("scroll", fit, true);
    };
  }, [open, contentKey]);
  return ref;
}
