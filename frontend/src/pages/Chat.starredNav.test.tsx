/**
 * Where the starred-message arrows sit on the real chat page: segments of the
 * header's arrow group (the action bar on mobile, the aside's own header in the
 * panel), never floating over the transcript.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryRouter } from "../testing/router";
import { Route, Routes } from "react-router";
import Chat from "./Chat";
import { starKeysByIndex } from "../utils/starredMessages";
import type { ParsedMessage } from "../api";

const fixture = vi.hoisted(() => ({ messages: [] as unknown[], starred: {} as Record<string, string[]> }));

vi.mock("../api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api")>()),
  getChat: vi.fn(async (id: string) => ({
    id,
    title: id,
    folder: "/tmp",
    is_git_repo: false,
    metadata: JSON.stringify({ starredMessages: fixture.starred[id] ?? [], starredMessagesRev: 1 }),
  })),
  getChatTree: vi.fn(async (id: string) => {
    const node = (chatId: string, extra: object = {}) => ({ chatId, title: chatId, status: "stopped", folder: "/tmp", children: [], ...extra });
    return { targetChatId: id, rootChatId: "c1", ancestors: [], tree: node("c1", { children: [node("aside-1", { role: "aside" })] }) };
  }),
  getMessages: vi.fn(async () => fixture.messages),
  getPending: vi.fn(async () => null),
  getActivity: vi.fn(async () => ({ activities: [], conditionWatch: null, awaitingChildren: 0 })),
  markAsRead: vi.fn(async () => ({})),
  getSlashCommandsAndPlugins: vi.fn(async () => ({ slashCommands: [], plugins: [] })),
  getSystemInfo: vi.fn(async () => ({})),
  getMcpTools: vi.fn(async () => ({ tools: [], servers: [] })),
  listKeywords: vi.fn(async () => ({ keywords: [] })),
  stopChat: vi.fn(async () => ({ stopped: true })),
}));
vi.mock("../contexts/SessionContext", () => ({
  useSessionContext: () => ({ awaitingChatIds: new Set<string>() }),
  useIsSessionActive: () => null,
  useMetadataVersion: () => 0,
}));
vi.mock("../components/PromptInput", () => ({ default: () => <textarea aria-label="Composer" /> }));
vi.mock("../components/GitDiffView", () => ({ default: () => null }));
vi.mock("../components/ChatDebugPanel", () => ({ default: () => null }));

/** `turns` question/answer pairs. */
const conversation = (turns: number) =>
  Array.from({ length: turns }, (_, i) => [
    { role: "user", type: "text", content: `question ${i}`, timestamp: `2026-01-01T10:0${i}:00.000Z` },
    { role: "assistant", type: "text", content: `answer ${i}`, timestamp: `2026-01-01T10:0${i}:30.000Z` },
  ]).flat() as ParsedMessage[];

function seed(turns: number, starredIndices: number[], chatId = "c1") {
  const messages = conversation(turns);
  const keys = starKeysByIndex(messages);
  fixture.messages = messages;
  fixture.starred = { [chatId]: starredIndices.map((i) => keys.get(i)!) };
}

async function mount(url = "/chat/c1") {
  render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path="/chat/:id" element={<Chat />} />
      </Routes>
    </MemoryRouter>,
  );
  await screen.findAllByText("answer 0");
}

const starGroups = () => screen.queryAllByRole("group", { name: "Starred messages" });
const buttonTitles = (el: Element) => [...el.querySelectorAll("button")].map((b) => b.title);
const USER_ARROWS = ["Jump to top", "Previous user message", "Next user message", "Jump to bottom"];
const STAR_ARROWS = ["Previous starred message", "Next starred message"];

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
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it("follows the user-message arrows in the desktop header's group, and navigates from there", async () => {
  seed(2, [1, 3]);
  await mount();
  await waitFor(() => expect(starGroups()).toHaveLength(1));
  const [stars] = starGroups();
  expect(stars.closest(".chat-header-actions")).toBeTruthy();
  expect(buttonTitles(stars.parentElement!)).toEqual([...USER_ARROWS, ...STAR_ARROWS]);
  expect(stars.style.borderLeft).toContain("var(--border)");

  // No layout in jsdom: "previous" starts from the last star.
  fireEvent.click(within(stars).getByRole("button", { name: "Previous starred message" }));
  expect(within(stars).getByTestId("starred-position").textContent).toBe("2 / 2");
});

