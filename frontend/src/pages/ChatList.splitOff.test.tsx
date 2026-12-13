// @vitest-environment jsdom
/**
 * "Split off as standalone chat" — removing a child chat's parent link.
 *
 * Offered where a child is the thing on screen: the right-click / long-press
 * menu on an expanded tree's child nodes, and the kebab of a group row fronted
 * by a child (its root not loaded). Never on a root, and never on a native
 * Codex subagent, whose parent is re-read from its rollout. Success refetches
 * the list; a refusal lands in the sidebar's failure banner in the server's
 * words.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "../testing/router";
import { resetChatTreeCollapse } from "../hooks/useChatTreeCollapse";
import type { Chat, ChatListResponse, ChatTreeNode } from "../api";
import { detachChat, getChatTree, listChats, listCards, getDrafts } from "../api";
import ChatList from "./ChatList";

vi.mock("../api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api")>()),
  listChats: vi.fn(),
  listCards: vi.fn(),
  getDrafts: vi.fn(),
  getChatTree: vi.fn(),
  detachChat: vi.fn(),
}));

vi.mock("../contexts/SessionContext", () => ({
  useSessionContext: () => ({
    activeSessions: new Map(),
    connected: true,
    metadataVersion: 0,
    summonedChatIds: new Set<string>(),
    awaitingChatIds: new Set<string>(),
    awaitingBelowChatIds: new Set<string>(),
  }),
}));

vi.mock("../components/SidebarHeader", () => ({ default: () => <div /> }));
vi.mock("../components/NewChatPanel", () => ({ default: () => <div /> }));

const mockListChats = vi.mocked(listChats);
const mockDetach = vi.mocked(detachChat);
const mockGetChatTree = vi.mocked(getChatTree);

const FOLDER = "/home/cybil/projects/callboard";
const SPLIT = "Split off as standalone chat";

function makeChat(id: string, meta: Record<string, unknown> = {}): Chat {
  return {
    id,
    folder: FOLDER,
    displayFolder: FOLDER,
    session_id: `sess-${id}`,
    session_log_path: null,
    metadata: JSON.stringify(meta),
    created_at: "2026-08-20T10:00:00.000Z",
    updated_at: "2026-08-20T11:00:00.000Z",
  } as Chat;
}

function makeNode(chatId: string, title: string, overrides: Partial<ChatTreeNode> = {}): ChatTreeNode {
  return {
    chatId,
    title,
    provider: "claude-code",
    status: "stopped",
    folder: FOLDER,
    createdAt: "2026-08-20T10:00:00.000Z",
    updatedAt: "2026-08-20T11:00:00.000Z",
    children: [],
    ...overrides,
  };
}

function listResponse(chats: Chat[]): ChatListResponse {
  return { chats, hasMore: false, total: chats.length, windowRows: chats.length, stale: false };
}

const ROOT = makeChat("root", { title: "Root thread" });
const CHILD = makeChat("child", { title: "Helper", parentChatId: "root", rootChatId: "root", chatRole: "subagent" });

async function renderAndExpand(children: ChatTreeNode[] = [makeNode("child", "Helper", { role: "subagent" })]) {
  mockGetChatTree.mockResolvedValue({ targetChatId: "root", rootChatId: "root", ancestors: [], tree: makeNode("root", "Root thread", { children }) });
  render(
    <MemoryRouter>
      <ChatList onRefresh={() => {}} />
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByTitle("Expand chat tree"));
  await screen.findByText(children[0].title!);
}

/** An expanded tree's node row, by chat id. */
const nodeRow = (chatId: string) => screen.getAllByTestId("chat-tree-node").find((el) => el.dataset.chatId === chatId)!;

beforeEach(() => {
  vi.mocked(listCards).mockResolvedValue({ cards: [] });
  vi.mocked(getDrafts).mockResolvedValue([]);
  mockListChats.mockResolvedValue(listResponse([ROOT, CHILD]));
});

afterEach(() => {
  // Opened tree cards persist in a module-level store; start each test with every card closed.
  localStorage.removeItem("callboard-chat-tree-cards-expanded");
  resetChatTreeCollapse();
  cleanup();
  vi.clearAllMocks();
});

