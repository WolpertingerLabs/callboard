/**
 * Runs of agent actions fold into summary rows: collapsed by default, a toggle
 * that survives a reload (remount), and the "Expanded" setting — including a
 * change made while the chat is mounted. Harness as Chat.rerun.test.tsx.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryRouter } from "../testing/router";
import { Route, Routes } from "react-router";
import Chat from "./Chat";
import type { ParsedMessage } from "../api";
import { getActionGroupStates, saveAgentActionsDisplay } from "../utils/localStorage";
import { flashMessage } from "../hooks/useMessageNavigation";

const at = (s: number) => new Date(Date.parse("2026-01-01T10:00:00.000Z") + s * 1000).toISOString();

const MESSAGES: ParsedMessage[] = [
  { role: "user", type: "text", content: "please look", timestamp: at(0) },
  { role: "assistant", type: "thinking", content: "", timestamp: at(1) },
  { role: "assistant", type: "tool_use", toolName: "Bash", toolUseId: "b1", content: JSON.stringify({ command: "ls -la" }), timestamp: at(2) },
  { role: "user", type: "tool_result", toolUseId: "b1", content: "files", timestamp: at(3) },
  { role: "assistant", type: "tool_use", toolName: "Read", toolUseId: "r1", content: JSON.stringify({ file_path: "/tmp/a.ts" }), timestamp: at(4) },
  { role: "user", type: "tool_result", toolUseId: "r1", content: "code", timestamp: at(5) },
  { role: "assistant", type: "text", content: "looked at it", timestamp: at(6) },
];

vi.mock("../api/computerUse", () => ({ computerUseClient: { status: vi.fn(), open: vi.fn(), observe: vi.fn(), control: vi.fn(), action: vi.fn() } }));
vi.mock("../api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api")>()),
  getChat: vi.fn(async (id: string) => ({ id, title: "Work", folder: "/tmp", is_git_repo: true, metadata: "{}" })),
  getChatTree: vi.fn(async (id: string) => ({
    targetChatId: id,
    rootChatId: id,
    ancestors: [],
    tree: { chatId: id, title: "Work", provider: "claude-code", status: "stopped", folder: "/tmp", createdAt: "", updatedAt: "", children: [] },
  })),
  getMessages: vi.fn(async () => MESSAGES),
  getPending: vi.fn(async () => null),
  getActivity: vi.fn(async () => ({ activities: [], conditionWatch: null, awaitingChildren: 0 })),
  markAsRead: vi.fn(async () => ({})),
  getSlashCommandsAndPlugins: vi.fn(async () => ({ slashCommands: [], plugins: [] })),
  getSystemInfo: vi.fn(async () => ({})),
  getMcpTools: vi.fn(async () => ({ tools: [], servers: [] })),
  listKeywords: vi.fn(async () => ({ keywords: [] })),
  getNewChatInfo: vi.fn(async () => ({ folder: "/tmp", slash_commands: [], plugins: [] })),
  respondToChat: vi.fn(() => new Promise(() => {})),
  stopChat: vi.fn(async () => ({ stopped: true })),
}));
vi.mock("../contexts/SessionContext", () => ({ useIsSessionActive: () => null, useMetadataVersion: () => 0 }));
vi.mock("../components/PromptInput", () => ({ default: () => <textarea aria-label="Composer" /> }));
vi.mock("../components/GitDiffView", () => ({ default: () => <div /> }));
vi.mock("../components/ChatDebugPanel", () => ({ default: () => <div /> }));

const tree = () => (
  <MemoryRouter initialEntries={["/chat/c1"]}>
    <Routes>
      <Route path="/chat/:id" element={<Chat />} />
    </Routes>
  </MemoryRouter>
);

const header = () => screen.getByRole("button", { name: /2 actions · 1 thinking/ });
const bashRow = () => screen.queryByText(/ls -la/);

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { value: 1200, configurable: true });
  Element.prototype.scrollTo = vi.fn();
  Element.prototype.scrollIntoView = vi.fn();
  for (const name of ["IntersectionObserver", "ResizeObserver"])
    vi.stubGlobal(
      name,
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, json: async () => ({}) })),
  );
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it("folds the run between the messages into one collapsed summary row", async () => {
  render(tree());
  await screen.findByText("looked at it");
  expect(screen.getByText("please look")).toBeTruthy();
  expect(header().getAttribute("aria-expanded")).toBe("false");
  expect(header().textContent?.replace(/\u00a0/g, " ")).toContain("Bash 1 · Read 1");
  expect(bashRow()).toBeNull();
  expect(screen.queryByText(/Thinking \(encrypted\)/)).toBeNull();
});

it("remembers a toggle for this chat across a remount (a refresh)", async () => {
  const first = render(tree());
  await screen.findByText("looked at it");
  fireEvent.click(header());
  expect(header().getAttribute("aria-expanded")).toBe("true");
  expect(bashRow()).toBeTruthy();
  expect(Object.values(getActionGroupStates("c1"))).toEqual([true]);
  first.unmount();

  render(tree());
  await screen.findByText("looked at it");
  expect(header().getAttribute("aria-expanded")).toBe("true");
  expect(bashRow()).toBeTruthy();
});

it("starts groups open under the Expanded setting, and follows a change while mounted", async () => {
  saveAgentActionsDisplay("expanded");
  render(tree());
  await screen.findByText("looked at it");
  expect(header().getAttribute("aria-expanded")).toBe("true");
  expect(bashRow()).toBeTruthy();
  expect(screen.getByText(/Thinking \(encrypted\)/)).toBeTruthy();

  act(() => saveAgentActionsDisplay("collapsed"));
  expect(header().getAttribute("aria-expanded")).toBe("false");
  expect(bashRow()).toBeNull();
});

it("opens a closed group when a jump targets a row inside it", async () => {
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0));
  const { container } = render(tree());
  await screen.findByText("looked at it");
  const transcript = container.querySelector<HTMLElement>("[data-message-index='0']")!.parentElement!.closest<HTMLElement>("div[style*='overflow']")!;
  // Index 4 is the Read call, folded and not the group's first row.
  expect(transcript.querySelector("[data-message-index='4']")).toBeNull();
  let found = false;
  act(() => {
    found = flashMessage(transcript, 4);
  });
  expect(found).toBe(true);
  expect(await screen.findByText(/a\.ts/)).toBeTruthy();
  expect(transcript.querySelector("[data-message-index='4']")).toBeTruthy();
  // A jump is not a choice the user made: nothing is remembered.
  expect(getActionGroupStates("c1")).toEqual({});
});

/**
 * Layout is faked: jsdom has none. The header reports `headerTops` in turn
 * (before the toggle, then after it), the Hide row a fixed spot, and the
 * transcript's scrollTop is a plain number the test can read.
 */
