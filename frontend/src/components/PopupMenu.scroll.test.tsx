// @vitest-environment jsdom
/**
 * What a new message does to an open sidebar menu, for both menus PopupMenu
 * draws: the row's kebab and the tree node's right-click menu.
 *
 *  - the transcript scrolls itself on every new message, which must not close
 *    a menu in the sidebar beside it;
 *  - the list refresh that follows can scroll the sidebar (the browser clamps
 *    it when the list gets shorter) and reorder the rows. The menu stays open
 *    and goes with its row, whichever of the two moved it.
 *
 * jsdom has no layout and no auto-scroll: the scrolls are dispatched, and the
 * geometry is stubbed.
 */
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "../testing/router";
import { resetChatTreeCollapse } from "../hooks/useChatTreeCollapse";
import { resetChatSectionExpansion } from "../hooks/useChatSectionExpansion";
import type { Chat, ChatTreeNode } from "../api";
import { getChatTree } from "../api";
import ChatTreeList from "./ChatTreeList";

vi.mock("../api", () => ({
  getChatTree: vi.fn(),
  dismissSummon: vi.fn().mockResolvedValue(undefined),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  resetChatTreeCollapse();
  resetChatSectionExpansion();
});

const FOLDER = "/home/cybil/projects/callboard";

function makeChat(id: string, meta: Record<string, unknown>): Chat {
  return {
    id,
    folder: FOLDER,
    displayFolder: FOLDER,
    session_id: `sess-${id}`,
    created_at: "2026-07-28T10:00:00Z",
    updated_at: "2026-07-28T10:00:00Z",
    metadata: JSON.stringify(meta),
  } as Chat;
}

function makeNode(chatId: string, title: string, children: ChatTreeNode[] = []): ChatTreeNode {
  return {
    chatId,
    title,
    provider: "claude-code",
    status: "stopped",
    folder: FOLDER,
    createdAt: "2026-07-28T10:00:00Z",
    updatedAt: "2026-07-28T10:00:00Z",
    children,
  };
}

const LONE = makeChat("lone", { title: "Lone chat" });
const ROOT = makeChat("root", { title: "Root thread" });
const CHILD = makeChat("child", { title: "Helper", parentChatId: "root", rootChatId: "root" });

/** The split view's shape: the sidebar's scroll container beside the transcript's. */
function Page({ chats, children }: { chats: Chat[]; children?: ReactNode }) {
  return (
    <MemoryRouter>
      <div data-testid="sidebar" style={{ overflow: "auto" }}>
        <ChatTreeList
          refreshToken={0}
          chats={chats}
          onChatClick={() => {}}
          onDelete={() => {}}
          onToggleBookmark={() => {}}
          onTogglePin={() => {}}
          cardMenuFor={() => ({})}
          sessionStatusFor={() => undefined}
          onDetach={() => {}}
        />
      </div>
      <div data-testid="transcript" style={{ overflow: "auto" }}>
        {children}
      </div>
    </MemoryRouter>
  );
}

const nodeRow = () => screen.getAllByTestId("chat-tree-node").find((el) => el.dataset.chatId === "child")!;

const MENUS = [
  {
    name: "the row's kebab menu",
    label: "Actions for Lone chat",
    trigger: () => screen.getByTitle("Chat actions"),
    open: async () => {
      fireEvent.mouseOver(screen.getByText("Lone chat"));
      fireEvent.click(screen.getByTitle("Chat actions"));
    },
  },
  {
    name: "the tree node's right-click menu",
    label: "Actions for Helper",
    trigger: nodeRow,
    open: async () => {
      fireEvent.click(await screen.findByTitle("Expand chat tree"));
      await screen.findByText("Helper");
      fireEvent.contextMenu(nodeRow(), { clientX: 40, clientY: 120 });
    },
  },
];

describe.each(MENUS)("$name", ({ label, trigger, open }) => {
  async function renderOpen() {
    vi.mocked(getChatTree).mockResolvedValue({
      targetChatId: "root",
      rootChatId: "root",
      ancestors: [],
      tree: makeNode("root", "Root thread", [makeNode("child", "Helper")]),
    });
    const view = render(<Page chats={[LONE, ROOT, CHILD]} />);
    await open();
    expect(menu()).toBeTruthy();
    return view;
  }
  const menu = () => screen.queryByRole("menu", { name: label });

  it("stays open, focus and all, when a new message scrolls the transcript", async () => {
    const { rerender } = await renderOpen();
    const focused = document.activeElement;
    expect(menu()!.contains(focused)).toBe(true);

    rerender(
      <Page chats={[LONE, ROOT, CHILD]}>
        <p>A new message</p>
      </Page>,
    );
    fireEvent.scroll(screen.getByTestId("transcript"));

    expect(menu()).toBeTruthy();
    expect(document.activeElement).toBe(focused);
  });

  /** Stub the geometry jsdom lacks: a 200px menu, and a trigger at the `top` last set. */
  function stubLayout() {
    const layout = { triggerTop: 100 };
    const rectAt = (top: number, height: number) => ({ top, height, bottom: top + height, left: 0, right: 0, width: 0, x: 0, y: top }) as DOMRect;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this.getAttribute("role") === "menu") return rectAt(parseFloat((this as HTMLElement).style.top), 200);
      return this === trigger() ? rectAt(layout.triggerTop, 20) : rectAt(0, 0);
    });
    return layout;
  }
  const menuTop = () => parseFloat(menu()!.style.top);

  it.each([
    ["the sidebar", () => screen.getByTestId("sidebar")],
    ["the document", () => document],
  ])("stays open and follows its row when %s scrolls", async (_, scroller) => {
    const layout = stubLayout();
    await renderOpen();
    const openedAt = menuTop();

    layout.triggerTop = 116;
    fireEvent.scroll(scroller());
    expect(menuTop()).toBe(openedAt + 16);
  });

  it("follows its row when a list refresh moves it, and stays inside the viewport", async () => {
    const layout = stubLayout();
    const { rerender } = await renderOpen();
    const openedAt = menuTop();
    const refreshTo = (top: number) => {
      layout.triggerTop = top;
      rerender(<Page chats={[ROOT, CHILD, LONE]} />);
      return menuTop();
    };

    expect(refreshTo(155)).toBe(openedAt + 55);
    // Past either edge it stops at the edge, and comes back with the row.
    expect(refreshTo(5000)).toBe(window.innerHeight - 200 - 8);
    expect(refreshTo(-500)).toBe(8);
    expect(refreshTo(100)).toBe(openedAt);
  });

  it("hands focus back on Escape without scrolling the list to the row", async () => {
    await renderOpen();
    const focus = vi.spyOn(trigger(), "focus");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(menu()).toBeNull();
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(document.activeElement).toBe(trigger());
  });

  it("suspends the sidebar's scroll anchoring only while it is open", async () => {
    await renderOpen();
    const anchoring = () => screen.getByTestId("sidebar").style.getPropertyValue("overflow-anchor");
    expect(anchoring()).toBe("none");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(menu()).toBeNull();
    expect(anchoring()).toBe("");
  });
});
