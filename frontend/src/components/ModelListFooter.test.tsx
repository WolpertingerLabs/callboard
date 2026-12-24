// @vitest-environment jsdom
/**
 * The model pickers' "Refresh list" row: what it says in each state, that it
 * never gets in the way of typing a custom model id, that it is exposed to
 * screen readers as an action rather than a model, and that one picker's
 * refresh repopulates the others.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState, type ComponentType } from "react";

const api = vi.hoisted(() => {
  class ModelRefreshUnsupportedError extends Error {}
  const staleListeners = new Set<() => void>();
  return {
    getCodexModelCatalog: vi.fn(),
    getSystemInfo: vi.fn(),
    getOpenRouterCatalog: vi.fn(),
    getPiModels: vi.fn(),
    refreshModelCatalog: vi.fn(),
    ModelRefreshUnsupportedError,
    staleListeners,
    /** What api.ts runs after a settings or profile save. */
    onSystemInfoStale: (listener: () => void) => {
      staleListeners.add(listener);
      return () => staleListeners.delete(listener);
    },
  };
});
vi.mock("../api", () => api);

const { footerText, formatCatalogAge } = await import("./ModelListFooter");
const { resetModelCatalogsForTesting, refreshOpenModelCatalogs, REVALIDATE_INTERVAL_MS } = await import("../hooks/useModelCatalog");
const CodexModelSelector = (await import("./CodexModelSelector")).default;
const ClaudeModelSelector = (await import("./ClaudeModelSelector")).default;
const OpenRouterModelSelector = (await import("./OpenRouterModelSelector")).default;
const PiModelSelector = (await import("./PiModelSelector")).default;

const NOW = 1_800_000_000_000;
const MIN = 60_000;

