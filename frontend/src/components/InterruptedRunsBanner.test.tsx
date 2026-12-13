// @vitest-environment jsdom
/**
 * The sidebar banner for chats a restart cut off: shown for a positive poll
 * count only, its ✕ stored and held until something newer is flagged, and
 * Review opening the list.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "../testing/router";
import type { InterruptedRunsResponse } from "shared/types/interruptedRuns.js";
import { SessionContext } from "../contexts/SessionContext";

const h = vi.hoisted(() => ({
  list: { groups: [], total: 0 } as InterruptedRunsResponse,
  getInterruptedChats: vi.fn(),
}));

vi.mock("../api", async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  getInterruptedChats: h.getInterruptedChats,
}));

const { default: InterruptedRunsBanner, coveredByDismissal } = await import("./InterruptedRunsBanner");

function listAt(...times: string[]): InterruptedRunsResponse {
  return {
    total: times.length,
    groups: times.map((t, i) => ({
      rootChatId: `c${i}`,
      rootTitle: `Chat ${i}`,
      chats: [{ chatId: `c${i}`, title: `Chat ${i}`, interruptedAt: t, depth: 0, folder: "/x", hasInterruptedDescendants: false, continuePrompt: "p" }],
    })),
  };
}

function ui(count: number | null) {
  return (
    <MemoryRouter>
      <SessionContext.Provider
        value={{
          activeSessions: new Map(),
          awaitingChatIds: new Set(),
          awaitingBelowChatIds: new Set(),
          connected: true,
          metadataVersion: 0,
          summonedChatIds: new Set(),
          staleBuildId: null,
          interruptedCount: count,
        }}
      >
        <InterruptedRunsBanner />
      </SessionContext.Provider>
    </MemoryRouter>
  );
}

const banner = () => screen.queryByTestId("interrupted-runs-banner");

beforeEach(() => {
  localStorage.clear();
  h.list = listAt("2026-11-29T10:00:00.000Z", "2026-11-29T10:01:00.000Z");
  h.getInterruptedChats.mockReset();
  h.getInterruptedChats.mockImplementation(async () => h.list);
});

afterEach(cleanup);

describe("InterruptedRunsBanner", () => {
  it("shows nothing for null (an older daemon) or 0", () => {
    const { rerender } = render(ui(null));
    expect(banner()).toBeNull();
    rerender(ui(0));
    expect(banner()).toBeNull();
    expect(h.getInterruptedChats).not.toHaveBeenCalled();
  });

  it("says how many, singular and plural", async () => {
    const { rerender } = render(ui(2));
    expect(banner()!.textContent).toContain("2 chats were cut off when Callboard stopped");
    rerender(ui(1));
    expect(banner()!.textContent).toContain("1 chat was cut off when Callboard stopped");
    await waitFor(() => expect(h.getInterruptedChats).toHaveBeenCalled());
  });

  it("is a polite status that takes no focus", () => {
    render(ui(2));
    expect(banner()!.getAttribute("role")).toBe("status");
    expect(banner()!.getAttribute("aria-live")).toBe("polite");
    expect(document.activeElement).toBe(document.body);
  });

  it("stores the ✕, and stays hidden across a remount", async () => {
    render(ui(2));
    await waitFor(() => expect(h.getInterruptedChats).toHaveBeenCalledTimes(1));
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Hide cut-off chats notice" }));
    expect(banner()).toBeNull();
    cleanup();
    render(ui(2));
    await act(async () => {});
    expect(banner()).toBeNull();
  });

  it("stays hidden when the count drops, and comes back when a later restart flags more", async () => {
    const { rerender } = render(ui(2));
    await waitFor(() => expect(h.getInterruptedChats).toHaveBeenCalled());
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Hide cut-off chats notice" }));

    h.list = listAt("2026-11-29T10:01:00.000Z");
    rerender(ui(1));
    await act(async () => {});
    expect(banner()).toBeNull();

    h.list = listAt("2026-11-29T10:01:00.000Z", "2026-11-29T12:00:00.000Z");
    rerender(ui(2));
    await waitFor(() => expect(banner()).not.toBeNull());
  });

  it("follows a dismissal made in another tab", async () => {
    render(ui(2));
    await act(async () => {});
    // Another tab wrote the store; this one hears only the event.
    const { saveDismissedInterruptedRuns } = await import("../utils/localStorage");
    saveDismissedInterruptedRuns({ count: 2, newestAt: "2026-11-29T10:01:00.000Z" });
    await act(async () => {
      window.dispatchEvent(new StorageEvent("storage"));
    });
    expect(banner()).toBeNull();
  });

  it("opens the Review list", async () => {
    render(ui(2));
    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    await waitFor(() => expect(screen.getByRole("dialog", { name: "Chats cut off by a restart" })).toBeTruthy());
  });
});

describe("coveredByDismissal", () => {
  it("compares the newest cut-off when both are known", () => {
    const d = { count: 3, newestAt: "2026-11-29T10:00:00.000Z" };
    expect(coveredByDismissal(d, 5, "2026-11-29T10:00:00.000Z")).toBe(true);
    expect(coveredByDismissal(d, 1, "2026-11-29T10:00:01.000Z")).toBe(false);
  });

  it("falls back to the count while the list is unknown", () => {
    const d = { count: 3, newestAt: null };
    expect(coveredByDismissal(d, 3, undefined)).toBe(true);
    expect(coveredByDismissal(d, 4, null)).toBe(false);
  });

  it("is never covered without a dismissal", () => {
    expect(coveredByDismissal(null, 1, "2026-11-29T10:00:00.000Z")).toBe(false);
  });
});
