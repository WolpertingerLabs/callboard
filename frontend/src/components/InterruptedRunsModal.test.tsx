// @vitest-environment jsdom
/**
 * The Review list for chats a restart cut off: grouped by tree and indented by
 * depth, everything checked to start, Continue and Dismiss posting exactly the
 * checked ids, and what came back (skips, refusals) shown in place.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "../testing/router";
import type { InterruptedChatItem, InterruptedRunsResponse } from "shared/types/interruptedRuns.js";

const h = vi.hoisted(() => ({
  list: null as unknown as InterruptedRunsResponse,
  getInterruptedChats: vi.fn(),
  continueInterruptedChats: vi.fn(),
  dismissInterruptedChats: vi.fn(),
}));

vi.mock("../api", async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  getInterruptedChats: h.getInterruptedChats,
  continueInterruptedChats: h.continueInterruptedChats,
  dismissInterruptedChats: h.dismissInterruptedChats,
}));

// Shrunk so the bounded re-reads run in real time.
vi.mock("../utils/interruptedRuns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/interruptedRuns")>()),
  OLD_PROCESS_READ_MS: 20,
  OLD_PROCESS_MAX_READS: 4,
  MAY_STILL_BE_RUNNING_REREAD_MS: 60,
}));

const { default: InterruptedRunsModal } = await import("./InterruptedRunsModal");

const item = (chatId: string, over: Partial<InterruptedChatItem> = {}): InterruptedChatItem => ({
  chatId,
  title: `Title ${chatId}`,
  interruptedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
  depth: 0,
  folder: "/repo",
  hasInterruptedDescendants: false,
  continuePrompt: "p",
  ...over,
});

beforeEach(() => {
  h.list = {
    total: 3,
    groups: [
      {
        rootChatId: "p",
        rootTitle: "Parent",
        chats: [
          item("p", { title: "Parent", hasInterruptedDescendants: true }),
          item("k", { title: "Kid", parentChatId: "p", depth: 1, lastToolName: "Bash" }),
        ],
      },
      { rootChatId: "s", rootTitle: "Solo", chats: [item("s", { title: "Solo", continueError: "The branch changed since this chat last ran" })] },
    ],
  };
  h.getInterruptedChats.mockReset().mockImplementation(async () => h.list);
  h.continueInterruptedChats.mockReset().mockResolvedValue({ accepted: ["p", "k"], skipped: [{ chatId: "s", reason: "running" }] });
  h.dismissInterruptedChats.mockReset().mockResolvedValue({ dismissed: ["s"], skipped: [], settledCallbacks: 1 });
});

afterEach(cleanup);

const renderModal = (onClose = () => {}, restoreFocusFallback?: () => HTMLElement | null) =>
  render(
    <MemoryRouter>
      <InterruptedRunsModal onClose={onClose} restoreFocusFallback={restoreFocusFallback} />
    </MemoryRouter>,
  );

const rows = () => screen.getAllByTestId("interrupted-chat-row");

describe("InterruptedRunsModal", () => {
  it("groups by tree, indents by depth, and shows what each was doing", async () => {
    renderModal();
    await waitFor(() => expect(rows()).toHaveLength(3));
    const parent = screen.getByRole("region", { name: "Parent" });
    expect(
      within(parent)
        .getAllByTestId("interrupted-chat-row")
        .map((r) => r.getAttribute("data-depth")),
    ).toEqual(["0", "1"]);
    expect(within(parent).getByText(/was running:/).textContent).toContain("Bash");
    expect(within(parent).getByText("Will be told which of its chats were resumed")).toBeTruthy();
    expect(within(parent).getAllByText(/Cut off 5 minutes ago/)).toHaveLength(2);
    // A one-chat group has no group toggle.
    expect(screen.queryByRole("checkbox", { name: "Select all in Solo" })).toBeNull();
    expect(screen.getByRole("checkbox", { name: "Select all in Parent" })).toBeTruthy();
  });

  it("shows a refused Continue on its row", async () => {
    renderModal();
    await waitFor(() => expect(screen.getByText(/Couldn.t continue: The branch changed/)).toBeTruthy());
  });

  it("checks every chat to start, and Continue posts them all", async () => {
    renderModal();
    await waitFor(() => expect(rows()).toHaveLength(3));
    expect(screen.getAllByRole("checkbox").every((c) => (c as HTMLInputElement).checked)).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /Continue selected/ }));
    await waitFor(() => expect(h.continueInterruptedChats).toHaveBeenCalledWith(["p", "k", "s"]));
    await waitFor(() => expect(screen.getByTestId("interrupted-runs-result").textContent).toContain("Continuing 2 chats."));
    expect(screen.getByTestId("interrupted-runs-result").textContent).toContain(
      "Skipped Solo: it is running right now, or its transcript is still being written — try again shortly",
    );
  });

  it("posts only the checked ids, and the group toggle unchecks its tree", async () => {
    renderModal();
    await waitFor(() => expect(rows()).toHaveLength(3));
    fireEvent.click(screen.getByRole("checkbox", { name: "Select all in Parent" }));
    fireEvent.click(screen.getByRole("button", { name: /Dismiss selected/ }));
    await waitFor(() => expect(h.dismissInterruptedChats).toHaveBeenCalledWith(["s"]));
    await waitFor(() => expect(screen.getByTestId("interrupted-runs-result").textContent).toContain("Dismissed 1 chat."));
    expect(screen.getByTestId("interrupted-runs-result").textContent).toContain("1 chat waiting on them was told they won’t finish.");
  });

  it("keeps an unchecked chat unchecked across a refresh, and checks a new one", async () => {
    renderModal();
    await waitFor(() => expect(rows()).toHaveLength(3));
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Kid" }));
    h.list = { ...h.list, groups: [...h.list.groups, { rootChatId: "n", rootTitle: "New", chats: [item("n", { title: "New" })] }] };
    fireEvent.click(screen.getByRole("button", { name: /Continue selected/ }));
    await waitFor(() => expect(rows()).toHaveLength(4));
    expect(h.continueInterruptedChats).toHaveBeenCalledWith(["p", "s"]);
    expect((screen.getByRole("checkbox", { name: "Select Kid" }) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole("checkbox", { name: "Select New" }) as HTMLInputElement).checked).toBe(true);
  });

  it("disables the actions with nothing checked", async () => {
    renderModal();
    await waitFor(() => expect(rows()).toHaveLength(3));
    for (const c of ["Select all in Parent", "Select Solo"]) fireEvent.click(screen.getByRole("checkbox", { name: c }));
    expect((screen.getByRole("button", { name: /Continue selected/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: /Dismiss selected/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows a chat being continued with a spinner, unchecked, disabled and not counted", async () => {
    h.list.groups[1].chats[0] = item("s", { title: "Solo", continuing: true });
    renderModal();
    await waitFor(() => expect(screen.getByText("Continuing…")).toBeTruthy());
    const box = screen.getByRole("checkbox", { name: "Select Solo" }) as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(box.disabled).toBe(true);
    expect(screen.getByRole("button", { name: "Continue selected (2)" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Dismiss selected/ }));
    await waitFor(() => expect(h.dismissInterruptedChats).toHaveBeenCalledWith(["p", "k"]));
  });

  it("drops chats from the selection once a Continue is starting them, and leaves them out if it is refused", async () => {
    renderModal();
    await waitFor(() => expect(rows()).toHaveLength(3));
    // After Continue the daemon reports all three as starting…
    h.list = {
      ...h.list,
      groups: h.list.groups.map((g) => ({ ...g, chats: g.chats.map((c) => ({ ...c, continuing: true, continueError: undefined })) })),
    };
    fireEvent.click(screen.getByRole("button", { name: /Continue selected/ }));
    await waitFor(() => expect(screen.getAllByText("Continuing…")).toHaveLength(3));
    expect((screen.getByRole("button", { name: /Continue selected/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("checkbox", { name: "Select all in Parent" }) as HTMLInputElement).disabled).toBe(true);
    // …and then one start is refused: it is listed again, not re-checked for a retry nobody chose.
    h.list = {
      ...h.list,
      groups: [h.list.groups[0], { rootChatId: "s", rootTitle: "Solo", chats: [item("s", { title: "Solo", continueError: "branch moved" })] }],
    };
    await waitFor(() => expect(screen.getByText(/Couldn.t continue: branch moved/)).toBeTruthy(), { timeout: 4000 });
    expect((screen.getByRole("checkbox", { name: "Select Solo" }) as HTMLInputElement).checked).toBe(false);
  });

  it("says why auto-continue passed a chat over, an unknown reason included", async () => {
    h.list.groups[1].chats[0] = item("s", { title: "Solo", autoContinueSkippedReason: "refused_at_start" as never });
    h.list.groups[0].chats[1] = item("k", { title: "Kid", depth: 1, autoContinueSkippedReason: "too_old" });
    renderModal();
    await waitFor(() => expect(screen.getByText("Not resumed automatically: refused at start")).toBeTruthy());
    expect(screen.getByText("Not resumed automatically: cut off too long ago")).toBeTruthy();
  });

  it("warns on a row whose run may still be going, and says when its old process is being stopped", async () => {
    h.list.groups[1].chats[0] = item("s", { title: "Solo", mayStillBeRunning: true, autoContinueSkippedReason: "may_still_be_running" });
    h.list.groups[0].chats[1] = item("k", { title: "Kid", depth: 1, previousRunAlive: true, autoContinueSkippedReason: "previous_run_alive" });
    renderModal();
    const solo = await screen.findByRole("region", { name: "Solo" });
    expect(within(solo).getByTestId("may-still-be-running").textContent).toBe("May still be running from before the restart — check before continuing.");
    expect(within(screen.getByRole("region", { name: "Parent" })).getByTestId("previous-run-alive").textContent).toBe(
      "The previous run is still shutting down — try again in a few seconds.",
    );
    // The auto-continue line would only repeat them.
    expect(screen.queryByText(/Not resumed automatically/)).toBeNull();
    // Warnings, not locks: both stay selectable.
    expect((screen.getByRole("checkbox", { name: "Select Solo" }) as HTMLInputElement).checked).toBe(true);
  });

  it("lists a previous_run_alive skip as transient", async () => {
    h.continueInterruptedChats.mockResolvedValue({ accepted: ["p", "k"], skipped: [{ chatId: "s", reason: "previous_run_alive" }] });
    renderModal();
    await waitFor(() => expect(rows()).toHaveLength(3));
    fireEvent.click(screen.getByRole("button", { name: /Continue selected/ }));
    await waitFor(() =>
      expect(screen.getByTestId("interrupted-runs-result").textContent).toContain(
        "Skipped Solo: the previous run is still shutting down — try again in a few seconds",
      ),
    );
  });

  it("lists a previous_run_alive skip for a survived process as stuck, matching its row", async () => {
    h.list.groups[1].chats[0] = item("s", { title: "Solo", previousRunAlive: true, previousRunSurvived: true });
    h.continueInterruptedChats.mockResolvedValue({ accepted: ["p", "k"], skipped: [{ chatId: "s", reason: "previous_run_alive" }] });
    renderModal();
    await waitFor(() => expect(rows()).toHaveLength(3));
    fireEvent.click(screen.getByRole("button", { name: /Continue selected/ }));
    await waitFor(() =>
      expect(screen.getByTestId("interrupted-runs-result").textContent).toContain(
        "Skipped Solo: The previous run's process may still be running (it hasn't stopped, or couldn't be checked). Dismiss this chat, or restart Callboard once it's gone.",
      ),
    );
  });

  it("re-reads the list while an old process is being stopped, since that clears without the count moving", async () => {
    h.list.groups[1].chats[0] = item("s", { title: "Solo", previousRunAlive: true });
    renderModal();
    await screen.findByTestId("previous-run-alive");
    h.list = { ...h.list, groups: [h.list.groups[0], { rootChatId: "s", rootTitle: "Solo", chats: [item("s", { title: "Solo" })] }] };
    await waitFor(() => expect(screen.queryByTestId("previous-run-alive")).toBeNull(), { timeout: 4000 });
  });

  it("says a survived process won't go, and doesn't re-read for it", async () => {
    h.list.groups[1].chats[0] = item("s", { title: "Solo", previousRunAlive: true, previousRunSurvived: true });
    renderModal();
    await waitFor(() =>
      expect(screen.getByTestId("previous-run-alive").textContent).toBe(
        "The previous run's process may still be running (it hasn't stopped, or couldn't be checked). Dismiss this chat, or restart Callboard once it's gone.",
      ),
    );
    const reads = h.getInterruptedChats.mock.calls.length;
    await act(() => new Promise((r) => setTimeout(r, 150)));
    expect(h.getInterruptedChats.mock.calls.length).toBe(reads);
  });

  it("stops re-reading for a process being stopped at the bound, and then says it hasn't stopped", async () => {
    h.list.groups[1].chats[0] = item("s", { title: "Solo", previousRunAlive: true });
    renderModal();
    await waitFor(() => expect(screen.getByTestId("previous-run-alive").textContent).toMatch(/hasn't stopped/));
    const reads = h.getInterruptedChats.mock.calls.length;
    await act(() => new Promise((r) => setTimeout(r, 150)));
    expect(h.getInterruptedChats.mock.calls.length).toBe(reads);
  });

  it("reads once more after a while when a row may still be running, so a warning that cleared goes", async () => {
    h.list.groups[1].chats[0] = item("s", { title: "Solo", mayStillBeRunning: true });
    renderModal();
    await screen.findByTestId("may-still-be-running");
    h.list = { ...h.list, groups: [h.list.groups[0], { rootChatId: "s", rootTitle: "Solo", chats: [item("s", { title: "Solo" })] }] };
    await waitFor(() => expect(screen.queryByTestId("may-still-be-running")).toBeNull());
    // Once, not on a loop.
    const reads = h.getInterruptedChats.mock.calls.length;
    await act(() => new Promise((r) => setTimeout(r, 150)));
    expect(h.getInterruptedChats.mock.calls.length).toBe(reads);
  });

  it("says when nothing is left", async () => {
    h.list = { groups: [], total: 0 };
    renderModal();
    await waitFor(() => expect(screen.getByText("Nothing left to review.")).toBeTruthy());
    expect(screen.queryByRole("button", { name: /Continue selected/ })).toBeNull();
  });

  it("shows a failed action", async () => {
    h.continueInterruptedChats.mockRejectedValue(new Error("boom"));
    renderModal();
    await waitFor(() => expect(rows()).toHaveLength(3));
    fireEvent.click(screen.getByRole("button", { name: /Continue selected/ }));
    await waitFor(() => expect(screen.getAllByRole("alert").some((a) => a.textContent === "boom")).toBe(true));
  });

  it("closes on Escape and from a chat link", async () => {
    const onClose = vi.fn();
    renderModal(onClose);
    await waitFor(() => expect(rows()).toHaveLength(3));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("link", { name: "Kid" }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

describe("InterruptedRunsModal focus", () => {
  it("is a modal dialog named by its heading, and focuses the heading on open", async () => {
    renderModal();
    const dialog = screen.getByRole("dialog", { name: "Chats cut off by a restart" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Chats cut off by a restart" }));
  });

  it("keeps Tab inside the dialog", async () => {
    renderModal();
    await waitFor(() => expect(rows()).toHaveLength(3));
    const dialog = screen.getByRole("dialog");
    const continueButton = screen.getByRole("button", { name: /Continue selected/ });
    continueButton.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(screen.getByRole("checkbox", { name: "Select all in Parent" }));
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(continueButton);
  });

  it("gives focus back to what opened it", async () => {
    const opener = document.createElement("button");
    document.body.appendChild(opener);
    opener.focus();
    const { unmount } = renderModal();
    expect(document.activeElement).not.toBe(opener);
    unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it("falls back when what opened it has gone", async () => {
    const opener = document.createElement("button");
    const list = document.createElement("div");
    list.tabIndex = -1;
    document.body.append(opener, list);
    opener.focus();
    const { unmount } = renderModal(
      () => {},
      () => list,
    );
    opener.remove();
    unmount();
    expect(document.activeElement).toBe(list);
    list.remove();
  });
});
