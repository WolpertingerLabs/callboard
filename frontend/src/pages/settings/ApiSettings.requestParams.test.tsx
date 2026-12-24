// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, fireEvent, cleanup, within } from "@testing-library/react";
import ApiSettings from "./ApiSettings";
import { resetModelCatalogsForTesting } from "../../hooks/useModelCatalog";

/**
 * The OpenRouter request-parameter fields on the page: only a field the user
 * can see may block Save, and an invalid draft in a field the routing has
 * since hidden is never saved (the stored value is kept). Plus the error's
 * live region: polite, and only once typing pauses.
 */

const h = vi.hoisted(() => ({
  updateAgentSettings: vi.fn(),
  settings: {} as Record<string, unknown>,
}));

vi.mock("../../api", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    getAgentSettings: async () => h.settings,
    updateAgentSettings: h.updateAgentSettings,
    getSystemInfo: async () => ({ models: [] }),
    getOpenRouterCatalog: async () => ({ models: [], aliases: [] }),
    getPiProviders: async () => ({ providers: [] }),
    getEngines: async () => [],
    refreshEngines: async () => ({ engines: [], probed: true }),
  };
});

vi.mock("../../utils/localStorage", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, getDefaultProvider: () => "claude-code" };
});

const STORED = { "*": { provider: { zdr: true } } };

function section(header: string): HTMLElement {
  const hits = screen.getAllByText(header).filter((n) => n.tagName === "SPAN");
  expect(hits.length).toBe(1);
  return hits[0].parentElement!.parentElement!;
}

function tab(name: string): HTMLElement {
  const hits = screen.getAllByRole("button", { name: new RegExp(`^${name}( |$)`) }).filter((b) => b.querySelector("svg"));
  expect(hits.length).toBe(1);
  return hits[0];
}

/** The body of the page-wide Save (the last flat PUT), as it goes over the wire. */
const lastSaveBody = () => JSON.parse(JSON.stringify(h.updateAgentSettings.mock.calls.at(-1)![0])) as Record<string, unknown>;