it("steps back and forward through the stars", async () => {
  seed(3, [1, 3, 5]);
  await mount();
  await waitFor(() => expect(starGroups()).toHaveLength(1));
  const position = () => screen.getByTestId("starred-position").textContent;
  const previous = screen.getByRole("button", { name: "Previous starred message" });
  expect(position()).toBe("– / 3");
  fireEvent.click(previous);
  expect(position()).toBe("3 / 3");
  fireEvent.click(previous);
  expect(position()).toBe("2 / 3");
  fireEvent.click(screen.getByRole("button", { name: "Next starred message" }));
  expect(position()).toBe("3 / 3");
});

it("stands alone, with no divider, when there are too few user messages for the other arrows", async () => {
  seed(1, [1]);
  await mount();
  await waitFor(() => expect(starGroups()).toHaveLength(1));
  const [stars] = starGroups();
  expect(stars.closest(".chat-header-actions")).toBeTruthy();
  expect(buttonTitles(stars.parentElement!)).toEqual(STAR_ARROWS);
  expect(stars.style.borderLeft).not.toContain("var(--border)");
});

it("leaves the user-message arrows as they were without stars", async () => {
  seed(2, []);
  await mount();
  expect(buttonTitles(screen.getByTitle("Jump to top").parentElement!)).toEqual(USER_ARROWS);
  expect(starGroups()).toHaveLength(0);
});

it("draws no group at all with neither", async () => {
  seed(1, []);
  await mount();
  expect(screen.queryByTitle("Jump to top")).toBeNull();
  expect(starGroups()).toHaveLength(0);
});

it("stays in every view with its position, but only navigates in the chat view", async () => {
  seed(3, [1, 3, 5]);
  await mount();
  await waitFor(() => expect(starGroups()).toHaveLength(1));
  const [stars] = starGroups();
  const position = () => within(stars).getByTestId("starred-position").textContent;
  const arrows = () => within(stars).getAllByRole("button") as HTMLButtonElement[];
  fireEvent.click(arrows()[0]);
  fireEvent.click(arrows()[0]);
  expect(position()).toBe("2 / 3");
  expect(arrows().map((b) => b.disabled)).toEqual([false, false]);

  fireEvent.click(screen.getByRole("radio", { name: "Show debug metrics" }));
  // The same element, not a remounted copy.
  expect(starGroups()).toEqual([stars]);
  expect(arrows().map((b) => b.disabled)).toEqual([true, true]);
  for (const arrow of arrows()) fireEvent.click(arrow);
  expect(position()).toBe("2 / 3");

  fireEvent.click(screen.getByRole("radio", { name: "Show chat" }));
  expect(starGroups()).toEqual([stars]);
  expect(position()).toBe("2 / 3");
  expect(arrows().map((b) => b.disabled)).toEqual([false, false]);
});

it("sits in the action bar on mobile", async () => {
  Object.defineProperty(window, "innerWidth", { value: 375, configurable: true });
  seed(2, [1]);
  await mount();
  expect(starGroups()).toHaveLength(0);
  fireEvent.click(screen.getByTitle("Show actions"));
  await waitFor(() => expect(starGroups()).toHaveLength(1));
  const [stars] = starGroups();
  const bar = stars.closest(".chat-mobile-action-bar")!;
  expect(buttonTitles(stars.parentElement!)).toEqual([...USER_ARROWS, ...STAR_ARROWS]);
  // Marked to wrap (see index.css), in every view.
  expect(bar.classList.contains("chat-mobile-action-bar-starred")).toBe(true);
  fireEvent.click(screen.getByRole("radio", { name: "Show debug metrics" }));
  expect(bar.classList.contains("chat-mobile-action-bar-starred")).toBe(true);
});

it("leaves the mobile action bar unmarked without stars", async () => {
  Object.defineProperty(window, "innerWidth", { value: 375, configurable: true });
  seed(2, []);
  await mount();
  fireEvent.click(screen.getByTitle("Show actions"));
  expect(screen.getByTitle("Jump to top").closest(".chat-mobile-action-bar")!.className).toBe("chat-mobile-action-bar");
});

it("puts an aside's own stars in the aside's header", async () => {
  seed(2, [1], "aside-1");
  await mount("/chat/c1?aside=aside-1");
  await waitFor(() => expect(starGroups()).toHaveLength(1));
  const [stars] = starGroups();
  expect(stars.closest(".aside-panel-header")).toBeTruthy();
  expect(buttonTitles(stars.parentElement!)).toEqual(STAR_ARROWS);
});
