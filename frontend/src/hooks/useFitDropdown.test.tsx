// @vitest-environment jsdom
/**
 * `useFitDropdown` keeps a model picker's dropdown — and its "Refresh list"
 * footer — inside the box that clips it (New chat's scrolling panel), and is a
 * no-op where there is room. jsdom has no layout, so the boxes are faked.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { useFitDropdown } from "./useFitDropdown";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function rect(top: number, bottom: number): DOMRect {
  return { top, bottom, left: 0, right: 300, width: 300, height: bottom - top, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
}

/** A scrolling panel spanning `panel`, a field at `field`, and a dropdown whose content is `content` px tall. */
function setup(panel: [number, number], field: [number, number], content = 600) {
  function Picker() {
    const ref = useFitDropdown<HTMLDivElement>(true, 1);
    return (
      <div data-testid="panel" style={{ overflowY: "auto" }}>
        <div data-testid="field" style={{ position: "relative" }}>
          <input />
          <div data-testid="popup" ref={ref} style={{ position: "absolute", top: "calc(100% + 4px)", maxHeight: 280 }} />
        </div>
      </div>
    );
  }
  const proto = HTMLElement.prototype;
  const original = proto.getBoundingClientRect;
  vi.spyOn(proto, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.dataset.testid === "panel") return rect(...panel);
    if (this.dataset.testid === "field") return rect(...field);
    return original.call(this);
  });
  vi.spyOn(proto, "scrollHeight", "get").mockReturnValue(content);
  const utils = render(<Picker />);
  return utils.getByTestId("popup");
}

/** Move the field (as scrolling the panel would) and fire a scroll on the panel. */
function scrollPanelTo(field: [number, number], panel: [number, number]) {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.dataset.testid === "panel") return rect(...panel);
    if (this.dataset.testid === "field") return rect(...field);
    return rect(0, 0);
  });
  document.querySelector("[data-testid=panel]")!.dispatchEvent(new Event("scroll"));
}

describe("useFitDropdown", () => {
  it("leaves a dropdown with room below at its usual 280px, opening downward", () => {
    const popup = setup([0, 2000], [100, 140]);
    expect(popup.style.maxHeight).toBe("280px");
    expect(popup.style.top).toBe("calc(100% + 4px)");
  });

  it("caps the height to the panel's visible bottom, so the footer is not clipped", () => {
    // New chat: the panel ends at 560; the field's bottom is at 330.
    const popup = setup([0, 560], [290, 330]);
    expect(popup.style.maxHeight).toBe(`${560 - 330 - 8}px`);
    expect(popup.style.top).toBe("calc(100% + 4px)");
  });

  it("opens upward when there is too little room below and more above", () => {
    const popup = setup([0, 560], [480, 520]);
    expect(popup.style.top).toBe("auto");
    expect(popup.style.bottom).toBe("calc(100% + 4px)");
    expect(popup.style.maxHeight).toBe("280px");
  });

  it("re-fits when the panel scrolls while the list is open", () => {
    const popup = setup([0, 560], [100, 140]);
    expect(popup.style.maxHeight).toBe("280px");
    scrollPanelTo([290, 330], [0, 560]);
    expect(popup.style.maxHeight).toBe(`${560 - 330 - 8}px`);
  });

  it("does not open upward for a short list that fits below", () => {
    const popup = setup([0, 560], [400, 440], 100);
    expect(popup.style.top).toBe("calc(100% + 4px)");
  });
});