describe("Settings → API request parameters", () => {
  afterEach(() => {
    cleanup();
    resetModelCatalogsForTesting();
  });
  beforeEach(() => {
    h.updateAgentSettings.mockReset();
    // As the daemon sees it: the body after JSON, where an `undefined` key is simply absent.
    h.updateAgentSettings.mockImplementation(async (patch: Record<string, unknown>) => {
      h.settings = { ...h.settings, ...JSON.parse(JSON.stringify(patch)) };
      return h.settings;
    });
  });

  it("an invalid Claude draft hidden by switching to Anthropic neither blocks Save nor gets saved", async () => {
    h.settings = { claudeCodeUseOpenRouter: true, claudeCodeOpenRouterApiKey: "sk-or-stored", claudeCodeOpenRouterRequestParams: STORED };
    render(<ApiSettings />);
    const field = await screen.findByLabelText(/^OpenRouter request parameters/);
    fireEvent.change(field, { target: { value: "{bad" } });
    // Anthropic is an instant-save control: it writes the routing flag only.
    fireEvent.click(within(section("Credentials")).getByRole("button", { name: "Anthropic" }));
    await waitFor(() => expect(h.updateAgentSettings).toHaveBeenCalledWith({ claudeCodeUseOpenRouter: false }));
    await waitFor(() => expect(screen.queryByLabelText(/^OpenRouter request parameters/)).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(h.updateAgentSettings).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(/Fix it before saving/)).toBeNull();
    // Left out of the body: the stored value is kept, never cleared or replaced by the draft.
    expect(lastSaveBody()).not.toHaveProperty("claudeCodeOpenRouterRequestParams");
    expect(h.settings.claudeCodeOpenRouterRequestParams).toEqual(STORED);
  });

  it("an invalid pi draft hidden by changing the provider neither blocks Save nor gets saved", async () => {
    h.settings = { piProviderId: "openrouter", piOpenRouterRequestParams: STORED };
    render(<ApiSettings />);
    await screen.findByText(/Which credential .* chats run on/);
    fireEvent.click(tab("pi"));
    const field = await screen.findByLabelText(/^OpenRouter request parameters/);
    fireEvent.change(field, { target: { value: '{"*": {"messages": []}}' } });
    fireEvent.change(screen.getByLabelText(/^Provider/), { target: { value: "anthropic" } });
    expect(screen.queryByLabelText(/^OpenRouter request parameters/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(h.updateAgentSettings).toHaveBeenCalledTimes(1));
    expect(lastSaveBody()).toMatchObject({ piProviderId: "anthropic" });
    expect(lastSaveBody()).not.toHaveProperty("piOpenRouterRequestParams");
  });

  it.each([
    ["an array", ["secretarray"]],
    ["a JSON string", '{"*": {"provider": {"order": ["sneaky"]}}}'],
  ])("a stored non-object (%s) is shown, flagged and blocks Save until it is cleared, which removes it", async (_name, stored) => {
    h.settings = { claudeCodeUseOpenRouter: true, claudeCodeOpenRouterApiKey: "sk-or-stored", claudeCodeOpenRouterRequestParams: stored };
    render(<ApiSettings />);
    const field = (await screen.findByLabelText(/^OpenRouter request parameters/)) as HTMLTextAreaElement;
    // Shown as stored, never as an empty field that looks unconfigured.
    expect(field.value).toBe(JSON.stringify(stored, null, 2));
    expect(field.getAttribute("aria-invalid")).toBe("true");
    await waitFor(() => expect(document.getElementById("claudeCodeOpenRouterRequestParams-error")?.textContent).toMatch(/Must be a JSON object/));

    // A plain Save never drops it silently: it is refused.
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText(/Claude Code → OpenRouter request parameters: Must be a JSON object.* Fix it before saving\./)).toBeTruthy();
    expect(h.updateAgentSettings).not.toHaveBeenCalled();

    // Clearing it is a change, and removes the setting.
    fireEvent.change(field, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(h.updateAgentSettings).toHaveBeenCalledTimes(1));
    expect(lastSaveBody()).toMatchObject({ claudeCodeOpenRouterRequestParams: "" });
  });

  it("replacing a stored non-object with {} clears it too", async () => {
    h.settings = { claudeCodeUseOpenRouter: true, claudeCodeOpenRouterApiKey: "sk-or-stored", claudeCodeOpenRouterRequestParams: ["x"] };
    render(<ApiSettings />);
    fireEvent.change(await screen.findByLabelText(/^OpenRouter request parameters/), { target: { value: "{}" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(h.updateAgentSettings).toHaveBeenCalledTimes(1));
    expect(lastSaveBody()).toMatchObject({ claudeCodeOpenRouterRequestParams: "" });
  });

  it("a visible invalid field still blocks Save", async () => {
    h.settings = { piProviderId: "openrouter" };
    render(<ApiSettings />);
    await screen.findByText(/Which credential .* chats run on/);
    fireEvent.click(tab("pi"));
    fireEvent.change(await screen.findByLabelText(/^OpenRouter request parameters/), { target: { value: "{bad" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText(/pi → OpenRouter request parameters: Not valid JSON \(line 1, column 2\)\. Fix it before saving\./)).toBeTruthy();
    expect(h.updateAgentSettings).not.toHaveBeenCalled();
  });

  it("the error is a polite live region, shown only once typing pauses, and the help describes the field", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      h.settings = { claudeCodeUseOpenRouter: true, claudeCodeOpenRouterApiKey: "sk-or-stored" };
      render(<ApiSettings />);
      const field = (await screen.findByLabelText(/^OpenRouter request parameters/)) as HTMLTextAreaElement;
      const error = document.getElementById("claudeCodeOpenRouterRequestParams-error")!;
      expect(error.getAttribute("aria-live")).toBe("polite");
      expect(error.getAttribute("role")).toBeNull();
      expect(field.getAttribute("aria-describedby")).toBe("claudeCodeOpenRouterRequestParams-error claudeCodeOpenRouterRequestParams-help");
      // A short description, not the whole help block with its JSON example.
      const help = document.getElementById("claudeCodeOpenRouterRequestParams-help")!.textContent!;
      expect(help).toMatch(/JSON object keyed by model slug/);
      expect(help.length).toBeLessThan(120);
      expect(help).not.toMatch(/pareto|allow_fallbacks/);

      fireEvent.change(field, { target: { value: '{"a b": {}, "a b ": {}}' } });
      // aria-invalid follows at once; the text waits for the pause.
      expect(field.getAttribute("aria-invalid")).toBe("true");
      expect(error.textContent).toBe("");
      await vi.advanceTimersByTimeAsync(450);
      await waitFor(() => expect(error.textContent).toMatch(/is not a valid slug/));
      // Repeated messages render without duplicate-key trouble.
      expect(error.children.length).toBe(2);

      fireEvent.change(field, { target: { value: '{"*": {"zdr": true}}' } });
      await waitFor(() => expect(error.textContent).toBe(""));
      expect(field.getAttribute("aria-invalid")).toBe("false");
    } finally {
      vi.useRealTimers();
    }
  });
});
