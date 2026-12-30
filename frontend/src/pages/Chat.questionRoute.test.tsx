/**
 * Parent question routing through the real Chat page: the stream handler
 * carries `questionRoute` onto the card, a re-send of the same request
 * (held → escalated) keeps what the user typed, another request starts clean,
 * `promptResolved` (the parent answered) closes it, and `/pending` replays it.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryRouter } from "../testing/router";
import { Route, Routes } from "react-router";
import Chat from "./Chat";
import { computerUseClient as client } from "../api/computerUse";
import { getChat, getPending, respondToChat, updateChatPermissions } from "../api";

const fixture = vi.hoisted(() => ({ native: false, active: { type: "web" }, metadataVersion: 0, meta: {} as Record<string, unknown> }));
vi.mock("../api/computerUse", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/computerUse")>()),
  computerUseClient: { status: vi.fn(), open: vi.fn(), observe: vi.fn(), control: vi.fn(), action: vi.fn() },
}));
vi.mock("../api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api")>()),
  getChat: vi.fn(async (id: string) => ({
    id,
    title: "Computer test",
    folder: "/tmp",
    is_git_repo: true,
    metadata: JSON.stringify(fixture.meta),
  })),
  getMessages: vi.fn(async () => []),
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
  updateChatPermissions: vi.fn(async () => ({})),
}));
vi.mock("../contexts/SessionContext", () => ({ useIsSessionActive: () => fixture.active, useMetadataVersion: () => fixture.metadataVersion }));
vi.mock("../components/PromptInput", () => ({ default: ({ disabled }: { disabled: boolean }) => <textarea aria-label="Composer" disabled={disabled} /> }));
vi.mock("../components/GitDiffView", () => ({ default: () => <div>Git diff view</div> }));
vi.mock("../components/ChatDebugPanel", () => ({ default: () => <div>Debug view</div> }));
const mount = (path = "/chat/c1") =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/chat/new" element={<Chat />} />
        <Route path="/chat/:id" element={<Chat />} />
      </Routes>
    </MemoryRouter>,
  );
beforeEach(() => {
  fixture.native = false;
  fixture.meta = {};
  vi.mocked(getPending).mockReset().mockResolvedValue(null);
  vi.mocked(respondToChat)
    .mockReset()
    .mockImplementation(() => new Promise(() => {}));
  Object.defineProperty(window, "innerWidth", { value: 1200, configurable: true });
  Element.prototype.scrollTo = vi.fn();
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      // The session reads active throughout, so the page attaches to its
      // stream: hold it open, as a live run's would be, until aborted. A
      // stream that failed at once would put the page in the reconnect loop.
      if (String(input).endsWith("/stream"))
        return new Promise((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError"))),
        );
      return { ok: true, json: async () => ({}) };
    }),
  );
  vi.mocked(client.status).mockResolvedValue({
    permission: "allow",
    capabilities: [],
    sessions: [{ id: "s1", kind: "native", controller: null, state: "awaiting_approval", generation: 0 }],
  });
  vi.mocked(client.control).mockResolvedValue({ id: "s1", state: "stopped" });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});
function streamFixture() {
  let emit!: (event: unknown) => void;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: unknown, init?: RequestInit) => {
      if (!String(url).endsWith("/stream")) return { ok: true, json: async () => ({}) };
      return {
        ok: true,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            emit = (event) => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
            init?.signal?.addEventListener("abort", () => {
              try {
                controller.close();
              } catch {
                /* closed */
              }
            });
          },
        }),
      };
    }),
  );
  return { emit: (event: unknown) => emit(event), ready: () => waitFor(() => expect(emit).toBeDefined()) };
}

