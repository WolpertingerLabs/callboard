/**
 * An attachment upload the daemon refuses (a disk quota, too many uploads at
 * once) stops the send: the message is not sent without its attachments, the
 * daemon's reason is shown above the composer, and the text and files go
 * back into it. A normal upload still sends with its ids. Harness as
 * Chat.quoteTray.test.tsx, with a composer stub that sends one file.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryRouter } from "../testing/router";
import { Route, Routes } from "react-router";
import Chat from "./Chat";

const addedBack: File[][] = [];

vi.mock("../api/computerUse", () => ({ computerUseClient: { status: vi.fn(), open: vi.fn(), observe: vi.fn(), control: vi.fn(), action: vi.fn() } }));
vi.mock("../api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api")>()),
  getChat: vi.fn(async (id: string) => ({ id, title: "Work", folder: "/tmp", is_git_repo: true, metadata: "{}", slash_commands: [] })),
  getChatTree: vi.fn(async (id: string) => ({
    targetChatId: id,
    rootChatId: id,
    ancestors: [],
    tree: { chatId: id, title: "Work", provider: "claude-code", status: "stopped", folder: "/tmp", createdAt: "", updatedAt: "", children: [] },
  })),
  getMessages: vi.fn(async () => [{ role: "assistant", type: "text", content: "hello", timestamp: "2026-01-01T10:00:00.000Z" }]),
  getPending: vi.fn(async () => null),
  getActivity: vi.fn(async () => ({ activities: [], conditionWatch: null, awaitingChildren: 0 })),
  markAsRead: vi.fn(async () => ({})),
  getSlashCommandsAndPlugins: vi.fn(async () => ({ slashCommands: [], plugins: [] })),
  getSystemInfo: vi.fn(async () => ({})),
  getMcpTools: vi.fn(async () => ({ tools: [], servers: [] })),
  listKeywords: vi.fn(async () => ({ keywords: [] })),
  getNewChatInfo: vi.fn(async () => ({ folder: "/tmp", slash_commands: [], plugins: [] })),
  stopChat: vi.fn(async () => ({ stopped: true })),
}));
vi.mock("../contexts/SessionContext", () => ({ useIsSessionActive: () => null, useMetadataVersion: () => 0 }));
vi.mock("../components/PromptInput", async (importOriginal) => {
  const { useEffect, useState } = await import("react");
  type Update = string | ((current: string) => string);
  function PromptInputStub({
    onSend,
    onSetValue,
    onAddImages,
  }: {
    onSend: (prompt: string, images?: File[]) => void;
    onSetValue?: (setter: (value: Update) => void) => void;
    onAddImages?: (adder: (files: File[]) => void) => void;
  }) {
    const [text, setText] = useState("");
    useEffect(() => {
      onSetValue?.(() => (value: Update) => setText((cur) => (typeof value === "function" ? value(cur) : value)));
    }, [onSetValue]);
    useEffect(() => {
      onAddImages?.(() => (files: File[]) => addedBack.push(files));
    }, [onAddImages]);
    return (
      <div>
        <input aria-label="Composer" value={text} onChange={(e) => setText(e.target.value)} />
        <button
          type="button"
          onClick={() => {
            onSend(text, [new File(["notes"], "notes.txt", { type: "text/plain" })]);
            setText("");
          }}
        >
          send
        </button>
      </div>
    );
  }
  const real = await importOriginal<typeof import("../components/PromptInput")>();
  return { default: PromptInputStub, parseLeadingCommand: real.parseLeadingCommand };
});
vi.mock("../components/GitDiffView", () => ({ default: () => <div /> }));
vi.mock("../components/ChatDebugPanel", () => ({ default: () => <div /> }));

let uploadReply: "full" | "ok" | "partial" = "full";
const FULL = "Attachment storage is full (10 GB of 10 GB used). Delete attachments you no longer need, or raise CALLBOARD_UPLOADS_TOTAL_MB.";

const messagePosts = () => vi.mocked(fetch).mock.calls.filter(([url, init]) => String(url) === "/api/chats/original/message" && init?.method === "POST");

beforeEach(() => {
  addedBack.length = 0;
  uploadReply = "full";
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
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/chats/original/images" && init?.method === "POST") {
        if (uploadReply === "full") return { ok: false, status: 507, json: async () => ({ error: FULL, code: "upload_store_full" }) };
        if (uploadReply === "partial")
          return {
            ok: true,
            status: 200,
            json: async () => ({ success: true, images: [{ id: "22222222-2222-4222-8222-222222222222" }], errors: ["Failed to store b.txt: disk"] }),
          };
        return { ok: true, status: 200, json: async () => ({ success: true, images: [{ id: "11111111-1111-4111-8111-111111111111" }] }) };
      }
      if (url === "/api/chats/original/message" && init?.method === "POST") {
        return { ok: true, status: 200, body: new ReadableStream({ start: (c) => c.close() }), json: async () => ({}) };
      }
      return { ok: true, json: async () => ({}) };
    }),
  );
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const tree = () => (
  <MemoryRouter initialEntries={["/chat/original"]}>
    <Routes>
      <Route path="/chat/:id" element={<Chat />} />
    </Routes>
  </MemoryRouter>
);
const composer = () => screen.getByLabelText("Composer") as HTMLInputElement;

it("a refused upload is not sent; the reason shows and the text and file come back", async () => {
  render(tree());
  await screen.findByText("hello");
  fireEvent.change(composer(), { target: { value: "look at this" } });
  fireEvent.click(screen.getByRole("button", { name: "send" }));

  expect((await screen.findByRole("alert")).textContent).toBe(`Attachments not sent: ${FULL}`);
  await waitFor(() => expect(composer().value).toBe("look at this"));
  expect(addedBack.map((files) => files.map((f) => f.name))).toEqual([["notes.txt"]]);
  expect(messagePosts()).toHaveLength(0);
});

it("a normal upload still sends with its ids", async () => {
  uploadReply = "ok";
  render(tree());
  await screen.findByText("hello");
  fireEvent.change(composer(), { target: { value: "look at this" } });
  fireEvent.click(screen.getByRole("button", { name: "send" }));
  await waitFor(() => expect(messagePosts()).toHaveLength(1));
  expect(JSON.parse(String(messagePosts()[0][1]!.body)).imageIds).toEqual(["11111111-1111-4111-8111-111111111111"]);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("a partly failed upload is refused the same way: nothing sent, the reason shown, the composer restored", async () => {
  uploadReply = "partial";
  render(tree());
  await screen.findByText("hello");
  fireEvent.change(composer(), { target: { value: "two files" } });
  fireEvent.click(screen.getByRole("button", { name: "send" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Attachments not sent: Failed to store b.txt: disk");
  await waitFor(() => expect(composer().value).toBe("two files"));
  expect(addedBack).toHaveLength(1);
  expect(messagePosts()).toHaveLength(0);
});
