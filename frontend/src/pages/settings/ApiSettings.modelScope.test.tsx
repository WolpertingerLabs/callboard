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
  ["openrouter", "openRouterUtilitySonnetModel"],
  ["openrouter", "openRouterUtilityOpusModel"],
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
    expect(field("haikuModel").placeholder).toBe("(unset: no haiku for this key)");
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
    await waitFor(() => expect(voice()).toEqual([`Default (${scopedModel("voice", "default")})`, scopedModel("voice", "default")]));
    await waitFor(() => expect(speech()).toEqual([`Default (${scopedModel("speech", "default")})`, scopedModel("speech", "default")]));
    const label = (id: string) => document.getElementById(field(id).getAttribute("aria-describedby")!)?.textContent;
    expect(label("openRouterVoiceModel")).toBe("Models this key can use");
    edit(bar, "prof_a");
    await waitFor(() => expect(speech()).toEqual([`Default (${scopedModel("speech", "prof_a")})`, scopedModel("speech", "prof_a")]));
    expect(voice()).toEqual(["Default (d/voice)"]);
    expect(label("openRouterVoiceModel")).toBe("All OpenRouter models (key rejected)");
  });

  const labelled = (id: string) => document.getElementById(field(id).getAttribute("aria-describedby")!)?.textContent;
  const first = (id: string) => (field(id) as unknown as HTMLSelectElement).options[0].textContent;

  it("names no default while the list loads or after it failed, says which, and can retry", async () => {
    let fail!: () => void;
    const wait = new Promise<void>((r) => (fail = r));
    daemon.answers.set("/api/voice/", { wait, status: 500, body: {} });
    await open("openrouter");
    for (const id of ["openRouterVoiceModel", "openRouterTtsModel"]) {
      expect(first(id)).toBe("Default");
      expect(labelled(id)).toBe("Loading models…");
    }
    expect(first("openRouterTtsVoice")).toBe("Default");
    fail();
    for (const id of ["openRouterVoiceModel", "openRouterTtsModel"]) {
      await waitFor(() => expect(labelled(id)).toBe("Couldn't load the models."));
      expect(first(id)).toBe("Default");
    }
    daemon.answers.delete("/api/voice/");
    for (const retry of screen.getAllByRole("button", { name: "Retry" })) fireEvent.click(retry);
    await waitFor(() => expect(first("openRouterVoiceModel")).toBe(`Default (${scopedModel("voice", "default")})`));
    await waitFor(() => expect(first("openRouterTtsModel")).toBe(`Default (${scopedModel("speech", "default")})`));
  });

  it("one save drops every list and fetches each once, though a named profile takes two writes", async () => {
    const bar = await open("openrouter");
    edit(bar, "prof_a");
    await waitFor(() => expect(labelled("openRouterVoiceModel")).toBe("Models this key can use"));
    await waitFor(() => expect(labelled("openRouterTtsModel")).toBe("Models this key can use"));
    fireEvent.change(field("openRouterApiKey"), { target: { value: "sk-or-new" } });
    daemon.requests.length = 0;
    let answer!: () => void;
    const wait = new Promise<void>((r) => (answer = r));
    daemon.answers.set("/api/voice/", { wait, body: { models: [], list: "key", defaultModel: "x/y", defaultVoice: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(first("openRouterVoiceModel")).toBe("Default"));
    expect(first("openRouterTtsModel")).toBe("Default");
    answer();
    await waitFor(() => expect(labelled("openRouterVoiceModel")).toMatch(/^Models this key can use/));
    expect(daemon.requests.filter((r) => r.method === "PUT")).toHaveLength(2);
    const lists = daemon.requests.filter((r) => /\/models\?/.test(r.url)).map((r) => r.url);
    expect(lists.length).toBeGreaterThan(2);
    expect(new Set(lists).size).toBe(lists.length);
  });

  const speech = (models: [id: string, voices: string[] | null, mp3?: boolean][], defaultModel: string, defaultVoice: string) =>
    daemon.answers.set("/api/voice/speech/models", {
      body: {
        list: "key",
        models: models.map(([id, voices, mp3 = true]) => ({ id, name: id, voices, defaultVoice: voices?.[0] ?? null, formats: [], mp3 })),
        defaultModel,
        defaultVoice,
      },
    });
  const saveVoice = (voice: string) => ((daemon.answers.get("/api/agent-settings") as { body: Record<string, unknown> }).body.openRouterTtsVoice = voice);

  it("a saved voice with a substitute default that has it: both are shown plainly", async () => {
    saveVoice("luna");
    speech(
      [
        ["a/no-voice", ["kore"]],
        ["d/aura", ["asteria", "luna"]],
      ],
      "d/aura",
      "asteria",
    );
    await open("openrouter");
    await waitFor(() => expect(first("openRouterTtsModel")).toBe("Default (d/aura)"));
    const voice = field("openRouterTtsVoice") as unknown as HTMLSelectElement;
    expect([voice.value, voice.selectedOptions[0].textContent]).toEqual(["luna", "luna"]);
    expect(labelled("openRouterTtsModel")).toBe("Models this key can use");
    // Without the saved voice another model may be picked, so nothing is named until it is saved.
    expect(first("openRouterTtsVoice")).toBe("Default");
    fireEvent.change(voice, { target: { value: "" } });
    expect(first("openRouterTtsModel")).toBe("Default");
  });

  it("a saved voice none of the key's models has: the default stays, said to be unavailable to this key", async () => {
    saveVoice("bf_emma");
    speech([["d/aura", ["asteria"]]], "hexgrad/kokoro-82m", "af_heart");
    await open("openrouter");
    await waitFor(() => expect(first("openRouterTtsModel")).toBe("Default (hexgrad/kokoro-82m, not available to this key)"));
    const voice = field("openRouterTtsVoice") as unknown as HTMLSelectElement;
    expect([voice.value, voice.selectedOptions[0].textContent]).toEqual(["bf_emma", "bf_emma"]);
    expect(labelled("openRouterTtsModel")).toMatch(/none of its models lists the voice “bf_emma”\. Choose a model, or clear the voice\./);
    fireEvent.change(voice, { target: { value: "" } });
    expect(first("openRouterTtsModel")).toBe("Default");
    expect(labelled("openRouterTtsModel")).toBe("Models this key can use");
  });

  it("the saved voice is the edited profile's, not Default's", async () => {
    saveVoice("luna");
    speech([["d/aura", ["asteria", "luna"]]], "d/aura", "asteria");
    const bar = await open("openrouter");
    await waitFor(() => expect(first("openRouterTtsVoice")).toBe("Default"));
    edit(bar, "prof_a"); // no voice saved there: the default model's own is used, and can be named
    await waitFor(() => expect((field("openRouterTtsVoice") as unknown as HTMLSelectElement).value).toBe(""));
    await waitFor(() => expect(first("openRouterTtsModel")).toBe("Default (d/aura)"));
    expect(first("openRouterTtsVoice")).toBe("Default (asteria)");
  });

  it("a save whose second write fails still drops the lists: the first went through", async () => {
    const bar = await open("openrouter");
    edit(bar, "prof_a");
    await waitFor(() => expect(labelled("openRouterVoiceModel")).toBe("Models this key can use"));
    fireEvent.change(field("openRouterApiKey"), { target: { value: "sk-or-new" } });
    let puts = 0;
    const real = fetch;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.method === "PUT" && ++puts === 2) return { ok: false, status: 500, json: async () => ({ error: "no" }), text: async () => "" };
      return real(url, init);
    });
    daemon.requests.length = 0;
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(daemon.requests.some((r) => r.url.startsWith("/api/voice/models?"))).toBe(true));
    expect(puts).toBe(2);
  });

  it("a key with no usable speech or voice model doesn't have its default passed off as usable", async () => {
    speech([["g/pcm-only", ["kore"], false]], "hexgrad/kokoro-82m", "af_heart");
    daemon.answers.set("/api/voice/models", { body: { models: [], list: "key", defaultModel: "openai/whisper-large-v3-turbo" } });
    await open("openrouter");
    await waitFor(() => expect(first("openRouterTtsModel")).toBe("Default (hexgrad/kokoro-82m, not available to this key)"));
    expect(first("openRouterTtsVoice")).toBe("Default (af_heart)");
    expect(labelled("openRouterTtsModel")).toMatch(/no model that read aloud can use/);
    await waitFor(() => expect(first("openRouterVoiceModel")).toBe("Default (openai/whisper-large-v3-turbo, not available to this key)"));
    expect(labelled("openRouterVoiceModel")).toMatch(/no model that can transcribe/);
  });
});
