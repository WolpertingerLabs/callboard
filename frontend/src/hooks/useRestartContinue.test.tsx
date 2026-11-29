// @vitest-environment jsdom
/**
 * The old-process side of the single-chat restart Continue: how long the hook
 * keeps re-reading the Review list while the previous daemon's process is
 * being stopped, when it gives up, and when it reads again. The bounds are
 * shrunk so the tests run in real time.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { InterruptedChatItem, InterruptedRunsResponse } from "shared/types/interruptedRuns.js";

const h = vi.hoisted(() => ({
  item: null as Partial<InterruptedChatItem> | null,
  getInterruptedChats: vi.fn(),
  continueInterruptedChats: vi.fn(),
}));

vi.mock("../api", () => ({
  getInterruptedChats: h.getInterruptedChats,
  continueInterruptedChats: h.continueInterruptedChats,
}));
vi.mock("../utils/interruptedRuns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/interruptedRuns")>()),
  OLD_PROCESS_READ_MS: 20,
  OLD_PROCESS_MAX_READS: 4,
}));

const { useRestartContinue } = await import("./useRestartContinue");

function listing(): InterruptedRunsResponse {
  if (!h.item) return { groups: [], total: 0 };
  const chat = {
    chatId: "c1",
    title: "C",
    interruptedAt: "2026-11-29T10:00:00.000Z",
    depth: 0,
    folder: "/x",
    hasInterruptedDescendants: false,
    continuePrompt: "p",
    ...h.item,
  };
  return { total: 1, groups: [{ rootChatId: "c1", rootTitle: "C", chats: [chat as InterruptedChatItem] }] };
}

const reads = () => h.getInterruptedChats.mock.calls.length;
const wait = (ms: number) => act(() => new Promise((r) => setTimeout(r, ms)));

function mount(sessionActive = false) {
  return renderHook(
    (p: { sessionActive: boolean }) => useRestartContinue({ chatId: "c1", flagged: true, sessionActive: p.sessionActive, refreshChat: () => {} }),
    {
      initialProps: { sessionActive },
    },
  );
}

beforeEach(() => {
  h.item = {};
  h.getInterruptedChats.mockReset().mockImplementation(async () => listing());
  h.continueInterruptedChats.mockReset();
});

afterEach(() => vi.clearAllMocks());

describe("useRestartContinue — the previous run's process", () => {
  it("re-reads while it is being stopped, and clears when it's gone", async () => {
    h.item = { previousRunAlive: true };
    const { result } = mount();
    await waitFor(() => expect(result.current.oldProcess).toBe("stopping"));
    h.item = {};
    await waitFor(() => expect(result.current.oldProcess).toBeNull());
  });

  it("stops re-reading at the bound and calls it stuck", async () => {
    h.item = { previousRunAlive: true };
    const { result } = mount();
    await waitFor(() => expect(result.current.oldProcess).toBe("stuck"));
    const after = reads();
    await wait(150);
    expect(reads()).toBe(after);
    // The first read; then, once it is known to be alive, a read as the
    // re-reading starts, three ticks, and one last read as it gives up.
    expect(after).toBeLessThanOrEqual(4 + 2);
  });

  it("doesn't re-read at all for a process the daemon says survived", async () => {
    h.item = { previousRunAlive: true, previousRunSurvived: true };
    const { result } = mount();
    await waitFor(() => expect(result.current.oldProcess).toBe("stuck"));
    await wait(150);
    expect(reads()).toBe(1);
  });

  it("shows a previous_run_alive skip through the same state, which clears with the flag (no stale note)", async () => {
    h.item = {};
    h.continueInterruptedChats.mockResolvedValue({ accepted: [], skipped: [{ chatId: "c1", reason: "previous_run_alive" }] });
    const { result } = mount();
    await waitFor(() => expect(reads()).toBe(1));
    h.item = { previousRunAlive: true };
    await act(async () => {
      await result.current.start();
    });
    expect(result.current.state.phase).toBe("idle");
    expect(result.current.oldProcess).toBe("stopping");
    h.item = {};
    await waitFor(() => expect(result.current.oldProcess).toBeNull());
    expect(result.current.state.phase).toBe("idle");
  });

  it("gives a fresh bound to a new previous_run_alive answer after giving up", async () => {
    h.item = { previousRunAlive: true };
    h.continueInterruptedChats.mockResolvedValue({ accepted: [], skipped: [{ chatId: "c1", reason: "previous_run_alive" }] });
    const { result } = mount();
    await waitFor(() => expect(result.current.oldProcess).toBe("stuck"));
    await act(async () => {
      await result.current.start();
    });
    expect(result.current.oldProcess).toBe("stopping");
    h.item = {};
    await waitFor(() => expect(result.current.oldProcess).toBeNull());
  });
});

describe("useRestartContinue — mayStillBeRunning", () => {
  it("is read again when the chat's session ends (the CLI watcher's hold), so a cleared warning goes", async () => {
    h.item = { mayStillBeRunning: true };
    const { result, rerender } = mount(false);
    await waitFor(() => expect(result.current.mayStillBeRunning).toBe(true));
    rerender({ sessionActive: true });
    h.item = {};
    rerender({ sessionActive: false });
    await waitFor(() => expect(result.current.mayStillBeRunning).toBe(false));
  });
});