beforeEach(() => {
  resetModelCatalogsForTesting();
  api.staleListeners.clear();
  const now = Date.now();
  api.getCodexModelCatalog.mockReset().mockResolvedValue({
    models: [
      { id: "gpt-a", name: "A" },
      { id: "gpt-b", name: "B" },
    ],
    fetchedAt: now - 12 * MIN,
  });
  api.getSystemInfo.mockReset().mockResolvedValue({ models: [{ value: "claude-x", displayName: "X", description: "" }], modelsFetchedAt: now - 12 * MIN });
  api.getOpenRouterCatalog.mockReset().mockResolvedValue({ models: [{ id: "vendor/m", name: "M", promptPrice: "0", completionPrice: "0" }], aliases: [] });
  api.getPiModels.mockReset().mockResolvedValue({ providerId: "openrouter", models: [{ value: "vendor/p", displayName: "P", description: "" }] });
  api.refreshModelCatalog.mockReset().mockImplementation(async (provider: string) => ({ provider, refreshed: true, ok: true, fetchedAt: Date.now() }));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("footerText", () => {
  const base = { data: [], refreshFailed: false, refreshing: false };

  it("normal: Refresh list · updated 12 min ago", () => {
    const t = footerText({ ...base, fetchedAt: NOW - 12 * MIN }, NOW);
    expect([t.action, t.detail, t.tone]).toEqual(["Refresh list", "updated 12 min ago", "normal"]);
  });

  it("compact: Refresh · 12m", () => {
    const t = footerText({ ...base, fetchedAt: NOW - 12 * MIN }, NOW, true);
    expect([t.action, t.detail]).toEqual(["Refresh", "12m"]);
  });

  it("refreshing", () => {
    const t = footerText({ ...base, refreshing: true }, NOW);
    expect([t.action, t.tone]).toEqual(["Refreshing…", "busy"]);
  });

  it("failed: says so, keeps the age of the list it is showing, offers retry", () => {
    const t = footerText({ ...base, refreshFailed: true, fetchedAt: NOW - 125 * MIN }, NOW);
    expect([t.action, t.detail, t.retry, t.tone]).toEqual(["Couldn't refresh", "showing list from 2 h ago", true, "failed"]);
    const c = footerText({ ...base, refreshFailed: true, fetchedAt: NOW - 125 * MIN }, NOW, true);
    expect([c.action, c.detail]).toEqual(["Failed", "2h"]);
  });

  it("checked moments ago, for a throttled/joined refresh, decaying to the age after a minute", () => {
    const checked = { ...base, fetchedAt: NOW - 5_000, outcome: "checked" as const, outcomeAt: NOW };
    expect(footerText(checked, NOW).detail).toBe("checked moments ago");
    expect(footerText(checked, NOW + 2 * MIN).detail).toBe("updated 2 min ago");
  });

  it("no list yet: loading, a failed load and a deleted profile each say so, on screen and spoken", () => {
    const say = (loadFailed?: "failed" | "profile-gone") => {
      const t = footerText({ ...base, data: null, loadFailed }, NOW);
      return [t.action, t.retry, t.tone, t.spoken];
    };
    expect(say()).toEqual(["Loading…", undefined, "busy", "Loading the model list…"]);
    expect(say("failed")).toEqual(["Couldn't load", true, "failed", "Couldn't load the model list. Press Enter to retry."]);
    expect(say("profile-gone")[3]).toBe("This API profile no longer exists. Couldn't load the model list. Press Enter to retry.");
  });

  it("plain 'Refresh list' against an older daemon that sends no time", () => {
    expect(footerText(base, NOW).detail).toBeUndefined();
  });

  it("formats ages", () => {
    expect(formatCatalogAge(NOW - 10_000, NOW)).toBe("just now");
    expect(formatCatalogAge(NOW - 3 * 24 * 60 * MIN, NOW)).toBe("3 d ago");
    expect(formatCatalogAge(NOW + 5_000, NOW, true)).toBe("now");
  });
});

const OR_SCOPE = { surface: "openrouter" as const, apiProfile: "default" };
type Selector = ComponentType<{ value: string; onChange: (v: string) => void; compact?: boolean }>;
const SELECTORS: Array<[string, Selector, string, string]> = [
  ["Codex", CodexModelSelector as Selector, "gpt-a", "codex"],
  // The CLI aliases are pinned above the SDK's list.
  ["Claude", ClaudeModelSelector as Selector, "opus", "claude-code"],
  ["OpenRouter", ((p) => <OpenRouterModelSelector scope={OR_SCOPE} {...p} />) as Selector, "vendor/m", "openrouter"],
  ["pi (compact)", ((p) => <PiModelSelector apiProfile="" {...p} compact />) as Selector, "vendor/p", "pi"],
];

async function openWith(Component: Selector, value = "", onChange = vi.fn()) {
  const utils = render(<Component value={value} onChange={onChange} />);
  const input = screen.getByRole("combobox");
  fireEvent.focus(input);
  await waitFor(() => expect(screen.getByTestId("model-list-refresh")).toBeTruthy());
  return { ...utils, input, onChange };
}

describe.each(SELECTORS)("%s picker footer", (_name, Component, firstModel, provider) => {
  it("Enter with the first match highlighted still selects it and closes (unchanged)", async () => {
    const { input, onChange } = await openWith(Component);
    await screen.findByText(firstModel);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith(firstModel);
    expect(screen.queryByTestId("model-list-refresh")).toBeNull();
    expect(api.refreshModelCatalog).not.toHaveBeenCalled();
  });

  it("a typed id with no matches: the footer shows but is not highlighted; Enter and Tab do nothing to the value", async () => {
    const { input, onChange } = await openWith(Component, "my-custom-model-zzz");
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(input.getAttribute("aria-activedescendant")).toBeNull();
    // Not prevented: whatever Enter did before (submit a form, nothing) it still does.
    expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(true);
    expect(fireEvent.keyDown(input, { key: "Tab" })).toBe(true);
    fireEvent.blur(input);
    expect(onChange).not.toHaveBeenCalled();
    expect(api.refreshModelCatalog).not.toHaveBeenCalled();
  });

  it("is reached only by arrowing past the last model; Enter there refreshes, keeps the list open and the value alone", async () => {
    const { input, onChange } = await openWith(Component);
    await screen.findByText(firstModel);
    const options = screen.getAllByRole("option");
    for (let i = 0; i < options.length; i++) fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toBeNull();
    expect(screen.getAllByRole("option").every((o) => o.getAttribute("aria-selected") === "false")).toBe(true);

    expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(false);
    await waitFor(() => expect(api.refreshModelCatalog).toHaveBeenCalledTimes(1));
    expect(api.refreshModelCatalog.mock.calls[0][0]).toBe(provider);
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByTestId("model-list-refresh")).toBeTruthy();

    // ArrowUp returns to the last model.
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(input.getAttribute("aria-activedescendant")).toBe(options[options.length - 1].id);
  });

  it("click refreshes without closing the list or taking focus from the input", async () => {
    const { input } = await openWith(Component);
    input.focus();
    const notPrevented = fireEvent.mouseDown(screen.getByTestId("model-list-refresh"));
    expect(notPrevented).toBe(false);
    await waitFor(() => expect(api.refreshModelCatalog).toHaveBeenCalledTimes(1));
    expect(document.activeElement).toBe(input);
    expect(screen.getByTestId("model-list-refresh")).toBeTruthy();
  });

  it("is a button outside the listbox, out of the Tab order, never an option", async () => {
    await openWith(Component);
    const footer = screen.getByTestId("model-list-refresh");
    expect(footer.tagName).toBe("BUTTON");
    expect(footer.getAttribute("tabindex")).toBe("-1");
    expect(footer.getAttribute("role")).toBeNull();
    const listbox = screen.getByRole("listbox");
    expect(listbox.contains(footer)).toBe(false);
    expect(within(listbox).queryByTestId("model-list-refresh")).toBeNull();
    expect(footer.getAttribute("aria-label")).toMatch(/Refresh the model list/);
  });
});

describe("refresh states", () => {
  it("shows the spinner state while refreshing, then the new age, and announces both", async () => {
    let release!: () => void;
    api.refreshModelCatalog.mockImplementationOnce(
      () => new Promise((r) => (release = () => r({ provider: "codex", refreshed: true, ok: true, fetchedAt: Date.now() }))),
    );
    const { input } = await openWith(CodexModelSelector as Selector);
    await screen.findByText(/updated 12 min ago/);
    fireEvent.mouseDown(screen.getByTestId("model-list-refresh"));
    expect(await screen.findByText("Refreshing…")).toBeTruthy();
    expect(screen.getByTestId("model-list-announcer").textContent).toMatch(/Refreshing/);
    api.getCodexModelCatalog.mockResolvedValue({ models: [{ id: "gpt-new", name: "New" }], fetchedAt: Date.now() });
    await act(async () => release());
    expect(await screen.findByText("gpt-new")).toBeTruthy();
    expect(screen.getByText(/updated just now/)).toBeTruthy();
    expect(screen.getByTestId("model-list-announcer").textContent).toMatch(/refreshed/);
    expect(input).toBeTruthy();
  });

  it("a failed refresh keeps the previous list and says it failed", async () => {
    api.refreshModelCatalog.mockResolvedValue({ provider: "codex", refreshed: true, ok: false, fetchedAt: NOW - 12 * MIN });
    api.getCodexModelCatalog.mockResolvedValueOnce({ models: [{ id: "gpt-a", name: "A" }], fetchedAt: Date.now() - 12 * MIN });
    await openWith(CodexModelSelector as Selector);
    await screen.findByText("gpt-a");
    api.getCodexModelCatalog.mockResolvedValue({ models: [{ id: "gpt-a", name: "A" }], fetchedAt: Date.now() - 12 * MIN, refreshFailed: true });
    fireEvent.mouseDown(screen.getByTestId("model-list-refresh"));
    expect(await screen.findByText("Couldn't refresh")).toBeTruthy();
    expect(screen.getByText(/showing list from 12 min ago/)).toBeTruthy();
    expect(screen.getByText("gpt-a")).toBeTruthy();
  });

  it("a network error keeps the list and shows the failed state without error text", async () => {
    api.refreshModelCatalog.mockRejectedValue(new Error("ECONNREFUSED 127.0.0.1:8000 secret"));
    await openWith(CodexModelSelector as Selector);
    fireEvent.mouseDown(screen.getByTestId("model-list-refresh"));
    expect(await screen.findByText("Couldn't refresh")).toBeTruthy();
    expect(document.body.textContent).not.toContain("secret");
    expect(screen.getByText("gpt-a")).toBeTruthy();
  });

  it("a throttled answer reads 'checked moments ago'", async () => {
    api.refreshModelCatalog.mockResolvedValue({ provider: "codex", refreshed: false, ok: true, fetchedAt: Date.now() - 3_000, retryAfterMs: 7_000 });
    api.getCodexModelCatalog.mockResolvedValue({ models: [{ id: "gpt-a", name: "A" }], fetchedAt: Date.now() - 3_000 });
    await openWith(CodexModelSelector as Selector);
    fireEvent.mouseDown(screen.getByTestId("model-list-refresh"));
    await waitFor(() => expect(screen.getByTestId("model-list-refresh").textContent).toMatch(/checked moments ago/));
    expect(screen.getByTestId("model-list-announcer").textContent).toMatch(/up to date/);
  });

  it("one picker's refresh repopulates every other picker for the same provider, with one request", async () => {
    render(
      <>
        <CodexModelSelector value="" onChange={vi.fn()} />
        <CodexModelSelector value="" onChange={vi.fn()} />
      </>,
    );
    const [first, second] = screen.getAllByRole("combobox");
    fireEvent.focus(first);
    await screen.findByText("gpt-a");
    // Both pickers share one load.
    expect(api.getCodexModelCatalog).toHaveBeenCalledTimes(1);
    api.getCodexModelCatalog.mockResolvedValue({ models: [{ id: "gpt-fresh", name: "Fresh" }], fetchedAt: Date.now() });
    fireEvent.mouseDown(screen.getByTestId("model-list-refresh"));
    expect(await screen.findByText("gpt-fresh")).toBeTruthy();
    // Clicking outside closes the first; the second opens already repopulated.
    fireEvent.mouseDown(document.body);
    fireEvent.focus(second);
    expect(await screen.findByText("gpt-fresh")).toBeTruthy();
    expect(screen.queryByText("gpt-a")).toBeNull();
    expect(api.refreshModelCatalog).toHaveBeenCalledTimes(1);
  });

  it("refreshOpenModelCatalogs (after Recheck) refreshes mounted pickers", async () => {
    await openWith(CodexModelSelector as Selector);
    api.getCodexModelCatalog.mockResolvedValue({ models: [{ id: "gpt-after-recheck", name: "R" }], fetchedAt: Date.now() });
    act(() => refreshOpenModelCatalogs());
    expect(await screen.findByText("gpt-after-recheck")).toBeTruthy();
    expect(api.refreshModelCatalog).toHaveBeenCalledWith("codex", undefined);
  });

  it("pi refreshes with its provider id", async () => {
    render(<PiModelSelector apiProfile="" value="" onChange={vi.fn()} providerId="anthropic" />);
    fireEvent.focus(screen.getByRole("combobox"));
    fireEvent.mouseDown(await screen.findByTestId("model-list-refresh"));
    await waitFor(() => expect(api.refreshModelCatalog).toHaveBeenCalledWith("pi", { piProviderId: "anthropic" }));
  });
});

describe("keyboard: the footer only where it was explicitly reached", () => {
  it("↓ reaches the last model first, and only the next ↓ reaches the footer", async () => {
    const { input } = await openWith(CodexModelSelector as Selector);
    await screen.findByText("gpt-a");
    const options = screen.getAllByRole("option");
    for (let i = 0; i < options.length - 1; i++) fireEvent.keyDown(input, { key: "ArrowDown" });
    // On the last model, not yet the footer.
    expect(input.getAttribute("aria-activedescendant")).toBe(options[options.length - 1].id);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toBeNull();
  });

  it("typing after reaching the footer moves off it: Enter then behaves as before", async () => {
    const onChange = vi.fn();
    const { input, rerender } = await openWith(CodexModelSelector as Selector, "", onChange);
    await screen.findByText("gpt-a");
    for (let i = 0; i < 3; i++) fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toBeNull();
    fireEvent.change(input, { target: { value: "gpt-b" } });
    expect(onChange).toHaveBeenLastCalledWith("gpt-b");
    rerender(<CodexModelSelector value="gpt-b" onChange={onChange} />);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(api.refreshModelCatalog).not.toHaveBeenCalled();
    expect(onChange).toHaveBeenLastCalledWith("gpt-b");
  });

  it("Escape on the footer closes the list and refreshes nothing", async () => {
    const { input } = await openWith(CodexModelSelector as Selector);
    await screen.findByText("gpt-a");
    for (let i = 0; i < 3; i++) fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByTestId("model-list-refresh")).toBeNull();
    expect(api.refreshModelCatalog).not.toHaveBeenCalled();
  });
});

