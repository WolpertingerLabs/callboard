// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, fireEvent, cleanup, within } from "@testing-library/react";
import ApiSettings from "./ApiSettings";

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
  afterEach(cleanup);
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
      expect(document.getElementById("claudeCodeOpenRouterRequestParams-help")?.textContent).toMatch(/match the model exactly/);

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
