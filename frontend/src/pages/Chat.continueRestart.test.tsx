// @vitest-environment jsdom
/**
 * The single-chat Continue for a chat a Callboard restart cut off
 * (`interruptedByRestartAt`): offered without a Stop on record, it asks the
 * daemon to continue the chat (`POST /chats/interrupted/continue`), which
 * picks the prompt and applies every refusal, and the page never sends a
 * prompt of its own. The run the daemon starts is attached to through the
 * session poll, as any run started elsewhere. A persisted restart briefing
 * renders as the compact "Continued after Callboard restarted" divider.
 *
 * Harness after Chat.continueRace.test.tsx.
 */
import { useSyncExternalStore } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryRouter } from "../testing/router";
import { Route, Routes } from "react-router";
import Chat from "./Chat";
import { continueInterruptedChats, getChat, getInterruptedChats, getMessages, getPending } from "../api";
import type { ParsedMessage } from "../api";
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
  continueInterruptedChats: vi.fn(async (ids: string[]) => ({ accepted: ids, skipped: [] })),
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
  vi.mocked(continueInterruptedChats).mockImplementation((async (ids: string[]) => ({ accepted: ids, skipped: [] })) as never);
  vi.mocked(getInterruptedChats).mockImplementation((async () => ({ groups: [], total: 0 })) as never);
  vi.mocked(getMessages).mockImplementation((async () => TRANSCRIPT) as never);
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

function listing(over: Record<string, unknown> = {}) {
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
            continuePrompt: BRIEFING,
            ...over,
          },
        ],
      },
    ],
  };
}

const button = () => screen.getByTestId("continue-after-interrupt") as HTMLButtonElement;
const note = () => screen.getByTestId("continue-note").textContent;
const NOT_FLAGGED = async (id: string) => ({ id, title: "Done", folder: "/tmp/project", is_git_repo: false, metadata: "{}" });

async function clickContinue() {
  await act(async () => {
    fireEvent.click(await screen.findByTestId("continue-after-interrupt"));
  });
}

it("offers Continue for a chat a restart cut off, with no Stop on record", async () => {
  await mount();
  await screen.findByTestId("continue-after-interrupt");
  expect(screen.getByText(/Callboard stopped while this was running/)).toBeTruthy();
});

it("asks the daemon to continue it, sends no prompt of its own, and attaches to the run the daemon starts", async () => {
  let accept!: (v: unknown) => void;
  vi.mocked(continueInterruptedChats).mockImplementationOnce(() => new Promise((r) => (accept = r)) as never);
  await mount();
  await clickContinue();
  expect(continueInterruptedChats).toHaveBeenCalledWith(["c1"]);
  // In flight: disabled and saying so, so a second click can't ask twice.
  expect(button().disabled).toBe(true);
  expect(button().textContent).toContain("Continuing…");
  fireEvent.click(button());
  expect(continueInterruptedChats).toHaveBeenCalledTimes(1);

  await act(async () => accept({ accepted: ["c1"], skipped: [] }));
  expect(button().textContent).toContain("Continuing…");

  // The daemon's run registers; the session poll says so, and the page connects to it.
  act(() => registry.set("c1", { type: "web", startedAt: 2 }));
  await waitFor(() => expect(stream).not.toBeNull());
  expect(screen.queryByTestId("continue-after-interrupt")).toBeNull();
  expect(posts).toEqual([]);
});

it("re-reads a stale record when the daemon says the chat is no longer cut off, so the button goes", async () => {
  vi.mocked(continueInterruptedChats).mockResolvedValueOnce({ accepted: [], skipped: [{ chatId: "c1", reason: "not_interrupted" }] } as never);
  await mount();
  const reads = vi.mocked(getChat).mock.calls.length;
  vi.mocked(getChat).mockImplementation(NOT_FLAGGED as never);
  await clickContinue();
  await waitFor(() => expect(vi.mocked(getChat).mock.calls.length).toBeGreaterThan(reads));
  await waitFor(() => expect(screen.queryByTestId("continue-after-interrupt")).toBeNull());
  expect(posts).toEqual([]);
});

it("says why it was skipped, and leaves the button for another try", async () => {
  vi.mocked(continueInterruptedChats).mockResolvedValueOnce({ accepted: [], skipped: [{ chatId: "c1", reason: "running" }] } as never);
  await mount();
  await clickContinue();
  await waitFor(() => expect(note()).toBe("Not continued: it is running right now, or its transcript is still being written — try again shortly"));
  expect(button().disabled).toBe(false);
});

