// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, waitFor, fireEvent, cleanup, within } from "@testing-library/react";
import ApiSettings from "./ApiSettings";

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
  createApiProfile: vi.fn(async (_p: string, input: { name: string }) => ({ id: "prof_new", name: input.name, fields: {} })),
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
  h.listing = listing;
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
afterEach(cleanup);

async function editHipaa() {
  render(<ApiSettings />);
  const bar = await screen.findByTestId("api-profile-bar-claude-code");
  fireEvent.change(within(bar).getByLabelText("Editing"), { target: { value: "prof_hipaa" } });
  return bar;
}

describe("Settings → API: editing a named profile", () => {
  it("shows the profile's own fields, and Save sends them — masks untouched — to the profile, not to Default", async () => {
    await editHipaa();
    const baseUrl = (await screen.findByLabelText(/^Base URL/)) as HTMLInputElement;
    await waitFor(() => expect(baseUrl.value).toBe("https://hipaa.example"));
    fireEvent.change(baseUrl, { target: { value: "https://hipaa2.example" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(h.updateAgentSettings).toHaveBeenCalledTimes(1));
    expect(h.updateApiProfile).toHaveBeenCalledWith(
      "claude-code",
      "prof_hipaa",
      expect.objectContaining({ fields: expect.objectContaining({ apiKey: "••••HHHH", apiBaseUrl: "https://hipaa2.example", disablePromptCaching: true }) }),
    );
    const flat = h.updateAgentSettings.mock.calls[0][0];
    for (const key of ["apiKey", "apiBaseUrl", "disablePromptCaching", "claudeCodeOpenRouterApiKey"]) expect(flat).not.toHaveProperty(key);
    // A global field on the same tab still saves, to the flat route.
    expect(flat).toHaveProperty("pathToClaudeCodeExecutable");
  });

  it("Duplicate asks the server to copy the profile — keys never round-trip through the page", async () => {
    const bar = await editHipaa();
    fireEvent.click(within(bar).getByRole("button", { name: "Duplicate" }));
    fireEvent.click(within(bar).getByRole("button", { name: "Create" }));
    await waitFor(() => expect(h.createApiProfile).toHaveBeenCalledWith("claude-code", { name: "HIPAA copy", copyFrom: "prof_hipaa" }));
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
