/**
 * Whose models each picker shows. A list belongs to one engine's API profile,
 * and must never appear under another: not while loading, not on failure, not
 * from an answer that arrives after a switch, not after a settings save.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState, type ComponentProps } from "react";
import { fakeModelDaemon, scopedModel } from "../testing/fakeModelDaemon";
import { resetModelCatalogsForTesting } from "../hooks/useModelCatalog";
import { saveDefaultApiProfile } from "../utils/localStorage";
import { resetSystemInfoCache, updateAgentSettings, type OpenRouterListScope } from "../api";
import OpenRouterModelSelector from "./OpenRouterModelSelector";
import PiModelSelector from "./PiModelSelector";
import ProviderConfigPicker from "./ProviderConfigPicker";
import ForkHandoffModal from "./ForkHandoffModal";
import AskAsideControls from "./AskAsideControls";
import ModelAliasesSettings from "../pages/settings/ModelAliasesSettings";

let daemon: ReturnType<typeof fakeModelDaemon>;
beforeEach(() => {
  resetModelCatalogsForTesting();
  resetSystemInfoCache();
  localStorage.clear();
  daemon = fakeModelDaemon();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const options = () => screen.queryAllByRole("option").map((o) => o.textContent ?? "");
/** The scoped models on screen, by id. */
const shown = () => options().flatMap((t) => /only\/[a-z_-]+/.exec(t) ?? []);
const gets = (path: string) => daemon.requests.filter((r) => r.method === "GET" && r.url.startsWith(path)).map((r) => r.url);
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

const claude = (apiProfile: string): OpenRouterListScope => ({ surface: "claude-code", apiProfile });