describe("announcements belong to the picker that refreshed", () => {
  it("another picker, or the same one reopened, does not repeat an old outcome", async () => {
    render(
      <>
        <CodexModelSelector value="" onChange={vi.fn()} />
        <CodexModelSelector value="" onChange={vi.fn()} />
      </>,
    );
    const [first, second] = screen.getAllByRole("combobox");
    fireEvent.focus(first);
    fireEvent.mouseDown(await screen.findByTestId("model-list-refresh"));
    await waitFor(() => expect(screen.getByTestId("model-list-announcer").textContent).toMatch(/refreshed/));
    fireEvent.mouseDown(document.body);
    fireEvent.focus(second);
    await screen.findByTestId("model-list-refresh");
    expect(screen.getByTestId("model-list-announcer").textContent).toBe("");
    fireEvent.mouseDown(document.body);
    fireEvent.focus(first);
    await screen.findByTestId("model-list-refresh");
    expect(screen.getByTestId("model-list-announcer").textContent).toBe("");
  });
});

describe("the store re-reads, so a tab does not keep its first list", () => {
  it("a picker mounted again later shows what the daemon has now", async () => {
    const { unmount } = render(<CodexModelSelector value="" onChange={vi.fn()} />);
    fireEvent.focus(screen.getByRole("combobox"));
    await screen.findByText("gpt-a");
    unmount();
    api.getCodexModelCatalog.mockResolvedValue({ models: [{ id: "gpt-NEW", name: "N" }], fetchedAt: Date.now() });
    const later = Date.now() + REVALIDATE_INTERVAL_MS + 1;
    vi.spyOn(Date, "now").mockReturnValue(later);
    render(<CodexModelSelector value="" onChange={vi.fn()} />);
    fireEvent.focus(screen.getByRole("combobox"));
    expect(await screen.findByText("gpt-NEW")).toBeTruthy();
    vi.restoreAllMocks();
  });

  it("opening the dropdown re-reads in the background, at most once per interval", async () => {
    render(<CodexModelSelector value="" onChange={vi.fn()} />);
    const input = screen.getByRole("combobox");
    fireEvent.focus(input);
    await screen.findByText("gpt-a");
    expect(api.getCodexModelCatalog).toHaveBeenCalledTimes(1);
    // Close and reopen at once: inside the interval, no second request.
    fireEvent.mouseDown(document.body);
    fireEvent.focus(input);
    expect(api.getCodexModelCatalog).toHaveBeenCalledTimes(1);
    const later = Date.now() + REVALIDATE_INTERVAL_MS + 1;
    vi.spyOn(Date, "now").mockReturnValue(later);
    api.getCodexModelCatalog.mockResolvedValue({ models: [{ id: "gpt-later", name: "L" }], fetchedAt: later });
    fireEvent.mouseDown(document.body);
    fireEvent.focus(input);
    expect(await screen.findByText("gpt-later")).toBeTruthy();
    expect(api.getCodexModelCatalog).toHaveBeenCalledTimes(2);
    vi.restoreAllMocks();
  });

  it("several pickers mounting together share one request", async () => {
    render(
      <>
        <CodexModelSelector value="" onChange={vi.fn()} />
        <CodexModelSelector value="" onChange={vi.fn()} />
        <CodexModelSelector value="" onChange={vi.fn()} />
      </>,
    );
    await waitFor(() => expect(api.getCodexModelCatalog).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(api.getCodexModelCatalog).toHaveBeenCalledTimes(1);
  });

  it("a settings save re-reads mounted pickers and drops the rest, so no old configuration's list is shown as current", async () => {
    const { unmount } = render(<CodexModelSelector value="" onChange={vi.fn()} />);
    render(<ClaudeModelSelector value="" onChange={vi.fn()} />);
    const [codexInput, claudeInput] = screen.getAllByRole("combobox");
    fireEvent.focus(codexInput);
    await screen.findByText("gpt-a");
    unmount();
    await waitFor(() => expect(api.getSystemInfo).toHaveBeenCalledTimes(1));

    api.getSystemInfo.mockResolvedValue({ models: [{ value: "claude-new-config", displayName: "N", description: "" }] });
    let releaseCodex!: () => void;
    api.getCodexModelCatalog.mockReturnValue(new Promise((r) => (releaseCodex = () => r({ models: [{ id: "gpt-new-config", name: "N" }] }))));
    act(() => api.staleListeners.forEach((l) => l()));

    // Mounted Claude picker: re-read, bypassing the tab's system-info cache.
    await waitFor(() => expect(api.getSystemInfo).toHaveBeenLastCalledWith({ refresh: true }));
    fireEvent.focus(claudeInput);
    expect(await screen.findByText("claude-new-config")).toBeTruthy();

    // Unmounted Codex: its old list is gone; the next picker does not show it while loading.
    fireEvent.mouseDown(document.body);
    render(<CodexModelSelector value="" onChange={vi.fn()} />);
    fireEvent.focus(screen.getAllByRole("combobox")[1]);
    await screen.findAllByTestId("model-list-refresh");
    expect(screen.queryByText("gpt-a")).toBeNull();
    await act(async () => releaseCodex());
    expect(await screen.findByText("gpt-new-config")).toBeTruthy();
  });

  it("after Recheck, a Claude picker mounted later reads past the tab's system-info cache", async () => {
    const { unmount } = render(<ClaudeModelSelector value="" onChange={vi.fn()} />);
    await waitFor(() => expect(api.getSystemInfo).toHaveBeenCalledTimes(1));
    expect(api.getSystemInfo).toHaveBeenLastCalledWith();
    unmount();
    act(() => refreshOpenModelCatalogs());
    render(<ClaudeModelSelector value="" onChange={vi.fn()} />);
    await waitFor(() => expect(api.getSystemInfo).toHaveBeenLastCalledWith({ refresh: true }));
  });
});

describe("older daemons and superseded refreshes", () => {
  it("without the refresh endpoint, Refresh re-reads the list once per press, never reports failure, and stops POSTing", async () => {
    api.refreshModelCatalog.mockRejectedValue(new api.ModelRefreshUnsupportedError());
    api.getCodexModelCatalog.mockResolvedValue({ models: [{ id: "gpt-a", name: "A" }] }); // no fetchedAt: old daemon
    await openWith(CodexModelSelector as Selector);
    fireEvent.mouseDown(screen.getByTestId("model-list-refresh"));
    await waitFor(() => expect(screen.getByTestId("model-list-refresh").textContent).toMatch(/checked moments ago/));
    expect(screen.queryByText("Couldn't refresh", { exact: true })).toBeNull();
    const reads = api.getCodexModelCatalog.mock.calls.length;
    fireEvent.mouseDown(screen.getByTestId("model-list-refresh"));
    await waitFor(() => expect(api.getCodexModelCatalog.mock.calls.length).toBe(reads + 1));
    expect(api.refreshModelCatalog).toHaveBeenCalledTimes(1);
  });

  it("never labels a fallback list with the refresh's own time: the list's age comes from the list", async () => {
    api.refreshModelCatalog.mockResolvedValue({ provider: "codex", refreshed: true, ok: true, fetchedAt: Date.now() });
    await openWith(CodexModelSelector as Selector);
    api.getCodexModelCatalog.mockResolvedValue({ models: [{ id: "gpt-6.2-sol", name: "S" }], refreshFailed: true });
    fireEvent.mouseDown(screen.getByTestId("model-list-refresh"));
    await waitFor(() => expect(screen.getByTestId("model-list-refresh").textContent).toMatch(/Couldn't refresh/));
    expect(screen.getByTestId("model-list-refresh").textContent).not.toMatch(/showing list from/);
  });
});

describe("Claude options", () => {
  it("lists each alias once when the SDK also reports it", async () => {
    api.getSystemInfo.mockResolvedValue({
      models: [
        { value: "opus", displayName: "Opus", description: "" },
        { value: "claude-x", displayName: "X", description: "" },
      ],
    });
    await openWith(ClaudeModelSelector as Selector);
    await screen.findByText("claude-x");
    expect(screen.getAllByRole("option").filter((o) => o.textContent?.startsWith("opus") && !o.textContent.startsWith("opusplan"))).toHaveLength(1);
  });
});

/**
 * The footer's place in arrow-key order, in every picker: reachable while
 * browsing or when nothing matches, never after typing with matches (↓ Enter
 * must still save the match, as before the footer existed).
 */
const KEYBOARD_TABLE: Array<[string, Selector, { query: string; lastMatch: string; firstMatch: string }]> = [
  ["Codex", CodexModelSelector as Selector, { query: "gpt", lastMatch: "gpt-b", firstMatch: "gpt-a" }],
  ["Claude", ClaudeModelSelector as Selector, { query: "son", lastMatch: "sonnet", firstMatch: "sonnet" }],
  ["OpenRouter", ((p) => <OpenRouterModelSelector scope={OR_SCOPE} {...p} />) as Selector, { query: "vend", lastMatch: "vendor/m", firstMatch: "vendor/m" }],
  ["pi (compact)", ((p) => <PiModelSelector apiProfile="" {...p} compact />) as Selector, { query: "vend", lastMatch: "vendor/p", firstMatch: "vendor/p" }],
];

/** A host that owns the value, as every real one does; `initial` is what the field already holds. */
function renderHosted(Component: Selector, initial = "") {
  const saved = vi.fn();
  function Host() {
    const [value, setValue] = useState(initial);
    return (
      <Component
        value={value}
        onChange={(v) => {
          setValue(v);
          saved(v);
        }}
      />
    );
  }
  render(<Host />);
  return { input: screen.getByRole("combobox") as HTMLInputElement, saved };
}

async function waitForCatalog() {
  await waitFor(() => expect(screen.getAllByRole("option").length).toBeGreaterThan(0));
}

describe.each(KEYBOARD_TABLE)("%s picker: the footer in arrow-key order", (_name, Component, { query, lastMatch, firstMatch }) => {
  it("text typed across an Escape (e.g. `so`, Escape, `n`): ↓ past the last match stays on it, and Enter saves it", async () => {
    const { input, saved } = renderHosted(Component);
    fireEvent.focus(input);
    await waitForCatalog();
    fireEvent.change(input, { target: { value: query.slice(0, -1) } });
    fireEvent.keyDown(input, { key: "Escape" });
    fireEvent.change(input, { target: { value: query } });
    const n = screen.getAllByRole("option").length;
    for (let i = 0; i < n + 2; i++) fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).not.toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(saved).toHaveBeenLastCalledWith(lastMatch);
    expect(api.refreshModelCatalog).not.toHaveBeenCalled();
  });

  it("refocusing a field that already holds a value: ↓ past the last match stays on it, and Enter saves it", async () => {
    const { input, saved } = renderHosted(Component, query);
    fireEvent.focus(input);
    await waitForCatalog();
    const n = screen.getAllByRole("option").length;
    for (let i = 0; i < n + 10; i++) fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).not.toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(saved).toHaveBeenLastCalledWith(lastMatch);
    expect(api.refreshModelCatalog).not.toHaveBeenCalled();
  });

  it("typed text with matches: ↓ past the last match stays on it, and Enter saves it", async () => {
    const { input, saved } = renderHosted(Component);
    fireEvent.focus(input);
    await waitForCatalog();
    fireEvent.change(input, { target: { value: query } });
    const n = screen.getAllByRole("option").length;
    for (let i = 0; i < n + 2; i++) fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).not.toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(saved).toHaveBeenLastCalledWith(lastMatch);
    expect(api.refreshModelCatalog).not.toHaveBeenCalled();
  });

  it("empty query (browsing): ↓ past the last model reaches the footer, and Enter there refreshes", async () => {
    const { input, saved } = renderHosted(Component);
    fireEvent.focus(input);
    await waitForCatalog();
    const n = screen.getAllByRole("option").length;
    for (let i = 0; i < n; i++) fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(api.refreshModelCatalog).toHaveBeenCalledTimes(1));
    expect(saved).not.toHaveBeenCalled();
  });

  it("zero matches: ↓ reaches the footer, and Enter there refreshes without touching the typed value", async () => {
    const { input, saved } = renderHosted(Component);
    fireEvent.focus(input);
    await waitForCatalog();
    fireEvent.change(input, { target: { value: "zzzz-no-such-model" } });
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(api.refreshModelCatalog).toHaveBeenCalledTimes(1));
    expect(saved).toHaveBeenLastCalledWith("zzzz-no-such-model");
    expect(input.value).toBe("zzzz-no-such-model");
  });

  it("typing after reaching the footer moves off it: Enter then saves the first match, no refresh", async () => {
    const { input, saved } = renderHosted(Component);
    fireEvent.focus(input);
    await waitForCatalog();
    const n = screen.getAllByRole("option").length;
    for (let i = 0; i < n; i++) fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toBeNull();
    fireEvent.change(input, { target: { value: query } });
    expect(input.getAttribute("aria-activedescendant")).not.toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(saved).toHaveBeenLastCalledWith(firstMatch);
    expect(api.refreshModelCatalog).not.toHaveBeenCalled();
  });
});

describe("Claude re-reads skip the tab's system-info cache", () => {
  it("the first load may use the cache; a reopen past the interval reads fresh", async () => {
    render(<ClaudeModelSelector value="" onChange={vi.fn()} />);
    const input = screen.getByRole("combobox");
    fireEvent.focus(input);
    await waitFor(() => expect(api.getSystemInfo).toHaveBeenCalledTimes(1));
    expect(api.getSystemInfo).toHaveBeenLastCalledWith();
    await screen.findByText("claude-x");
    const later = Date.now() + REVALIDATE_INTERVAL_MS + 1;
    vi.spyOn(Date, "now").mockReturnValue(later);
    fireEvent.mouseDown(document.body);
    fireEvent.focus(input);
    await waitFor(() => expect(api.getSystemInfo).toHaveBeenCalledTimes(2));
    expect(api.getSystemInfo).toHaveBeenLastCalledWith({ refresh: true });
    vi.restoreAllMocks();
  });
});
