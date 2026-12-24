// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, waitFor, fireEvent, cleanup, within } from "@testing-library/react";
import ApiSettings from "./ApiSettings";
import { resetModelCatalogsForTesting } from "../../hooks/useModelCatalog";

/**
 * Settings → API with API profiles: the tab edits the profile picked in its
 * profile bar, and Save writes that profile's fields — masks untouched — to its
 * own route, never into the Default fields. Plus the bar's server-side
 * duplicate and the delete confirm's usage count.
 */

const listing = {
  profiles: {
    "claude-code": [
      { id: "default", name: "Default" },
      { id: "prof_hipaa", name: "HIPAA", openRouterProfileId: "none" },
    ],
    codex: [{ id: "default", name: "Default" }],
    pi: [{ id: "default", name: "Default" }],
    openrouter: [{ id: "default", name: "Default" }],
  },
  active: { "claude-code": "default", codex: "default", pi: "default", openrouter: "default" },
};

const h = vi.hoisted(() => ({
  updateAgentSettings: vi.fn(async (patch: Record<string, unknown>) => patch),
  updateApiProfile: vi.fn(async (_p: string, id: string, patch: Record<string, unknown>) => ({ id, ...patch })),
  // A duplicate lands in the settings the page re-reads, as the server's copy would.
  createApiProfile: vi.fn(async (_p: string, input: { name: string; copyFrom?: string }) => {
    const source = (h.settings.apiProfiles as { "claude-code": { id: string; fields: Record<string, unknown> }[] })["claude-code"].find(
      (p) => p.id === input.copyFrom,
    );
    const copy = { id: "prof_copy", name: input.name, fields: { ...(source?.fields ?? {}) }, openRouterProfileId: "none", createdAt: "", updatedAt: "" };
    (h.settings.apiProfiles as { "claude-code": unknown[] })["claude-code"].push(copy);
    (h.listing as { profiles: { "claude-code": unknown[] } }).profiles["claude-code"].push({ id: "prof_copy", name: input.name, openRouterProfileId: "none" });
    return copy;
  }),
  setActiveApiProfile: vi.fn(async () => ({})),
  getApiProfileUsage: vi.fn(async () => ({ chats: 3, linkedProfiles: 0 })),
  deleteApiProfile: vi.fn(async () => ({})),
  settings: {} as Record<string, unknown>,
  listing: {} as unknown,
}));

vi.mock("../../api", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    getAgentSettings: async () => h.settings,
    updateAgentSettings: h.updateAgentSettings,
    getApiProfiles: async () => h.listing,
    loadApiProfiles: async () => h.listing,
    updateApiProfile: h.updateApiProfile,
    setActiveApiProfile: h.setActiveApiProfile,
    createApiProfile: h.createApiProfile,
    getApiProfileUsage: h.getApiProfileUsage,
    deleteApiProfile: h.deleteApiProfile,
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

beforeEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  h.listing = structuredClone(listing);
  h.settings = {
    apiKey: "••••DDDD",
    apiBaseUrl: "https://regular.example",
    apiProfiles: {
      "claude-code": [
        {
          id: "prof_hipaa",
          name: "HIPAA",
          fields: { apiKey: "••••HHHH", apiBaseUrl: "https://hipaa.example", disablePromptCaching: true },
          openRouterProfileId: "none",
          createdAt: "",
          updatedAt: "",
        },
      ],
    },
  };
});
afterEach(() => {
  resetModelCatalogsForTesting();
  cleanup();
  vi.restoreAllMocks();
});

async function editHipaa() {
  render(<ApiSettings />);
  const bar = await screen.findByTestId("api-profile-bar-claude-code");
  fireEvent.change(within(bar).getByLabelText("Editing"), { target: { value: "prof_hipaa" } });
  return bar;
}

