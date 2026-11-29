// @vitest-environment jsdom
/**
 * The single-chat Continue for a chat a Callboard restart cut off
 * (`interruptedByRestartAt`): offered without a Stop on record, it sends the
 * daemon's `continuePrompt` for the chat — the restart briefing when its
 * relatives were cut off too — and the briefing shows as the compact
 * "Continued after Callboard restarted" divider, in flight and persisted.
 *
 * Harness after Chat.continueRace.test.tsx.
 */
import { useSyncExternalStore } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import Chat from "./Chat";
import { getChat, getInterruptedChats, getMessages, getPending } from "../api";
import type { ParsedMessage } from "../api";
import { CONTINUE_PROMPT } from "../utils/continueAfterInterrupt";
import { buildRestartContinuePrompt } from "shared/types/continuePrompt.js";

type Session = { type: "web"; startedAt: number };

const { registry } = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let sessions: Record<string, Session | null> = {};
  return {
    registry: {
      get: (id: string) => sessions[id] ?? null,
      set: (id: string, next: Session | null) => {
        sessions = { ...sessions, [id]: next };
        listeners.forEach((l) => l());
      },
      reset: () => {
        sessions = {};
      },
      subscribe: (l: () => void) => {
        listeners.add(l);
        return () => listeners.delete(l);
      },
    },
  };
});

/** A chat whose last run a Callboard restart cut off. */
const STOPPED_CHAT = vi.hoisted(() => async (id: string) => ({
  id,
  title: "Cut off",
  folder: "/tmp/project",
  is_git_repo: false,
  metadata: "{}",
  interruptedByRestartAt: "2026-11-25T09:59:00.000Z",
}));

const TRANSCRIPT: ParsedMessage[] = [
  { role: "user", type: "text", content: "build it", timestamp: "2026-11-25T10:00:00.000Z" },
  { role: "assistant", type: "text", content: "working on it", timestamp: "2026-11-25T10:00:01.000Z" },
];

vi.mock("../api/computerUse", () => ({ computerUseClient: { status: vi.fn(), open: vi.fn(), observe: vi.fn(), control: vi.fn(), action: vi.fn() } }));
vi.mock("../api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api")>()),
  getChat: vi.fn(STOPPED_CHAT),
  getMessages: vi.fn(async () => TRANSCRIPT),
  getPending: vi.fn(async () => null),
  getInterruptedChats: vi.fn(async () => ({ groups: [], total: 0 })),
  getActivity: vi.fn(async () => ({ activities: [], conditionWatch: null, awaitingChildren: 0 })),
  markAsRead: vi.fn(async () => ({})),
  getSlashCommandsAndPlugins: vi.fn(async () => ({ slashCommands: [], plugins: [] })),
  getSystemInfo: vi.fn(async () => ({})),
  getMcpTools: vi.fn(async () => ({ tools: [], servers: [] })),
  listKeywords: vi.fn(async () => ({ keywords: [] })),
}));
vi.mock("../contexts/SessionContext", () => ({
  useIsSessionActive: (id: string) => useSyncExternalStore(registry.subscribe, () => registry.get(id)),
  useMetadataVersion: () => 0,
}));
const composerFocus = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../components/PromptInput", async () => {
  const { useEffect } = await import("react");
  function PromptInputStub({ onFocusRequest }: { onFocusRequest?: (focus: (() => void) | null) => void }) {
    useEffect(() => {
      onFocusRequest?.(() => () => {
        composerFocus.calls++;
      });
    }, [onFocusRequest]);
    return null;
  }
  return { default: PromptInputStub };
});

/** The server's end of the page's `/stream` connect. */
let stream: { send: (frame: object) => void } | null;
const posts: string[] = [];
/** How the route answers the next POST /message: accept (a silent live run) or refuse. */
let postAnswer: "accept" | "refuse";