function fakeLayout(container: HTMLElement, headerTops: number[], hideTop = 0) {
  let scrollTop = 1000;
  Object.defineProperty(container, "scrollTop", {
    configurable: true,
    get: () => scrollTop,
    set: (v: number) => {
      scrollTop = v;
    },
  });
  const original = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const top = this.hasAttribute("aria-expanded")
      ? headerTops.length > 1
        ? headerTops.shift()!
        : headerTops[0]
      : this.dataset.testid === "action-group-hide"
        ? hideTop
        : null;
    return top === null ? original.call(this) : ({ top, bottom: top + 30, left: 0, right: 390, width: 390, height: 30, x: 0, y: top } as DOMRect);
  });
  return {
    get scrollTop() {
      return scrollTop;
    },
    reset() {
      scrollTop = 1000;
    },
  };
}

const transcriptOf = (container: HTMLElement) =>
  container.querySelector<HTMLElement>("[data-message-index='0']")!.parentElement!.closest<HTMLElement>("div[style*='overflow']")!;
const jumpToBottom = () => screen.queryByTitle("Scroll to bottom and resume auto-scroll");

it("releases the bottom pin on a toggle and keeps the tapped header where it was", async () => {
  const { container } = render(tree());
  await screen.findByText("looked at it");
  expect(jumpToBottom()).toBeNull(); // latched to the bottom
  // Opening adds rows above the bottom: the header would move from 78 to 600.
  const layout = fakeLayout(transcriptOf(container), [78, 600]);
  act(() => {
    layout.reset();
  });
  fireEvent.click(header());
  expect(header().getAttribute("aria-expanded")).toBe("true");
  expect(layout.scrollTop).toBe(1000 + (600 - 78));
  expect(jumpToBottom()).toBeTruthy(); // unlatched
});

it("closes an open group from its end, bringing the header to where the Hide row was", async () => {
  saveAgentActionsDisplay("expanded");
  const { container } = render(tree());
  await screen.findByText("looked at it");
  // After collapsing, the header (far above) would sit at -900; the Hide row was at 500.
  const layout = fakeLayout(transcriptOf(container), [-900], 500);
  act(() => {
    layout.reset();
  });
  fireEvent.click(screen.getByRole("button", { name: "Hide 2 actions" }));
  expect(header().getAttribute("aria-expanded")).toBe("false");
  expect(bashRow()).toBeNull();
  expect(layout.scrollTop).toBe(1000 + (-900 - 500));
  expect(getActionGroupStates("c1")).toEqual({ [header().closest("[data-action-group-key]")!.getAttribute("data-action-group-key")!]: false });
});