describe("Settings → API: editing a named profile", () => {
  it("shows the profile's own fields, and Save sends only what changed to the profile, not to Default", async () => {
    await editHipaa();
    const baseUrl = (await screen.findByLabelText(/^Base URL/)) as HTMLInputElement;
    await waitFor(() => expect(baseUrl.value).toBe("https://hipaa.example"));
    fireEvent.change(baseUrl, { target: { value: "https://hipaa2.example" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(h.updateAgentSettings).toHaveBeenCalledTimes(1));
    // Only the edited field: never the untouched masked key or a blank it did not load.
    expect(h.updateApiProfile).toHaveBeenCalledWith("claude-code", "prof_hipaa", { fields: { apiBaseUrl: "https://hipaa2.example" } });
    const flat = h.updateAgentSettings.mock.calls[0][0];
    for (const key of ["apiKey", "apiBaseUrl", "disablePromptCaching", "claudeCodeOpenRouterApiKey"]) expect(flat).not.toHaveProperty(key);
    // A global field on the same tab still saves, to the flat route.
    expect(flat).toHaveProperty("pathToClaudeCodeExecutable");
  });

  it("Duplicate copies on the server, opens the copy with the source's (masked) values, and a Save then writes nothing to it", async () => {
    const bar = await editHipaa();
    fireEvent.click(within(bar).getByRole("button", { name: "Duplicate" }));
    fireEvent.click(within(bar).getByRole("button", { name: "Create" }));
    await waitFor(() => expect(h.createApiProfile).toHaveBeenCalledWith("claude-code", { name: "HIPAA copy", copyFrom: "prof_hipaa" }));
    // The copy is selected and shows the source's values — not blanks.
    await waitFor(() => expect((within(bar).getByLabelText("Editing") as HTMLSelectElement).value).toBe("prof_copy"));
    const baseUrl = screen.getByLabelText(/^Base URL/) as HTMLInputElement;
    await waitFor(() => expect(baseUrl.value).toBe("https://hipaa.example"));
    // Save with nothing edited: the copy is not written at all, so its key and endpoint stay.
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(h.updateAgentSettings).toHaveBeenCalledTimes(1));
    expect(h.updateApiProfile).not.toHaveBeenCalled();
  });

  it("every bar action asks before discarding unsaved edits, and keeps them when declined", async () => {
    const bar = await editHipaa();
    const baseUrl = (await screen.findByLabelText(/^Base URL/)) as HTMLInputElement;
    await waitFor(() => expect(baseUrl.value).toBe("https://hipaa.example"));
    fireEvent.change(baseUrl, { target: { value: "https://edited.example" } });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    fireEvent.click(within(bar).getByRole("button", { name: "Make active" }));
    expect(confirm).toHaveBeenCalled();
    expect(h.setActiveApiProfile).not.toHaveBeenCalled();
    fireEvent.click(within(bar).getByRole("button", { name: "Duplicate" }));
    fireEvent.click(within(bar).getByRole("button", { name: "Create" }));
    expect(h.createApiProfile).not.toHaveBeenCalled();
    fireEvent.change(within(bar).getByLabelText(/OpenRouter credential/), { target: { value: "active" } });
    expect(h.updateApiProfile).not.toHaveBeenCalled();
    expect(baseUrl.value).toBe("https://edited.example");
    confirm.mockReturnValue(true);
    fireEvent.click(within(bar).getByRole("button", { name: "Make active" }));
    await waitFor(() => expect(h.setActiveApiProfile).toHaveBeenCalledWith("claude-code", "prof_hipaa"));
  });

  it("after a Save, switching profiles does not ask about unsaved changes (the saved key comes back as its mask)", async () => {
    const bar = await editHipaa();
    const baseUrl = (await screen.findByLabelText(/^Base URL/)) as HTMLInputElement;
    await waitFor(() => expect(baseUrl.value).toBe("https://hipaa.example"));
    fireEvent.change(baseUrl, { target: { value: "https://hipaa2.example" } });
    // The server now holds the edit; its next GET answers with it.
    h.updateAgentSettings.mockImplementationOnce(async () => {
      const profiles = h.settings.apiProfiles as { "claude-code": { fields: Record<string, unknown> }[] };
      profiles["claude-code"][0].fields.apiBaseUrl = "https://hipaa2.example";
      return h.settings;
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(h.updateAgentSettings).toHaveBeenCalledTimes(1));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    fireEvent.change(within(bar).getByLabelText("Editing"), { target: { value: "default" } });
    expect(confirm).not.toHaveBeenCalled();
    await waitFor(() => expect(baseUrl.value).toBe("https://regular.example"));
  });

  it("nothing is editable while Save is in flight (the form reloads from the saved answer)", async () => {
    await editHipaa();
    const baseUrl = (await screen.findByLabelText(/^Base URL/)) as HTMLInputElement;
    await waitFor(() => expect(baseUrl.value).toBe("https://hipaa.example"));
    let finish: (value: Record<string, unknown>) => void = () => {};
    h.updateAgentSettings.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(h.updateAgentSettings).toHaveBeenCalledTimes(1));
    expect(baseUrl.closest("fieldset")?.disabled).toBe(true);
    finish(h.settings);
    await waitFor(() => expect(baseUrl.closest("fieldset")?.disabled).toBe(false));
  });

  it("a contained profile's policy and allowed targets save at once from the bar", async () => {
    (h.listing as { profiles: { "claude-code": Record<string, unknown>[] } }).profiles["claude-code"][1] = {
      id: "prof_hipaa",
      name: "HIPAA",
      openRouterProfileId: "none",
      contentPolicy: "contained",
      allowedHandoffProfiles: [],
    };
    const bar = await editHipaa();
    const policy = within(bar).getByTestId("api-profile-content-policy");
    const contained = within(policy).getByLabelText("Keep this profile’s content contained") as HTMLInputElement;
    expect(contained.checked).toBe(true);
    // Every other harness profile is a possible target, the profile itself is not.
    expect(within(policy).queryByLabelText(/Claude Code · HIPAA/)).toBeNull();
    fireEvent.click(within(policy).getByLabelText("Codex · Default"));
    await waitFor(() =>
      expect(h.updateApiProfile).toHaveBeenCalledWith("claude-code", "prof_hipaa", { allowedHandoffProfiles: [{ provider: "codex", id: "default" }] }),
    );
    fireEvent.click(contained);
    await waitFor(() => expect(h.updateApiProfile).toHaveBeenCalledWith("claude-code", "prof_hipaa", { contentPolicy: "open" }));
  });

  it("a daemon whose listing has no content policy shows no policy controls", async () => {
    const bar = await editHipaa();
    await screen.findByLabelText(/^Base URL/);
    expect(within(bar).queryByTestId("api-profile-content-policy")).toBeNull();
  });

  it("Delete says how many chats run on the profile before deleting it", async () => {
    const bar = await editHipaa();
    fireEvent.click(within(bar).getByRole("button", { name: "Delete" }));
    expect(await screen.findByText(/3 chats run on “HIPAA”/)).toBeTruthy();
    expect(h.deleteApiProfile).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Delete profile" }));
    await waitFor(() => expect(h.deleteApiProfile).toHaveBeenCalledWith("claude-code", "prof_hipaa"));
  });

  it("with no profiles defined, Save is the flat snapshot it always was", async () => {
    h.settings = { apiKey: "••••DDDD" };
    render(<ApiSettings />);
    await screen.findByTestId("api-profile-bar-claude-code");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(h.updateAgentSettings).toHaveBeenCalledTimes(1));
    expect(h.updateApiProfile).not.toHaveBeenCalled();
    expect(h.updateAgentSettings.mock.calls[0][0]).toMatchObject({ apiKey: "••••DDDD" });
  });
});