describe.each([
  [
    "OpenRouter",
    "claude-code",
    "/api/openrouter/models?provider=claude-code&apiProfile=",
    (profile: string | null, value = "", onChange: (v: string) => void = vi.fn()) => (
      <OpenRouterModelSelector scope={profile === null ? null : claude(profile)} value={value} onChange={onChange} />
    ),
  ],
  [
    "pi",
    "pi",
    "/api/pi/models?providerId=openrouter&apiProfile=",
    (profile: string | null, value = "", onChange: (v: string) => void = vi.fn()) => <PiModelSelector apiProfile={profile} value={value} onChange={onChange} />,
  ],
] as const)("%s list isolation", (_name, surface, url, picker) => {
  it("switching profile shows nothing of the old one's while the new one loads, then only the new one's", async () => {
    const view = render(picker("prof_a"));
    fireEvent.focus(screen.getByRole("combobox"));
    await waitFor(() => expect(shown()).toEqual([scopedModel(surface, "prof_a")]));
    const b = deferred();
    daemon.answers.set(`${url}prof_b`, { wait: b.promise });
    view.rerender(picker("prof_b"));
    expect(shown()).toEqual([]);
    await act(async () => b.resolve());
    await waitFor(() => expect(shown()).toEqual([scopedModel(surface, "prof_b")]));
  });

  it("an answer for the old profile that arrives after the switch never shows under the new one", async () => {
    const a = deferred();
    daemon.answers.set(`${url}prof_a`, { wait: a.promise });
    const view = render(picker("prof_a"));
    fireEvent.focus(screen.getByRole("combobox"));
    view.rerender(picker("prof_b"));
    await waitFor(() => expect(shown()).toEqual([scopedModel(surface, "prof_b")]));
    await act(async () => a.resolve());
    expect(shown()).toEqual([scopedModel(surface, "prof_b")]);
  });

  it("a new profile whose list can't be had shows an empty list, not the old one's", async () => {
    const view = render(picker("prof_a"));
    fireEvent.focus(screen.getByRole("combobox"));
    await waitFor(() => expect(shown()).toHaveLength(1));
    daemon.answers.set(`${url}prof_b`, { status: 500, body: { error: "no" } });
    view.rerender(picker("prof_b"));
    await waitFor(() => expect(gets(`${url}prof_b`)).toHaveLength(1));
    await act(async () => {});
    expect(shown()).toEqual([]);
    expect(screen.queryByTestId("model-list-label")).toBeNull();
  });

  it("a settings save drops the open list at once: the key may have changed", async () => {
    render(picker("prof_a"));
    fireEvent.focus(screen.getByRole("combobox"));
    await waitFor(() => expect(shown()).toHaveLength(1));
    const reread = deferred();
    daemon.answers.set(url, { wait: reread.promise, status: 500, body: {} });
    await act(async () => void (await updateAgentSettings({})));
    expect(shown()).toEqual([]);
    // Still nothing when the re-read fails.
    await act(async () => reread.resolve());
    expect(shown()).toEqual([]);
  });

  it("a read that left before the save can't bring the old key's list back", async () => {
    const before = deferred();
    daemon.answers.set(url, { wait: before.promise });
    render(picker("prof_a"));
    fireEvent.focus(screen.getByRole("combobox"));
    await waitFor(() => expect(gets(url)).toHaveLength(1));
    daemon.answers.set(url, { status: 500, body: {} });
    await act(async () => void (await updateAgentSettings({})));
    await act(async () => before.resolve());
    expect(shown()).toEqual([]);
  });

  it("a refresh that left before the save can't either", async () => {
    render(picker("prof_a"));
    fireEvent.focus(screen.getByRole("combobox"));
    await waitFor(() => expect(shown()).toHaveLength(1));
    const press = deferred();
    daemon.answers.set("/api/models/refresh", { wait: press.promise });
    fireEvent.mouseDown(screen.getByTestId("model-list-refresh"));
    const reread = deferred();
    daemon.answers.set(url, { wait: reread.promise, status: 500, body: {} });
    await act(async () => void (await updateAgentSettings({})));
    daemon.answers.delete(url); // the refresh's own re-read would get the list
    await act(async () => press.resolve());
    expect(shown()).toEqual([]);
    await act(async () => reread.resolve());
    expect(shown()).toEqual([]);
  });

  it("a list whose profile was deleted (409) is dropped, a passing failure keeps it", async () => {
    render(picker("prof_a"));
    fireEvent.focus(screen.getByRole("combobox"));
    await waitFor(() => expect(shown()).toHaveLength(1));
    daemon.answers.set("/api/models/refresh", { status: 500, body: {} });
    fireEvent.mouseDown(screen.getByTestId("model-list-refresh"));
    await waitFor(() => expect(screen.getByTestId("model-list-refresh").textContent).toMatch(/Couldn't refresh/));
    expect(shown()).toHaveLength(1);
    daemon.answers.set("/api/models/refresh", { status: 409, body: { error: "gone", code: "api_profile_missing" } });
    fireEvent.mouseDown(screen.getByTestId("model-list-refresh"));
    await waitFor(() => expect(shown()).toEqual([]));
  });

  it("a first load that fails stops saying Loading, offers a retry, and the retry loads the list", async () => {
    const first = deferred();
    daemon.answers.set(url, { wait: first.promise, status: 500, body: {} });
    render(picker("prof_a"));
    const input = screen.getByRole("combobox");
    fireEvent.focus(input);
    const row = () => screen.getByTestId("model-list-refresh");
    const described = () => document.getElementById(input.getAttribute("aria-describedby") ?? "none")?.textContent;
    expect(row().textContent).toMatch(/Loading…/);
    expect(described()).toBe("Loading the model list…");
    expect(screen.getByTestId("model-list-announcer").textContent).toBe("");
    await act(async () => first.resolve());
    await waitFor(() => expect(row().textContent).toMatch(/Couldn't load.*Retry/));
    expect(described()).toBe("Couldn't load the model list.");
    expect(screen.getByTestId("model-list-announcer").textContent).toBe("Couldn't load the model list.");
    daemon.answers.delete(url);
    const retry = deferred();
    daemon.answers.set(url, { wait: retry.promise });
    fireEvent.mouseDown(row());
    await waitFor(() => expect(row().textContent).toMatch(/Loading…/)); // no longer "Couldn't load"
    await act(async () => retry.resolve());
    await waitFor(() => expect(shown()).toEqual([scopedModel(surface, "prof_a")]));
    expect(row().textContent).toMatch(/Refresh list/);
  });

  it("a deleted profile (409) says so from the first load on", async () => {
    daemon.answers.set(url, { status: 409, body: { error: "gone" } });
    render(picker("prof_gone"));
    const input = screen.getByRole("combobox");
    fireEvent.focus(input);
    expect((await screen.findByTestId("model-list-label")).textContent).toBe("This API profile no longer exists");
    expect(document.getElementById(input.getAttribute("aria-describedby")!)?.textContent).toMatch(/^This API profile no longer exists\./);
  });

  it("the highlight starts over on another profile's list: Enter picks its first model, ↓ doesn't jump to the footer", async () => {
    const models = (ids: string[]) =>
      surface === "pi"
        ? ids.map((value) => ({ value, displayName: "Name", description: "" }))
        : ids.map((id) => ({ id, name: id, promptPrice: "0", completionPrice: "0" }));
    daemon.answers.set(`${url}prof_a`, { body: { models: models(["a/1", "a/2", "a/3", "a/4", "a/5", "a/6"]), list: "key" } });
    daemon.answers.set(`${url}prof_b`, { body: { models: models(["b/1", "b/2", "b/3", "b/4", "b/5", "b/6"]), list: "key" } });
    const onChange = vi.fn();
    const view = render(picker("prof_a", "", onChange));
    const input = screen.getByRole("combobox");
    fireEvent.focus(input);
    await waitFor(() => expect(options()).toHaveLength(6));
    for (let i = 0; i < 5; i++) fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Escape" });
    view.rerender(picker("prof_b", "", onChange));
    fireEvent.focus(input);
    await waitFor(() => expect(options()[0]).toContain("b/1"));
    expect(screen.getAllByRole("option")[0].getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onChange.mock.calls).toEqual([["b/2"]]);
    expect(daemon.requests.filter((r) => r.method === "POST")).toEqual([]);
  });

  it("the highlight comes back into a list that got shorter", async () => {
    const list = (n: number) => ({
      body: {
        list: "key",
        models: Array.from({ length: n }, (_, i) =>
          surface === "pi" ? { value: `m/${i}`, displayName: "Name", description: "" } : { id: `m/${i}`, name: "", promptPrice: "0", completionPrice: "0" },
        ),
      },
    });
    daemon.answers.set(url, list(5));
    render(picker("prof_a"));
    const input = screen.getByRole("combobox");
    fireEvent.focus(input);
    await waitFor(() => expect(options()).toHaveLength(5));
    for (let i = 0; i < 4; i++) fireEvent.keyDown(input, { key: "ArrowDown" });
    daemon.answers.set(url, list(2));
    await act(async () => void (await updateAgentSettings({})));
    await waitFor(() => expect(options()).toHaveLength(2));
    expect(screen.getAllByRole("option")[0].getAttribute("aria-selected")).toBe("true");
  });

  it("switching profile leaves the footer and forgets the other list's refresh", async () => {
    const view = render(picker("prof_a", "zzz-nothing"));
    const input = screen.getByRole("combobox");
    fireEvent.focus(input);
    await screen.findByTestId("model-list-label");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(screen.getByTestId("model-list-announcer").textContent).toMatch(/^Model list refreshed\./));
    daemon.requests.length = 0;
    view.rerender(picker("prof_b", "zzz-nothing"));
    await screen.findByTestId("model-list-label");
    expect(screen.getByTestId("model-list-announcer").textContent).toBe("");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(daemon.requests.filter((r) => r.method === "POST")).toEqual([]);
  });

  it("Refresh list refreshes the profile on screen, and re-reads only that list", async () => {
    const view = render(picker("prof_a"));
    fireEvent.focus(screen.getByRole("combobox"));
    await waitFor(() => expect(shown()).toHaveLength(1));
    view.rerender(picker("prof_b"));
    await waitFor(() => expect(shown()).toEqual([scopedModel(surface, "prof_b")]));
    daemon.requests.length = 0;
    fireEvent.mouseDown(screen.getByTestId("model-list-refresh"));
    await waitFor(() => expect(gets(url)).toEqual([`${url}prof_b`]));
    expect(daemon.requests.find((r) => r.method === "POST")?.body).toEqual(
      surface === "pi"
        ? { provider: "pi", piProviderId: "openrouter", apiProfile: "prof_b" }
        : { provider: "openrouter", surface: "claude-code", apiProfile: "prof_b" },
    );
  });

  it("while the profile isn't known nothing is requested or listed, the field says Loading, and it still takes text", async () => {
    const onChange = vi.fn();
    render(picker(null, "", onChange));
    const input = screen.getByRole("combobox");
    fireEvent.focus(input);
    await act(async () => {});
    expect(daemon.requests).toEqual([]);
    expect(options()).toEqual([]);
    const footer = screen.getByTestId("model-list-refresh");
    expect(footer.textContent).toMatch(/Loading…/);
    expect(document.getElementById(input.getAttribute("aria-describedby")!)?.textContent).toBe("Loading the model list…");
    fireEvent.mouseDown(footer); // nothing to refresh yet
    expect(daemon.requests).toEqual([]);
    fireEvent.change(input, { target: { value: "my/model" } });
    expect(onChange).toHaveBeenCalledWith("my/model");
  });

  it.each([
    [{ list: "key" }, "Models this key can use"],
    [{ list: "public", listReason: "no-key" }, "All OpenRouter models (no key saved)"],
    [{ list: "public", listReason: "key-rejected" }, "All OpenRouter models (key rejected)"],
    [{ list: "public", listReason: "unsupported" }, "All OpenRouter models (this endpoint can't filter by key)"],
    [{ list: "public", listReason: "unavailable", refreshFailed: true }, "All OpenRouter models (couldn't check this key)"],
    [{ list: "public", listReason: "something-newer" }, "All OpenRouter models"],
    [{}, undefined],
  ])("labels %j as %s, on screen and to a screen reader", async (info, label) => {
    const models =
      surface === "pi" ? [{ value: "v/m", displayName: "M", description: "" }] : [{ id: "v/m", name: "M", promptPrice: "0", completionPrice: "0" }];
    daemon.answers.set(url, { body: { models, ...info } });
    render(picker("prof_a"));
    const input = screen.getByRole("combobox");
    fireEvent.focus(input);
    await screen.findByRole("option");
    expect(screen.queryByTestId("model-list-label")?.textContent).toBe(label);
    const described = document.getElementById(input.getAttribute("aria-describedby") ?? "none");
    expect(described?.textContent).toBe(label);
    const spoken = screen.getByTestId("model-list-refresh").getAttribute("aria-label")!;
    if (label) expect(spoken.startsWith(`${label}. `)).toBe(true);
    else expect(spoken).toMatch(/^Refresh the model list/);
  });

  it("a key with no usable model says so instead of showing a blank box; typing still works", async () => {
    daemon.answers.set(url, { body: { models: [], list: "key" } });
    const saved = vi.fn();
    function Host() {
      const [value, setValue] = useState("");
      return picker("prof_a", value, (v) => {
        setValue(v);
        saved(v);
      });
    }
    render(<Host />);
    const input = screen.getByRole("combobox") as HTMLInputElement;
    fireEvent.focus(input);
    expect((await screen.findAllByText(/This key has no models that support tool calling\. You can still type a model ID\./)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Couldn't/)).toBeNull();
    fireEvent.change(input, { target: { value: "planner" } });
    expect(screen.getByText("“planner” isn't in this list. You can still use it.")).toBeTruthy();
    expect(document.getElementById(input.getAttribute("aria-describedby")!)?.textContent).toMatch(/^Models this key can use\. “planner” isn't in this list/);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input.value).toBe("planner");
    expect(saved.mock.calls).toEqual([["planner"]]);
  });

  it("a saved model the key's list lacks stays in the field, unchanged", async () => {
    const onChange = vi.fn();
    render(picker("prof_a", "vendor/not-listed:nitro", onChange));
    const input = screen.getByRole("combobox") as HTMLInputElement;
    fireEvent.focus(input);
    await screen.findByTestId("model-list-label");
    expect(input.value).toBe("vendor/not-listed:nitro");
    expect(onChange).not.toHaveBeenCalled();
  });
});

it("a refresh overtaken by a save, when it ends, doesn't clear a newer one's Refreshing", async () => {
  render(<OpenRouterModelSelector scope={claude("prof_a")} value="" onChange={vi.fn()} />);
  fireEvent.focus(screen.getByRole("combobox"));
  await waitFor(() => expect(shown()).toHaveLength(1));
  const press = async (wait: Promise<void>) => {
    daemon.answers.set("/api/models/refresh", { wait });
    await act(async () => void fireEvent.mouseDown(screen.getByTestId("model-list-refresh")));
  };
  const [first, second] = [deferred(), deferred()];
  await press(first.promise);
  await act(async () => void (await updateAgentSettings({})));
  await waitFor(() => expect(shown()).toHaveLength(1));
  await press(second.promise);
  await act(async () => first.resolve());
  expect(screen.getByTestId("model-list-refresh").textContent).toMatch(/Refreshing/);
  await act(async () => second.resolve());
  await waitFor(() => expect(screen.getByTestId("model-list-refresh").textContent).toMatch(/Refresh list/));
});

describe("a pi profile on another provider", () => {
  it("a refresh overtaken by a settings save doesn't stay Refreshing", async () => {
    render(<PiModelSelector providerId="anthropic" apiProfile="prof_ant" value="" onChange={vi.fn()} />);
    fireEvent.focus(screen.getByRole("combobox"));
    await screen.findAllByText("anthropic-native");
    const press = deferred();
    daemon.answers.set("/api/models/refresh", { wait: press.promise });
    fireEvent.mouseDown(screen.getByTestId("model-list-refresh"));
    expect(screen.getByTestId("model-list-refresh").textContent).toMatch(/Refreshing/);
    await act(async () => void (await updateAgentSettings({})));
    await act(async () => press.resolve());
    await waitFor(() => expect(screen.getByTestId("model-list-refresh").textContent).toMatch(/Refresh list/));
  });

  it("asks for that provider's list, without a profile, and refreshes it the same way", async () => {
    render(<PiModelSelector providerId="anthropic" apiProfile="prof_ant" value="" onChange={vi.fn()} />);
    fireEvent.focus(screen.getByRole("combobox"));
    await screen.findAllByText("anthropic-native");
    expect(screen.queryByTestId("model-list-label")).toBeNull();
    fireEvent.mouseDown(screen.getByTestId("model-list-refresh"));
    // The daemon refuses apiProfile here (400).
    await waitFor(() => expect(daemon.requests.find((r) => r.method === "POST")?.body).toEqual({ provider: "pi", piProviderId: "anthropic" }));
    expect(gets("/api/pi/models")[0]).toBe("/api/pi/models?providerId=anthropic");
  });
});

// ── Which list each picker asks for ─────────────────────────────────

const base = { onProviderChange: vi.fn(), effort: undefined, onEffortChange: vi.fn(), onOpenApiSettings: vi.fn(), codexConfigured: true };
const configPicker = (props: Partial<ComponentProps<typeof ProviderConfigPicker>>) => (
  <ProviderConfigPicker
    {...base}
    provider="claude-code"
    claudeModel=""
    onClaudeModelChange={vi.fn()}
    codexModel=""
    onCodexModelChange={vi.fn()}
    piModel=""
    onPiModelChange={vi.fn()}
    apiProfile=""
    profileListing={daemon.listing}
    {...props}
  />
);

describe("ProviderConfigPicker follows the selected profile", () => {
  it.each(["claude-code", "codex"] as const)(
    "%s: OpenRouter's list on a routed profile, the engine's own on one that isn't, whatever is active",
    async (provider) => {
      const native = provider === "codex" ? "codex-native" : "claude-native";
      // The active profile is said to be routed: it must not decide for the selected one.
      const active = { claudeCodeUseOpenRouter: true, codexUseOpenRouter: true };
      const view = render(configPicker({ provider, apiProfile: "prof_a", ...active }));
      fireEvent.focus(screen.getByLabelText("Model"));
      await waitFor(() => expect(shown()).toEqual([scopedModel(provider, "prof_a")]));
      view.rerender(configPicker({ provider, apiProfile: "default", ...active }));
      fireEvent.focus(screen.getByLabelText("Model"));
      await waitFor(() => expect(options().some((o) => o.includes(native))).toBe(true));
      expect(shown()).toEqual([]);
    },
  );

  it("no profile pinned: the active one's route, and the active one's list", async () => {
    daemon.listing!.active["claude-code"] = "prof_b";
    render(configPicker({ apiProfile: "" }));
    fireEvent.focus(screen.getByLabelText("Model"));
    await waitFor(() => expect(shown()).toEqual([scopedModel("claude-code", "")]));
  });

  it("a daemon whose listing doesn't say falls back to /system-info", async () => {
    for (const rows of Object.values(daemon.listing!.profiles)) for (const row of rows) delete row.usesOpenRouter;
    render(configPicker({ apiProfile: "default", claudeCodeUseOpenRouter: true }));
    fireEvent.focus(screen.getByLabelText("Model"));
    await waitFor(() => expect(shown()).toEqual([scopedModel("claude-code", "default")]));
  });

  it("Codex sent to OpenRouter by the user's own config.toml still gets OpenRouter's list, and typing doesn't swap the field", async () => {
    daemon.answers.set("/api/codex/reasoning", { body: { provider: "codex", route: "openrouter", status: "known", efforts: [] } });
    const view = render(configPicker({ provider: "codex", apiProfile: "default" }));
    fireEvent.focus(screen.getByLabelText("Model"));
    await waitFor(() => expect(gets("/api/openrouter/models")).toEqual(["/api/openrouter/models?provider=codex&apiProfile=default"]));
    const input = screen.getByLabelText("Model");
    daemon.answers.set("/api/codex/reasoning", { wait: new Promise(() => {}) });
    view.rerender(configPicker({ provider: "codex", apiProfile: "default", codexModel: "o" }));
    expect(screen.getByLabelText("Model")).toBe(input);
  });

  it("reasoning efforts are the selected profile's, and another's never show meanwhile", async () => {
    const view = render(configPicker({ provider: "codex", apiProfile: "prof_a" }));
    expect(await screen.findByRole("option", { name: "on-prof_a" })).toBeTruthy();
    view.rerender(configPicker({ provider: "codex", apiProfile: "prof_b" }));
    expect(screen.queryByRole("option", { name: "on-prof_a" })).toBeNull();
    expect(await screen.findByRole("option", { name: "on-prof_b" })).toBeTruthy();
  });

  it("while the profile isn't known: no reasoning request, and no list, not even the engine's own", async () => {
    render(configPicker({ provider: "codex", apiProfile: null }));
    fireEvent.focus(screen.getByLabelText("Model"));
    await act(async () => {});
    expect(options()).toEqual(["(default)"]); // the effort select's
    expect(daemon.requests).toEqual([]);
  });

  it.each(["claude-code", "codex", "pi"] as const)("%s: a profile missing from the listing says it's gone, not the active one's list", async (provider) => {
    daemon.answers.set("apiProfile=prof_gone", { status: 409, body: { error: "gone" } });
    render(configPicker({ provider, apiProfile: "prof_gone" }));
    fireEvent.focus(screen.getByLabelText("Model"));
    expect((await screen.findByTestId("model-list-label")).textContent).toBe("This API profile no longer exists");
    expect(options().filter((o) => /native|opus/.test(o))).toEqual([]);
  });

  it("pi lists the provider its profile runs on", async () => {
    render(configPicker({ provider: "pi", apiProfile: "prof_ant" }));
    fireEvent.focus(screen.getByLabelText("Model"));
    await screen.findAllByText("anthropic-native");
    expect(gets("/api/pi/models")).toEqual(["/api/pi/models?providerId=anthropic"]);
  });
});

describe("fork hand-off", () => {
  const modal = (props: Partial<ComponentProps<typeof ForkHandoffModal>>) => (
    <ForkHandoffModal target="codex" from="claude-code" profileListing={daemon.listing} onCancel={vi.fn()} onConfirm={vi.fn()} {...props} />
  );
  it("lists the target profile's models and follows the picker", async () => {
    daemon.listing!.active.codex = "prof_a";
    render(modal({}));
    fireEvent.focus(screen.getByRole("combobox", { name: /Model/ }));
    await waitFor(() => expect(shown()).toEqual([scopedModel("codex", "prof_a")]));
    fireEvent.change(screen.getByLabelText("Codex API profile"), { target: { value: "prof_b" } });
    await waitFor(() => expect(shown()).toEqual([scopedModel("codex", "prof_b")]));
  });

  it("out of a named profile, no OpenRouter list until a profile is picked", async () => {
    render(modal({ target: "pi", sourceProfileName: "HIPAA" }));
    const input = screen.getByRole("combobox", { name: /Model/ });
    fireEvent.focus(input);
    await act(async () => {});
    expect(gets("/api/pi/models")).toEqual([]);
    // It isn't loading: it waits for the user.
    expect(screen.getByTestId("model-list-note").textContent).toBe("Choose an API profile to list its models.");
    expect(document.getElementById(input.getAttribute("aria-describedby")!)?.textContent).toBe("Choose an API profile to list its models.");
    expect(screen.queryByTestId("model-list-refresh")).toBeNull();
    fireEvent.change(screen.getByLabelText("pi API profile"), { target: { value: "prof_a" } });
    await waitFor(() => expect(shown()).toEqual([scopedModel("pi", "prof_a")]));
  });
});

describe("before the profile listing has loaded", () => {
  it.each(["claude-code", "codex", "pi"] as const)("hand-off to %s lists nothing, then the remembered profile's models", async (target) => {
    saveDefaultApiProfile(target, "prof_a");
    const props = { target, from: target === "pi" ? ("codex" as const) : ("pi" as const), onCancel: vi.fn(), onConfirm: vi.fn() };
    const view = render(<ForkHandoffModal {...props} profileListing={null} profilesLoading />);
    fireEvent.focus(screen.getByRole("combobox", { name: /Model/ }));
    await act(async () => {});
    expect(daemon.requests).toEqual([]);
    view.rerender(<ForkHandoffModal {...props} profileListing={daemon.listing} />);
    fireEvent.focus(screen.getByRole("combobox", { name: /Model/ }));
    await waitFor(() => expect(shown()).toEqual([scopedModel(target, "prof_a")]));
  });

  it("an aside on another engine lists nothing, then the remembered profile's models", async () => {
    saveDefaultApiProfile("pi", "prof_a");
    const props = { chatProvider: "claude-code" as const, chatApiProfile: null, busy: false, onAsk: vi.fn() };
    const view = render(<AskAsideControls {...props} profileListing={null} profilesLoading />);
    fireEvent.change(screen.getByLabelText("Aside harness"), { target: { value: "pi" } });
    fireEvent.focus(screen.getByLabelText("Aside model"));
    await act(async () => {});
    expect(daemon.requests).toEqual([]);
    view.rerender(<AskAsideControls {...props} profileListing={daemon.listing} />);
    fireEvent.focus(screen.getByLabelText("Aside model"));
    await waitFor(() => expect(shown()).toEqual([scopedModel("pi", "prof_a")]));
  });
});

describe("ask aside", () => {
  it("out of a named profile, another engine lists nothing until its profile is picked", async () => {
    daemon.listing!.active.codex = "prof_b";
    render(
      <AskAsideControls
        chatProvider="claude-code"
        chatApiProfile="prof_a"
        sourceProfileName="HIPAA"
        busy={false}
        profileListing={daemon.listing}
        onAsk={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText("Aside harness"), { target: { value: "codex" } });
    fireEvent.focus(screen.getByLabelText("Aside model"));
    await act(async () => {});
    expect(daemon.requests).toEqual([]);
    expect(screen.getByTestId("model-list-note").textContent).toMatch(/Choose an API profile/);
    fireEvent.change(screen.getByLabelText("Aside API profile"), { target: { value: "prof_a" } });
    await waitFor(() => expect(shown()).toEqual([scopedModel("codex", "prof_a")]));
  });

  it("on the chat's own engine lists the chat's profile's models; on another, the picked one's", async () => {
    render(<AskAsideControls chatProvider="claude-code" chatApiProfile="prof_b" busy={false} profileListing={daemon.listing} onAsk={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Aside harness"), { target: { value: "claude-code" } });
    fireEvent.focus(screen.getByLabelText("Aside model"));
    await waitFor(() => expect(shown()).toEqual([scopedModel("claude-code", "prof_b")]));
    fireEvent.change(screen.getByLabelText("Aside harness"), { target: { value: "codex" } });
    fireEvent.change(screen.getByLabelText("Aside API profile"), { target: { value: "prof_a" } });
    fireEvent.focus(screen.getByLabelText("Aside model"));
    await waitFor(() => expect(shown()).toEqual([scopedModel("codex", "prof_a")]));
  });
});

describe("Settings → Model aliases", () => {
  const PLACEHOLDER = { "claude-code": "opus / claude-sonnet-4-6", codex: "gpt-6.2-sol", pi: "google/gemini-3.6-flash" };
  async function column(provider: keyof typeof PLACEHOLDER) {
    daemon.answers.set("/api/agent-settings/profiles", { body: daemon.listing });
    daemon.answers.set("/api/agent-settings", {
      body: { modelAliases: [{ name: "planner", targets: { "claude-code": "opus-saved", codex: "codex-saved", pi: "pi-saved" } }] },
    });
    render(<ModelAliasesSettings />);
    fireEvent.click(await screen.findByRole("button", { name: /Add alias/ }));
    await waitFor(() => expect(daemon.requests.some((r) => r.url === "/api/agent-settings/profiles")).toBe(true));
    await act(async () => {});
    const fields = screen.getAllByPlaceholderText(PLACEHOLDER[provider]) as HTMLInputElement[];
    fireEvent.focus(fields[fields.length - 1]);
    return fields;
  }

  it.each(["claude-code", "codex"] as const)("the %s column lists the active profile's OpenRouter models when it runs on them", async (provider) => {
    daemon.listing!.active[provider] = "prof_a";
    const fields = await column(provider);
    await waitFor(() => expect(options()).toEqual([expect.stringContaining(scopedModel(provider, ""))]));
    expect(screen.getByTestId("model-list-label").textContent).toBe("Models this key can use");
    expect(fields).toHaveLength(2);
    expect(fields[0].value).toBe(provider === "codex" ? "codex-saved" : "opus-saved");
  });

  it.each(["claude-code", "codex"] as const)("the %s column keeps the engine's own list on a native profile", async (provider) => {
    const fields = await column(provider);
    await waitFor(() => expect(options().some((o) => o.includes(provider === "codex" ? "codex-native" : "claude-native"))).toBe(true));
    expect(gets("/api/openrouter/models")).toEqual([]);
    expect(screen.queryByTestId("model-list-label")).toBeNull();
    expect(fields[0].value).toBe(provider === "codex" ? "codex-saved" : "opus-saved");
  });

  it("an older daemon's routing comes from /system-info", async () => {
    for (const rows of Object.values(daemon.listing!.profiles)) for (const row of rows) delete row.usesOpenRouter;
    daemon.systemInfo = { claudeCodeUseOpenRouter: true };
    await column("claude-code");
    await waitFor(() => expect(shown()).toEqual([scopedModel("claude-code", "")]));
  });

  it("an older daemon's Codex routing too", async () => {
    for (const rows of Object.values(daemon.listing!.profiles)) for (const row of rows) delete row.usesOpenRouter;
    daemon.systemInfo = { codexUseOpenRouter: true };
    await column("codex");
    await waitFor(() => expect(shown()).toEqual([scopedModel("codex", "")]));
  });

  it("the pi column lists the provider the active pi profile runs on", async () => {
    daemon.listing!.active.pi = "prof_ant";
    await column("pi");
    await screen.findAllByText("anthropic-native");
    expect(gets("/api/pi/models")).toEqual(["/api/pi/models?providerId=anthropic"]);
  });

  it("the pi column lists the active pi profile's models", async () => {
    daemon.answers.set("/api/agent-settings/profiles", { body: daemon.listing });
    daemon.answers.set("/api/agent-settings", { body: { modelAliases: [{ name: "planner", targets: { pi: "x/y" } }] } });
    render(<ModelAliasesSettings />);
    fireEvent.click(await screen.findByRole("button", { name: /Add alias/ }));
    const piFields = await waitFor(() => {
      const fields = screen.getAllByPlaceholderText("google/gemini-3.6-flash");
      expect(fields.length).toBeGreaterThan(0);
      return fields;
    });
    fireEvent.focus(piFields[piFields.length - 1]);
    await waitFor(() => expect(shown()).toEqual([scopedModel("pi", "")]));
    expect(within(document.body).getByTestId("model-list-label").textContent).toBe("Models this key can use");
  });
});