describe("ChatList split off — tree node context menu", () => {
  it("offers the action on a child node and calls the API, then refetches the list", async () => {
    mockDetach.mockResolvedValue({ ...CHILD, metadata: JSON.stringify({ title: "Helper" }) });
    await renderAndExpand();
    const callsBefore = mockListChats.mock.calls.length;

    fireEvent.contextMenu(nodeRow("child"), { clientX: 40, clientY: 60 });
    const entry = await screen.findByText(SPLIT);
    await act(async () => {
      fireEvent.click(entry);
    });

    expect(mockDetach).toHaveBeenCalledWith("child");
    expect(screen.queryByText(SPLIT)).toBeNull();
    await waitFor(() => expect(mockListChats.mock.calls.length).toBeGreaterThan(callsBefore));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("does not offer it on the tree's root node", async () => {
    await renderAndExpand();
    const root = nodeRow("root");
    const event = fireEvent.contextMenu(root);
    expect(screen.queryByText(SPLIT)).toBeNull();
    // Unhandled, so the browser's own menu is left alone.
    expect(event).toBe(true);
  });

  it("does not offer it on a native Codex subagent", async () => {
    await renderAndExpand([
      makeNode("child", "Helper", {
        provider: "codex",
        nativeAgent: { parentThreadId: "t", lifecycle: "complete", management: "read-only", controlNote: "read-only" },
      }),
    ]);
    fireEvent.contextMenu(nodeRow("child"));
    expect(screen.queryByText(SPLIT)).toBeNull();
  });

  it("shows the entry as pending and disabled while the split is in flight, and sends one request", async () => {
    let finish!: (chat: Chat) => void;
    mockDetach.mockReturnValue(new Promise<Chat>((resolve) => (finish = resolve)));
    await renderAndExpand();

    fireEvent.contextMenu(nodeRow("child"));
    fireEvent.click(await screen.findByText(SPLIT));
    fireEvent.contextMenu(nodeRow("child"));
    const pending = (await screen.findByText("Splitting off…")).closest("button")!;
    expect(pending.disabled).toBe(true);
    fireEvent.click(pending);
    expect(mockDetach).toHaveBeenCalledTimes(1);

    await act(async () => finish(CHILD));
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.contextMenu(nodeRow("child"));
    expect((await screen.findByText(SPLIT)).closest("button")!.disabled).toBe(false);
  });

  it("closes on Escape without calling the API", async () => {
    await renderAndExpand();
    fireEvent.contextMenu(nodeRow("child"));
    await screen.findByText(SPLIT);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByText(SPLIT)).toBeNull();
    expect(mockDetach).not.toHaveBeenCalled();
  });

  it("says why when the server refuses", async () => {
    mockDetach.mockRejectedValue(new Error("This chat has no parent — it is already a standalone chat"));
    await renderAndExpand();
    fireEvent.contextMenu(nodeRow("child"));
    await act(async () => {
      fireEvent.click(await screen.findByText(SPLIT));
    });
    const banner = await screen.findByRole("alert");
    expect(banner.textContent).toContain('"Helper" could not be split off');
    expect(banner.textContent).toContain("already a standalone chat");
  });
});

describe("ChatList split off — row kebab", () => {
  /** The row element ChatListItem renders as its root — see ChatList.editTitle.test.tsx. */
  const rowOf = (title: string) => screen.getByText(title).parentElement!.parentElement!.parentElement!;
  const openKebab = (title: string) => {
    fireEvent.mouseEnter(rowOf(title));
    fireEvent.click(screen.getByTitle("Chat actions"));
  };

  it("offers it on a row fronted by a child whose root is not loaded, naming that chat", async () => {
    mockDetach.mockResolvedValue(CHILD);
    mockListChats.mockResolvedValue(listResponse([CHILD]));
    render(
      <MemoryRouter>
        <ChatList onRefresh={() => {}} />
      </MemoryRouter>,
    );
    await screen.findByText("Helper");
    openKebab("Helper");
    // The group row stands for the whole group, so the entry names the chat.
    const entry = screen.getByRole("menuitem", { name: /Split off “Helper”/ });
    await act(async () => {
      fireEvent.click(entry);
    });
    expect(mockDetach).toHaveBeenCalledWith("child");
  });

  it("does not offer it on a row fronted by a native Codex child", async () => {
    mockListChats.mockResolvedValue(
      listResponse([
        makeChat("native", {
          title: "Codex helper",
          provider: "codex",
          parentChatId: "root",
          nativeAgent: { parentThreadId: "t", lifecycle: "complete", management: "read-only", controlNote: "read-only" },
        }),
      ]),
    );
    render(
      <MemoryRouter>
        <ChatList onRefresh={() => {}} />
      </MemoryRouter>,
    );
    await screen.findByText("Codex helper");
    openKebab("Codex helper");
    expect(screen.getByText("Delete")).toBeTruthy();
    expect(screen.queryByText(/Split off/)).toBeNull();
  });

  it("does not offer it on a standalone chat", async () => {
    mockListChats.mockResolvedValue(listResponse([makeChat("solo", { title: "Solo" })]));
    render(
      <MemoryRouter>
        <ChatList onRefresh={() => {}} />
      </MemoryRouter>,
    );
    await screen.findByText("Solo");
    openKebab("Solo");
    expect(screen.getByText("Delete")).toBeTruthy();
    expect(screen.queryByText(/Split off/)).toBeNull();
  });

  it("does not offer it on a group row fronted by its root", async () => {
    render(
      <MemoryRouter>
        <ChatList onRefresh={() => {}} />
      </MemoryRouter>,
    );
    await screen.findByText("Root thread");
    openKebab("Root thread");
    expect(screen.getByText("Delete")).toBeTruthy();
    expect(screen.queryByText(/Split off/)).toBeNull();
  });
});