const QUESTION = [{ question: "Which database?", options: [{ label: "Postgres" }, { label: "SQLite" }] }];
const held = (requestId = "q1") => ({
  type: "user_question",
  requestId,
  questions: QUESTION,
  questionRoute: { parentChatId: "parent-1", mode: "parent_decides", heldForParent: true },
});
const escalated = (requestId = "q1") => ({
  ...held(requestId),
  questionRoute: {
    parentChatId: "parent-1",
    mode: "parent_decides",
    heldForParent: false,
    escalation: { by: "parent", reason: "The parent chat passed this question to you.", note: "Ask the user." },
  },
});
const HELD_TEXT = /Held for the parent chat/;

it("held → escalated under the same requestId keeps the typed answer and swaps the banner for the parent's note", async () => {
  const stream = streamFixture();
  mount();
  await stream.ready();
  act(() => stream.emit(held()));
  await screen.findByText(HELD_TEXT);
  fireEvent.change(screen.getByPlaceholderText("Other..."), { target: { value: "MariaDB" } });
  act(() => stream.emit(escalated()));
  await screen.findByText("Ask the user.", { exact: false });
  expect(screen.queryByText(HELD_TEXT)).toBeNull();
  expect((screen.getByPlaceholderText("Other...") as HTMLInputElement).value).toBe("MariaDB");
});

it("a different requestId is a new question: what was typed for the old one is gone", async () => {
  const stream = streamFixture();
  mount();
  await stream.ready();
  act(() => stream.emit(held("q1")));
  await screen.findByText(HELD_TEXT);
  fireEvent.change(screen.getByPlaceholderText("Other..."), { target: { value: "MariaDB" } });
  act(() => stream.emit(escalated("q2")));
  await screen.findByText("Ask the user.", { exact: false });
  expect((screen.getByPlaceholderText("Other...") as HTMLInputElement).value).toBe("");
});

it("the parent answering (promptResolved) closes the held card", async () => {
  const stream = streamFixture();
  mount();
  await stream.ready();
  act(() => stream.emit(held()));
  await screen.findByText(HELD_TEXT);
  act(() => stream.emit({ type: "message_update", promptResolved: { requestId: "q1", allowed: true, message: "Answered by parent chat" } }));
  await waitFor(() => expect(screen.queryByText("Which database?")).toBeNull());
  expect(screen.queryByText(HELD_TEXT)).toBeNull();
});

it("/pending replays a held question with its banner", async () => {
  vi.mocked(getPending).mockResolvedValue(held() as never);
  mount();
  await screen.findByText(HELD_TEXT);
  expect(screen.getByText("Which database?")).toBeTruthy();
  expect(respondToChat).not.toHaveBeenCalled();
});

it("the permissions modal follows the stored routing once it changes, not this tab's earlier save", async () => {
  fixture.meta = { parentChatId: "parent-1", questionRouting: "parent" };
  const stream = streamFixture();
  mount();
  await stream.ready();
  const open = async () => {
    fireEvent.click((await screen.findAllByTitle("Chat permissions"))[0]);
    return screen.findByRole("radiogroup", { name: "Questions from this chat" });
  };
  await open();
  expect((screen.getByRole("radio", { name: /Parent answers/ }) as HTMLInputElement).checked).toBe(true);
  fireEvent.click(screen.getByRole("radio", { name: /Parent decides/ }));
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(screen.queryByRole("radiogroup", { name: "Questions from this chat" })).toBeNull());
  expect(updateChatPermissions).toHaveBeenCalledWith("c1", expect.anything(), { questionRouting: "parent_decides" });
  await open();
  expect((screen.getByRole("radio", { name: /Parent decides/ }) as HTMLInputElement).checked).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  // Another tab sets it back to the user; this chat's record is re-read when a run ends.
  fixture.meta = { parentChatId: "parent-1" };
  act(() => stream.emit({ type: "message_complete", content: "" }));
  await waitFor(() => expect(vi.mocked(getChat).mock.calls.length).toBeGreaterThan(1));
  await act(async () => {});
  await open();
  expect((screen.getByRole("radio", { name: /Ask me/ }) as HTMLInputElement).checked).toBe(true);
});