beforeEach(() => {
  registry.reset();
  stream = null;
  posts.length = 0;
  postAnswer = "accept";
  composerFocus.calls = 0;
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
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/stream") && !stream) {
        let ctrl!: ReadableStreamDefaultController<Uint8Array>;
        const body = new ReadableStream<Uint8Array>({ start: (c) => (ctrl = c) });
        stream = { send: (frame) => ctrl.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`)) };
        return { ok: true, status: 200, body, json: async () => ({}) };
      }
      if ((init?.method ?? "GET").toUpperCase() === "POST" && url.endsWith("/message")) {
        posts.push(JSON.parse(String(init!.body)).prompt);
        if (postAnswer === "refuse") return { ok: false, status: 500, body: null, json: async () => ({ error: "Daemon said no" }) };
        // The new run: open, and silent for the rest of the test.
        return { ok: true, status: 200, body: new ReadableStream({ start: () => {} }), json: async () => ({}) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.mocked(getChat).mockImplementation(STOPPED_CHAT as never);
  vi.mocked(getPending).mockResolvedValue(null as never);
  vi.unstubAllGlobals();
});

/** Mount on c1, idle: the restart already cut its run off. */
async function mount() {
  render(
    <MemoryRouter initialEntries={["/chat/c1"]}>
      <Routes>
        <Route path="/chat/:id" element={<Chat />} />
      </Routes>
    </MemoryRouter>,
  );
  await screen.findByText("working on it");
}

const BRIEFING = buildRestartContinuePrompt({ resumed: [{ chatId: "k1", title: "Kid" }], pending: [], dismissed: [] });

function listing(continuePrompt: string) {
  return {
    total: 1,
    groups: [
      {
        rootChatId: "c1",
        rootTitle: "Cut off",
        chats: [
          {
            chatId: "c1",
            title: "Cut off",
            interruptedAt: "2026-11-25T09:59:00.000Z",
            depth: 0,
            folder: "/tmp/project",
            hasInterruptedDescendants: true,
            continuePrompt,
          },
        ],
      },
    ],
  };
}

it("offers Continue for a chat a restart cut off, with no Stop on record", async () => {
  await mount();
  await screen.findByTestId("continue-after-interrupt");
  expect(screen.getByText(/Callboard stopped while this was running/)).toBeTruthy();
});

it("sends the daemon's continuePrompt for the chat, and shows it as the restart divider", async () => {
  vi.mocked(getInterruptedChats).mockResolvedValue(listing(BRIEFING) as never);
  await mount();
  await act(async () => {
    fireEvent.click(await screen.findByTestId("continue-after-interrupt"));
  });
  await waitFor(() => expect(posts).toEqual([BRIEFING]));
  expect(screen.getByTestId("continued-divider").textContent).toContain("Continued after Callboard restarted");
  expect(screen.queryByTestId("continue-after-interrupt")).toBeNull();
});

it("falls back to the plain prompt when the lookup fails", async () => {
  vi.mocked(getInterruptedChats).mockRejectedValue(new Error("offline"));
  await mount();
  await act(async () => {
    fireEvent.click(await screen.findByTestId("continue-after-interrupt"));
  });
  await waitFor(() => expect(posts).toEqual([CONTINUE_PROMPT]));
});

it("falls back to the plain prompt when the chat is no longer listed", async () => {
  await mount();
  await act(async () => {
    fireEvent.click(await screen.findByTestId("continue-after-interrupt"));
  });
  await waitFor(() => expect(posts).toEqual([CONTINUE_PROMPT]));
});

it("no Continue once the flag is gone", async () => {
  vi.mocked(getChat).mockImplementation((async (id: string) => ({ id, title: "Done", folder: "/tmp/project", is_git_repo: false, metadata: "{}" })) as never);
  await mount();
  await act(async () => {});
  expect(screen.queryByTestId("continue-after-interrupt")).toBeNull();
});

it("renders a persisted restart briefing as the divider, naming the chats it lists", async () => {
  vi.mocked(getChat).mockImplementation((async (id: string) => ({ id, title: "Done", folder: "/tmp/project", is_git_repo: false, metadata: "{}" })) as never);
  vi.mocked(getMessages).mockResolvedValue([
    ...TRANSCRIPT,
    { role: "user", type: "text", content: BRIEFING, timestamp: "2026-11-25T10:10:00.000Z" },
    { role: "assistant", type: "text", content: "picking it back up", timestamp: "2026-11-25T10:10:01.000Z" },
  ] as never);
  await mount();
  const divider = await screen.findByTestId("continued-divider");
  expect(divider.textContent).toContain("Continued after Callboard restarted");
  expect(divider.textContent).toContain("Resumed with it: Kid");
  expect(screen.queryByText(/Callboard restarted while your previous turn/)).toBeNull();
});
