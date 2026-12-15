import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import RenderListButton from "./RenderListButton";
import type { ChatRender } from "../utils/chatRenders";

afterEach(cleanup);

const renders: ChatRender[] = [
  { index: 2, kind: "artifact", label: "Deck", detail: "HTML · v1" },
  { index: 5, kind: "canvas", label: "Board", detail: "Canvas · SVG" },
  { index: 9, kind: "file", label: "report.pdf", detail: "PDF" },
];

function setup(onSelect = vi.fn()) {
  render(<RenderListButton renders={renders} onSelect={onSelect} />);
  return { onSelect, button: screen.getByRole("button", { name: "3 artifacts in this chat" }) };
}

it("lists the renders newest first, and scrolls to the one picked", () => {
  const { onSelect, button } = setup();
  expect(button.getAttribute("aria-haspopup")).toBe("menu");
  expect(button.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(button);
  expect(button.getAttribute("aria-expanded")).toBe("true");
  const menu = screen.getByRole("menu", { name: "Artifacts of this chat" });
  expect(
    within(menu)
      .getAllByRole("menuitem")
      .map((el) => el.textContent),
  ).toEqual(["report.pdfPDF", "BoardCanvas · SVG", "DeckHTML · v1"]);
  fireEvent.click(within(menu).getByRole("menuitem", { name: /Board/ }));
  expect(onSelect).toHaveBeenCalledWith(5);
  expect(screen.queryByRole("menu")).toBeNull();
});

it("choosing a row with the keyboard returns focus to the button, not <body>", () => {
  const { onSelect, button } = setup();
  fireEvent.click(button);
  const items = within(screen.getByRole("menu")).getAllByRole("menuitem");
  fireEvent.keyDown(items[0], { key: "ArrowDown" });
  expect(document.activeElement).toBe(items[1]);
  // Enter/Space on a <button> activates it as a click.
  fireEvent.click(items[1]);
  expect(onSelect).toHaveBeenCalledWith(5);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(button);
});

it("is portalled out of the header, so a sideways-scrolling action bar cannot clip it", () => {
  const { button } = setup();
  fireEvent.click(button);
  const menu = screen.getByRole("menu");
  expect(menu.parentElement).toBe(document.body);
  expect(menu.style.position).toBe("fixed");
});

it("keyboard: focus on open, arrows move and wrap, Escape closes back to the button", () => {
  const { button } = setup();
  fireEvent.click(button);
  const items = within(screen.getByRole("menu")).getAllByRole("menuitem");
  expect(document.activeElement).toBe(items[0]);
  fireEvent.keyDown(items[0], { key: "ArrowDown" });
  expect(document.activeElement).toBe(items[1]);
  fireEvent.keyDown(items[1], { key: "ArrowUp" });
  fireEvent.keyDown(items[0], { key: "ArrowUp" });
  expect(document.activeElement).toBe(items[2]);
  fireEvent.keyDown(items[2], { key: "Escape" });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(button);
});

it("closes on a press outside, and on Tab", () => {
  const { button } = setup();
  fireEvent.click(button);
  fireEvent.mouseDown(document.body);
  expect(screen.queryByRole("menu")).toBeNull();
  fireEvent.click(button);
  fireEvent.keyDown(within(screen.getByRole("menu")).getAllByRole("menuitem")[0], { key: "Tab" });
  expect(screen.queryByRole("menu")).toBeNull();
});

it("says one artifact in the singular", () => {
  render(<RenderListButton renders={renders.slice(0, 1)} onSelect={vi.fn()} />);
  expect(screen.getByRole("button", { name: "1 artifact in this chat" })).toBeTruthy();
});

it("shows the count alone, like the gallery button, but keeps the words in its accessible name and title", () => {
  render(<RenderListButton renders={renders} onSelect={vi.fn()} />);
  const button = screen.getByRole("button", { name: "3 artifacts in this chat" });
  expect(button.textContent).toBe("3");
  expect(button.getAttribute("title")).toBe("This chat's artifacts and renders: 3 artifacts");
});