it("waits on a Continue someone else already started", async () => {
  vi.mocked(continueInterruptedChats).mockResolvedValueOnce({ accepted: [], skipped: [{ chatId: "c1", reason: "already_continuing" }] } as never);
  await mount();
  await clickContinue();
  expect(button().disabled).toBe(true);
  expect(button().textContent).toContain("Continuing…");
});

it("shows a failed request and sends nothing in its place", async () => {
  vi.mocked(continueInterruptedChats).mockRejectedValueOnce(new Error("Daemon unreachable"));
  await mount();
  await clickContinue();
  await waitFor(() => expect(note()).toBe("Daemon unreachable"));
  expect(button().disabled).toBe(false);
  expect(posts).toEqual([]);
});

it("shows a start the daemon refused after accepting it", async () => {
  vi.mocked(getInterruptedChats).mockResolvedValue(listing({ continueError: "The branch changed since this chat last ran" }) as never);
  await mount();
  await clickContinue();
  await waitFor(() => expect(note()).toBe("Couldn’t continue: The branch changed since this chat last ran"), { timeout: 4000 });
  expect(button().disabled).toBe(false);
});

it("warns beside Continue when the cut-off run may still be going", async () => {
  vi.mocked(getInterruptedChats).mockResolvedValue(listing({ mayStillBeRunning: true }) as never);
  await mount();
  await waitFor(() =>
    expect(screen.getByTestId("continue-warning").textContent).toBe("May still be running from before the restart — check before continuing."),
  );
  // A warning, not a lock: the user decides.
  expect(button().disabled).toBe(false);
});

it("says a previous_run_alive skip is transient, not an error, and keeps the button", async () => {
  vi.mocked(continueInterruptedChats).mockResolvedValueOnce({ accepted: [], skipped: [{ chatId: "c1", reason: "previous_run_alive" }] } as never);
  await mount();
  // What the list says by then, as the skip does.
  vi.mocked(getInterruptedChats).mockResolvedValue(listing({ previousRunAlive: true }) as never);
  await clickContinue();
  await waitFor(() => expect(note()).toBe("The previous run is still shutting down — try again in a few seconds."));
  expect(screen.getByTestId("continue-note").style.color).toBe("var(--text-muted)");
  expect(button().disabled).toBe(false);
  expect(posts).toEqual([]);
});

it("says the old process hasn't stopped, and to Dismiss or restart, when the daemon says it survived", async () => {
  vi.mocked(getInterruptedChats).mockResolvedValue(listing({ previousRunAlive: true, previousRunSurvived: true }) as never);
  await mount();
  await waitFor(() =>
    expect(note()).toBe(
      "The previous run's process may still be running (it hasn't stopped, or couldn't be checked). Dismiss this chat, or restart Callboard once it's gone.",
    ),
  );
  expect(screen.getByTestId("continue-note").style.color).toBe("var(--error)");
});

it("says so before the click while the old process is being stopped, and clears when it's gone", async () => {
  vi.mocked(getInterruptedChats).mockResolvedValue(listing({ previousRunAlive: true }) as never);
  await mount();
  await waitFor(() => expect(note()).toBe("The previous run is still shutting down — try again in a few seconds."));
  vi.mocked(getInterruptedChats).mockResolvedValue(listing() as never);
  await waitFor(() => expect(note()).toBe(""), { timeout: 4000 });
});

it("takes the restart path when the record carries both a Stop and the restart flag", async () => {
  vi.mocked(getChat).mockImplementation((async (id: string) => ({ ...(await STOPPED_CHAT(id)), stoppedByUserAt: "2026-11-25T09:58:00.000Z" })) as never);
  await mount();
  await clickContinue();
  expect(continueInterruptedChats).toHaveBeenCalledWith(["c1"]);
  expect(posts).toEqual([]);
});

it("re-reads the transcript too when an accepted Continue's run came and went unseen", async () => {
  await mount();
  const reads = vi.mocked(getMessages).mock.calls.length;
  // The run started and finished between two polls: the flag is gone, the transcript has moved on.
  vi.mocked(getChat).mockImplementation(NOT_FLAGGED as never);
  vi.mocked(getMessages).mockResolvedValue([...TRANSCRIPT, { role: "assistant", type: "text", content: "picked it back up and finished" }] as never);
  await clickContinue();
  await waitFor(() => expect(vi.mocked(getMessages).mock.calls.length).toBeGreaterThan(reads), { timeout: 4000 });
  await screen.findByText("picked it back up and finished");
  expect(screen.queryByTestId("continue-after-interrupt")).toBeNull();
});

it("no Continue once the flag is gone", async () => {
  vi.mocked(getChat).mockImplementation(NOT_FLAGGED as never);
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
