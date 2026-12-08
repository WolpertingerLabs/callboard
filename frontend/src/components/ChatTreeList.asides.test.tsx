// @vitest-environment jsdom
/**
 * Asides in the sidebar: not rows of their own (they open in their chat's
 * side panel), but a count on their parent's row and on its node in an
 * expanded tree. An aside makes no row a group and is no member of one; an
 * aside whose parent is not in the list is listed like any chat, so it can
 * still be reached.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { resetChatTreeCollapse } from "../hooks/useChatTreeCollapse";
import type { Chat, ChatTreeNode } from "../api";
import { getChatTree } from "../api";
import { resetChatSectionExpansion } from "../hooks/useChatSectionExpansion";
import ChatTreeList, { buildRows } from "./ChatTreeList";

vi.mock("../api", () => ({
  getChatTree: vi.fn(),
  dismissSummon: vi.fn().mockResolvedValue(undefined),
}));

afterEach(() => {
  // Opened tree cards persist in a module-level store; start each test with every card closed.
  localStorage.removeItem("callboard-chat-tree-cards-expanded");
  resetChatTreeCollapse();
  cleanup();
  vi.clearAllMocks();
  localStorage.clear();
  resetChatSectionExpansion();
});

const FOLDER = "/home/cybil/projects/callboard";

function makeChat(id: string, meta: Record<string, unknown> = {}, updatedAt = "2026-07-28T10:00:00Z"): Chat {
  return {
    id,
    folder: FOLDER,
    displayFolder: FOLDER,
    session_id: `sess-${id}`,
    created_at: "2026-07-28T10:00:00Z",
    updated_at: updatedAt,
    metadata: JSON.stringify({ preview: `chat ${id}`, ...meta }),
  } as Chat;
}
const aside = (id: string, parent: string, root = parent) => makeChat(id, { chatRole: "aside", parentChatId: parent, rootChatId: root });

function makeNode(chatId: string, title: string, overrides: Partial<ChatTreeNode> = {}): ChatTreeNode {
  return {
    chatId,
    title,
    provider: "claude-code",
    status: "stopped",
    folder: FOLDER,
    createdAt: "",
    updatedAt: "2026-07-28T10:00:00Z",
    children: [],
    ...overrides,
  };
}

function renderList(chats: Chat[], activeChatId?: string, running: string[] = [], awaiting: string[] = []) {
  return render(
    <MemoryRouter>
      <ChatTreeList
        chats={chats}
        refreshToken={0}
        activeChatId={activeChatId}
        onChatClick={() => {}}
        onDelete={() => {}}
        onToggleBookmark={() => {}}
        onTogglePin={() => {}}
        cardMenuFor={() => ({})}
        sessionStatusFor={(id) => (running.includes(id) ? { active: true, type: "web" } : undefined)}
        isAwaiting={(id) => awaiting.includes(id)}
        liveChatIds={new Set([...running, ...awaiting])}
      />
    </MemoryRouter>,
  );
}

describe("buildRows with asides", () => {
  it("folds a chat's asides into its row: one lone row, counting them, at the aside's recency", () => {
    // The aside is newest (first): the row sits where it would.
    const rows = buildRows([aside("a1", "main"), makeChat("other"), makeChat("main"), aside("a2", "main")]);
    expect(rows.map((r) => r.chat.id)).toEqual(["main", "other"]);
    expect(rows[0]).toMatchObject({ isGroup: false, asideCount: 2 });
    expect(rows[0]!.members.map((m) => m.id)).toEqual(["main"]);
    expect(rows[1]!.asideCount).toBe(0);
  });

  it("keeps a real tree a group, counting the asides of the chat that fronts it", () => {
    const rows = buildRows([
      makeChat("root"),
      makeChat("child", { parentChatId: "root", rootChatId: "root" }),
      aside("a1", "root"),
      aside("a2", "child", "root"),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ isGroup: true, asideCount: 1 });
    expect(rows[0]!.members.map((m) => m.id)).toEqual(["root", "child"]);
  });

  it("lists an aside whose parent is not loaded, as a row of its own", () => {
    const rows = buildRows([aside("a1", "elsewhere"), makeChat("main")]);
    expect(rows.map((r) => r.chat.id)).toEqual(["a1", "main"]);
  });
});

describe("ChatTreeList with asides", () => {
  it("shows the count on the parent's row and no row for the asides", () => {
    renderList([makeChat("main"), aside("a1", "main"), aside("a2", "main")]);
    expect(screen.getByRole("img", { name: "2 asides" })).toBeTruthy();
    expect(screen.queryByText("chat a1")).toBeNull();
    expect(screen.queryByTitle("Expand chat tree")).toBeNull();
  });

  it("folds aside leaves of an expanded tree into a count on their parent's node", async () => {
    vi.mocked(getChatTree).mockResolvedValueOnce({
      targetChatId: "root",
      rootChatId: "root",
      ancestors: [],
      tree: makeNode("root", "Root chat", {
        children: [
          makeNode("child", "Child"),
          makeNode("a1", "Aside: one", { role: "aside" }),
          makeNode("a2", "Aside: parent of a fork", { role: "aside", children: [makeNode("f", "Fork of aside", { role: "fork" })] }),
          makeNode("a3", "Aside: archived", { role: "aside", childArchived: true }),
        ],
      }),
    });
    renderList([makeChat("root"), makeChat("child", { parentChatId: "root", rootChatId: "root" })]);
    (await screen.findByTitle("Expand chat tree")).click();
    await screen.findByText("Child");
    const rootNode = screen.getAllByTestId("chat-tree-node").find((el) => el.getAttribute("data-chat-id") === "root")!;
    // a1 folded; a2 has a child so it stays; a3 is archived (hidden either way).
    expect(within(rootNode).getByRole("img", { name: "1 aside" })).toBeTruthy();
    expect(screen.queryByText("Aside: one")).toBeNull();
    expect(screen.getByText("Aside: parent of a fork")).toBeTruthy();
    expect(screen.queryByText("Aside: archived")).toBeNull();
  });

  it("keeps the node of an aside that is the open chat", async () => {
    vi.mocked(getChatTree).mockResolvedValueOnce({
      targetChatId: "root",
      rootChatId: "root",
      ancestors: [],
      tree: makeNode("root", "Root chat", { children: [makeNode("child", "Child"), makeNode("a1", "Aside: one", { role: "aside" })] }),
    });
    renderList([makeChat("root"), makeChat("child", { parentChatId: "root", rootChatId: "root" })], "a1");
    (await screen.findByTitle("Expand chat tree")).click();
    expect(await screen.findByText("Aside: one")).toBeTruthy();
  });
});

describe("running asides: running chats in their parent's thread", () => {
  it("unfolds a running aside into its lone parent's row, which becomes a group with a running dot", () => {
    const chats = [makeChat("main"), aside("a1", "main"), aside("a2", "main")];
    const rows = buildRows(chats, undefined, true, new Set(["a2"]));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ isGroup: true, asideCount: 1, asideIds: ["a1"] });
    expect(rows[0]!.members.map((m) => m.id)).toEqual(["main", "a2"]);
    expect(rows[0]!.foldedAsides.map((m) => m.id)).toEqual(["a1"]);

    renderList(chats, undefined, ["a2"]);
    // The row's own dot and working count, not just a dot on the aside badge.
    expect(screen.getByTestId("chat-running").getAttribute("title")).toMatch(/1 working in this tree/);
    expect(screen.getByRole("img", { name: "1 aside" })).toBeTruthy();
    expect(screen.getByTitle("Expand chat tree")).toBeTruthy();
  });

  it("unfolds an aside waiting on the user the same way", () => {
    const rows = buildRows([makeChat("main"), aside("a1", "main")], undefined, true, new Set(["a1"]));
    expect(rows[0]).toMatchObject({ isGroup: true, asideCount: 0 });
    expect(rows[0]!.members.map((m) => m.id)).toEqual(["main", "a1"]);
  });

  it("folds it back once it stops", () => {
    const chats = [makeChat("main"), aside("a1", "main")];
    const { rerender } = renderList(chats, undefined, ["a1"]);
    expect(screen.getByTitle("Expand chat tree")).toBeTruthy();
    rerender(
      <MemoryRouter>
        <ChatTreeList
          chats={chats}
          refreshToken={0}
          onChatClick={() => {}}
          onDelete={() => {}}
          onToggleBookmark={() => {}}
          onTogglePin={() => {}}
          cardMenuFor={() => ({})}
          sessionStatusFor={() => undefined}
          liveChatIds={new Set()}
        />
      </MemoryRouter>,
    );
    expect(screen.queryByTitle("Expand chat tree")).toBeNull();
    expect(screen.getByRole("img", { name: "1 aside" })).toBeTruthy();
    expect(screen.queryByTestId("running-dot")).toBeNull();
  });

  it("still folds every aside when no live set is passed", () => {
    const rows = buildRows([makeChat("main"), aside("a1", "main")]);
    expect(rows[0]).toMatchObject({ isGroup: false, asideCount: 1 });
  });

  it("shows a running aside as a node of the expanded tree, not in its parent's count", async () => {
    vi.mocked(getChatTree).mockResolvedValueOnce({
      targetChatId: "root",
      rootChatId: "root",
      ancestors: [],
      tree: makeNode("root", "Root chat", {
        children: [makeNode("child", "Child"), makeNode("a1", "Aside: one", { role: "aside" }), makeNode("a2", "Aside: two", { role: "aside" })],
      }),
    });
    renderList([makeChat("root"), makeChat("child", { parentChatId: "root", rootChatId: "root" })], undefined, ["a1"]);
    (await screen.findByTitle("Expand chat tree")).click();
    expect(await screen.findByText("Aside: one")).toBeTruthy();
    expect(screen.queryByText("Aside: two")).toBeNull();
    const rootNode = screen.getAllByTestId("chat-tree-node").find((el) => el.getAttribute("data-chat-id") === "root")!;
    expect(within(rootNode).getByRole("img", { name: "1 aside" })).toBeTruthy();
    const asideNode = screen.getAllByTestId("chat-tree-node").find((el) => el.getAttribute("data-chat-id") === "a1")!;
    expect(within(asideNode).getByTestId("running-dot")).toBeTruthy();
  });

  it("counts a running aside once in its section's running total, unfolded", () => {
    renderList([makeChat("main", { pinned: true }), aside("a1", "main")], undefined, ["a1"]);
    expect(screen.getByTestId("section-running").getAttribute("title")).toBe("1 running");
  });
});

describe("attention from folded asides (they are not members, but the row speaks for them)", () => {
  const T0 = "2026-07-28T10:00:00Z";
  const T1 = "2026-07-28T11:00:00Z";

  it("rolls an aside's unread reply, summon and recency into a lone parent row", () => {
    const parent = makeChat("main", { lastReadAt: T0 }, T0);
    const unread = makeChat("a1", { chatRole: "aside", parentChatId: "main", rootChatId: "main", lastReadAt: T0 }, T1);
    const called = makeChat(
      "a2",
      { chatRole: "aside", parentChatId: "main", rootChatId: "main", summon: { message: "look", urgency: "urgent", createdAt: T1 } },
      T0,
    );
    const [row] = buildRows([unread, parent, called]);
    expect(row!.members.map((m) => m.id)).toEqual(["main"]);
    expect(row!.activity).toMatchObject({ hasUnread: true, updatedAt: T1, summonChatId: "a2" });

    renderList([unread, parent, called]);
    expect(screen.getByTitle("Unread messages")).toBeTruthy();
    expect(screen.getByRole("img", { name: "2 asides, 1 calling for you, 1 unread" })).toBeTruthy();
    // The row's time is the aside's — the recency that placed it.
    expect(screen.getByText(new RegExp(new Date(T1).toLocaleDateString(undefined, { month: "short", day: "numeric" })))).toBeTruthy();
  });

  it("does not fold the aside that is the open chat: it is a member, in a group with its parent", () => {
    const rows = buildRows([makeChat("main"), aside("a1", "main")], "a1");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ isGroup: true, asideCount: 0 });
    expect(rows[0]!.members.map((m) => m.id).sort()).toEqual(["a1", "main"]);
  });

  it("does not fold an aside with chats of its own, as the tree does not", () => {
    const rows = buildRows([makeChat("main"), aside("a1", "main"), makeChat("f1", { chatRole: "fork", parentChatId: "a1", rootChatId: "main" })]);
    expect(rows[0]).toMatchObject({ isGroup: true, asideCount: 0 });
    expect(rows[0]!.members.map((m) => m.id).sort()).toEqual(["a1", "f1", "main"]);
  });
});

it("folds an aside whose only child is archived and hidden, in the tree as in the row", async () => {
  vi.mocked(getChatTree).mockResolvedValueOnce({
    targetChatId: "root",
    rootChatId: "root",
    ancestors: [],
    tree: makeNode("root", "Root chat", {
      children: [
        makeNode("child", "Child"),
        makeNode("a1", "Aside: with an archived fork", { role: "aside", children: [makeNode("f", "Archived fork", { role: "fork", childArchived: true })] }),
      ],
    }),
  });
  renderList([makeChat("root"), makeChat("child", { parentChatId: "root", rootChatId: "root" })]);
  (await screen.findByTitle("Expand chat tree")).click();
  await screen.findByText("Child");
  const rootNode = screen.getAllByTestId("chat-tree-node").find((el) => el.getAttribute("data-chat-id") === "root")!;
  expect(within(rootNode).getByRole("img", { name: "1 aside" })).toBeTruthy();
  expect(screen.queryByText("Aside: with an archived fork")).toBeNull();
});
