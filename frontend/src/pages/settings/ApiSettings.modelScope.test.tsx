/**
 * Settings → API lists models for the profile each tab is *editing*, not the
 * active one, and its role-model placeholders are what the daemon will set.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { fakeModelDaemon, scopedModel } from "../../testing/fakeModelDaemon";
import { resetModelCatalogsForTesting } from "../../hooks/useModelCatalog";
import { resetSystemInfoCache } from "../../api";
import ApiSettings from "./ApiSettings";

const tab = vi.hoisted(() => ({ provider: "claude-code" }));
vi.mock("../../utils/localStorage", async (importOriginal) => ({ ...(await importOriginal<object>()), getDefaultProvider: () => tab.provider }));

const profile = (id: string, fields: object) => ({ id, name: id.toUpperCase(), fields, openRouterProfileId: "none", createdAt: "", updatedAt: "" });
let daemon: ReturnType<typeof fakeModelDaemon>;
beforeEach(() => {
  resetModelCatalogsForTesting();
  resetSystemInfoCache();
  daemon = fakeModelDaemon();
  daemon.answers.set("/api/agent-settings/profiles", { body: daemon.listing });
  daemon.answers.set("/api/agent-settings", {
    body: {
      claudeCodeUseOpenRouter: true,
      claudeCodeOpenRouterApiKey: "••••1111",
      codexUseOpenRouter: true,
      codexOpenRouterApiKey: "••••2222",
      openRouterApiKey: "••••3333",
      openRouterUtilityCompletions: true,
      apiProfiles: {
        "claude-code": [profile("prof_a", { claudeCodeUseOpenRouter: true, claudeCodeOpenRouterApiKey: "••••4444" })],
        codex: [profile("prof_a", { codexUseOpenRouter: true, codexOpenRouterApiKey: "••••5555" })],
        pi: [profile("prof_a", { piApiKey: "••••6666" })],
        openrouter: [profile("prof_a", { openRouterApiKey: "••••7777", openRouterUtilityCompletions: true })],
      },
    },
  });
  daemon.answers.set("/api/engines", { body: { engines: [] } });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const shown = () => screen.queryAllByRole("option").flatMap((o) => /only\/[a-z_-]+/.exec(o.textContent ?? "") ?? []);
async function open(provider: string) {
  tab.provider = provider;
  render(<ApiSettings />);
  return screen.findByTestId(`api-profile-bar-${provider}`);
}
const edit = (bar: HTMLElement, id: string) => fireEvent.change(within(bar).getByLabelText("Editing"), { target: { value: id } });
const field = (id: string) => document.getElementById(id) as HTMLInputElement;

describe.each([
  ["claude-code", "model"],
  ["codex", "codexModel"],
  ["pi", "piModel"],
  ["openrouter", "openRouterUtilityHaikuModel"],
])("%s tab", (provider, id) => {
  it("lists the edited profile's models, Default by name", async () => {
    const bar = await open(provider);
    fireEvent.focus(field(id));
    await waitFor(() => expect(shown().filter((m) => m.startsWith(`only/${provider}-`))).toEqual([scopedModel(provider, "default")]));
    edit(bar, "prof_a");
    await waitFor(() => expect(field(id)).toBeTruthy());
    fireEvent.focus(field(id));
    await waitFor(() => expect(shown().filter((m) => m.startsWith(`only/${provider}-`))).toEqual([scopedModel(provider, "prof_a")]));
  });
});

describe("Claude role-model placeholders", () => {
  const roles = (body: object) => ({ body: { models: [{ id: "anthropic/claude-opus-9", name: "", promptPrice: "0", completionPrice: "0" }], ...body } });
  it("show what the daemon sets for the edited profile, not the newest in the list; a role it sets nothing for says so", async () => {
    daemon.answers.set(
      "provider=claude-code&apiProfile=default",
      roles({ list: "key", roleDefaults: { opus: "anthropic/claude-opus-5.5", sonnet: "anthropic/claude-sonnet-5" } }),
    );
    daemon.answers.set("provider=claude-code&apiProfile=prof_a", roles({ list: "public", listReason: "no-key", roleDefaults: {} }));
    const bar = await open("claude-code");
    await waitFor(() => expect(field("opusModel").placeholder).toBe("anthropic/claude-opus-5.5"));
    expect(field("sonnetModel").placeholder).toBe("anthropic/claude-sonnet-5");
    expect(field("subagentModel").placeholder).toBe("anthropic/claude-sonnet-5");
    expect(field("haikuModel").placeholder).toBe("(not set: this key can use no haiku model)");
    edit(bar, "prof_a");
    await waitFor(() => expect(field("opusModel").placeholder).toBe("(not set)"));
  });

  it("guess nothing when the daemon doesn't say", async () => {
    daemon.answers.set("provider=claude-code", roles({}));
    await open("claude-code");
    await waitFor(() => expect(daemon.requests.some((r) => r.url.includes("provider=claude-code"))).toBe(true));
    expect(field("opusModel").placeholder).toBe("(default)");
  });
});

describe("voice and read-aloud", () => {
  it("list the edited OpenRouter profile's models and say whose they are; a saved model not listed stays selected", async () => {
    daemon.answers.set("/api/voice/models?apiProfile=prof_a", { body: { models: [], defaultModel: "d/voice", list: "public", listReason: "key-rejected" } });
    const bar = await open("openrouter");
    const voice = () =>
      within(field("openRouterVoiceModel"))
        .queryAllByRole("option")
        .map((o) => o.textContent);
    const speech = () =>
      within(field("openRouterTtsModel"))
        .queryAllByRole("option")
        .map((o) => o.textContent);
    await waitFor(() => expect(voice()).toEqual(["Default (d/voice)", scopedModel("voice", "default")]));
    await waitFor(() => expect(speech()).toEqual(["Default (d/speech)", scopedModel("speech", "default")]));
    const label = (id: string) => document.getElementById(field(id).getAttribute("aria-describedby")!)?.textContent;
    expect(label("openRouterVoiceModel")).toBe("Models this key can use");
    edit(bar, "prof_a");
    await waitFor(() => expect(speech()).toEqual(["Default (d/speech)", scopedModel("speech", "prof_a")]));
    expect(voice()).toEqual(["Default (d/voice)"]);
    expect(label("openRouterVoiceModel")).toBe("All OpenRouter models (key rejected)");
  });
});
