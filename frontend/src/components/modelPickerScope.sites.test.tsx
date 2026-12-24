/**
 * The pages that hold a profile picker beside a model picker: the models
 * offered are the picked profile's, from the first frame on.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "../testing/router";
import { fakeModelDaemon, scopedModel } from "../testing/fakeModelDaemon";
import { resetModelCatalogsForTesting } from "../hooks/useModelCatalog";
import { resetSystemInfoCache, type AgentConfig } from "../api";
import { saveDefaultApiProfile, saveDefaultProvider } from "../utils/localStorage";
import NewChatPanel from "./NewChatPanel";
import CronJobs from "../pages/agents/dashboard/CronJobs";
import Triggers from "../pages/agents/dashboard/Triggers";
import ModelAliasesSettings from "../pages/settings/ModelAliasesSettings";
import OpenRouterModelSelector from "./OpenRouterModelSelector";

const agent = { alias: "a", workspacePath: "/project" } as AgentConfig;
let daemon: ReturnType<typeof fakeModelDaemon>;
beforeEach(() => {
  resetModelCatalogsForTesting();
  resetSystemInfoCache();
  localStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
  daemon = fakeModelDaemon();
  daemon.answers.set("/cron-jobs", { body: { jobs: [] } });
  daemon.answers.set("/triggers", { body: { triggers: [] } });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const shown = () => screen.queryAllByRole("option").flatMap((o) => /only\/[a-z_-]+/.exec(o.textContent ?? "") ?? []);
const scopesAsked = () => daemon.requests.filter((r) => r.url.startsWith("/api/openrouter/models")).map((r) => r.url.split("?")[1]);
const pick = (id: string) => fireEvent.change(screen.getByLabelText("API profile"), { target: { value: id } });

it("two engines' lists on same-named profiles are separate", async () => {
  const field = (surface: "claude-code" | "codex") => <OpenRouterModelSelector scope={{ surface, apiProfile: "default" }} value="" onChange={vi.fn()} />;
  const view = render(field("claude-code"));
  fireEvent.focus(screen.getByRole("combobox"));
  await waitFor(() => expect(shown()).toEqual([scopedModel("claude-code", "default")]));
  view.rerender(field("codex"));
  expect(shown()).toEqual([]);
  await waitFor(() => expect(shown()).toEqual([scopedModel("codex", "default")]));
});

describe("New chat", () => {
  it("lists the remembered profile's models, never the active one's while profiles load, and follows the picker", async () => {
    saveDefaultProvider("claude-code");
    saveDefaultApiProfile("claude-code", "prof_a");
    daemon.systemInfo = { claudeCodeUseOpenRouter: true };
    let release!: () => void;
    daemon.answers.set("/agent-settings/profiles", { wait: new Promise<void>((r) => (release = r)), body: daemon.listing });
    render(
      <MemoryRouter>
        <NewChatPanel onClose={() => {}} />
      </MemoryRouter>,
    );
    await waitFor(() => expect(daemon.requests.some((r) => r.url === "/api/system-info")).toBe(true));
    await act(async () => {});
    fireEvent.focus(screen.getByLabelText("Model"));
    expect(scopesAsked()).toEqual([]);
    await act(async () => release());
    await screen.findByLabelText("API profile");
    fireEvent.focus(screen.getByLabelText("Model"));
    await waitFor(() => expect(shown()).toEqual([scopedModel("claude-code", "prof_a")]));
    pick("prof_b");
    await waitFor(() => expect(shown()).toEqual([scopedModel("claude-code", "prof_b")]));
    expect(scopesAsked()).not.toContain("provider=claude-code&apiProfile=default");
  });
});

describe.each([
  ["cron", CronJobs, "New Job"],
  ["trigger", Triggers, "New Trigger"],
] as const)("%s editor", (_name, Page, button) => {
  it("lists nothing while the profiles load, though the active one is routed", async () => {
    daemon.systemInfo = { claudeCodeUseOpenRouter: true };
    daemon.answers.set("/agent-settings/profiles", { wait: new Promise(() => {}) });
    render(<Page agent={agent} />);
    fireEvent.click(await screen.findByRole("button", { name: button }));
    await act(async () => {});
    fireEvent.focus(screen.getByLabelText("Model"));
    await act(async () => {});
    expect(scopesAsked()).toEqual([]);
  });

  it("lists the active profile's models until one is pinned, then that one's", async () => {
    daemon.listing!.active["claude-code"] = "prof_b";
    render(<Page agent={agent} />);
    fireEvent.click(await screen.findByRole("button", { name: button }));
    await screen.findByLabelText("API profile");
    fireEvent.focus(screen.getByLabelText("Model"));
    await waitFor(() => expect(shown()).toEqual([scopedModel("claude-code", "")]));
    pick("prof_a");
    await waitFor(() => expect(shown()).toEqual([scopedModel("claude-code", "prof_a")]));
  });
});

/**
 * While the profiles load, hang, or can't be had. Each page fetches them
 * itself, so each is checked: the hand-off and the aside get their status from
 * the chat page (Chat.apiProfileSwitch.test.tsx).
 */
describe.each([
  ["New chat", (provider: "claude-code" | "codex") => (saveDefaultProvider(provider), openNewChat())],
  ["cron", (provider: "claude-code" | "codex") => openEditor(CronJobs, "New Job", provider)],
  ["trigger", (provider: "claude-code" | "codex") => openEditor(Triggers, "New Trigger", provider)],
  ["aliases", (provider: "claude-code" | "codex") => openAliases(provider)],
] as const)("%s while the profiles are not known", (site, open) => {
  const NATIVE = { "claude-code": "claude-native", codex: "codex-native" };
  const options = () =>
    screen
      .queryAllByRole("option")
      .map((o) => o.textContent ?? "")
      .join();
  const loading = () => screen.queryByTestId("model-list-refresh")?.textContent?.includes("Loading…") ?? false;
  const PROFILES = "/api/agent-settings/profiles";
  const hold = () => {
    let release!: () => void;
    daemon.answers.set(PROFILES, { wait: new Promise<void>((r) => (release = r)) });
    return () => act(async () => release());
  };

  it.each(["claude-code", "codex"] as const)("%s, native: lists its own models at once, and typing goes on through the answer", async (provider) => {
    const release = hold();
    const input = await open(provider);
    act(() => input.focus());
    await waitFor(() => expect(options()).toContain(NATIVE[provider]));
    fireEvent.change(input, { target: { value: "nat" } });
    await release();
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: "native-x" } });
    expect(input.isConnected).toBe(true);
    expect(input.value).toBe("native-x");
    expect(scopesAsked()).toEqual([]);
  });

  it.each(["claude-code", "codex"] as const)("%s, routed: says Loading, then lists the key's models in the same field", async (provider) => {
    daemon.systemInfo = { claudeCodeUseOpenRouter: true, codexUseOpenRouter: true };
    daemon.listing!.active[provider] = "prof_a";
    const release = hold();
    const input = await open(provider);
    act(() => input.focus());
    await waitFor(() => expect(loading()).toBe(true));
    expect(options()).not.toContain("native");
    expect(scopesAsked()).toEqual([]);
    fireEvent.change(input, { target: { value: "only" } });
    await release();
    await waitFor(() => expect(shown()).toEqual([scopedModel(provider, site === "New chat" ? "prof_a" : "")]));
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("only");
  });

  it("says Loading until /system-info has said how the active profile runs", async () => {
    hold();
    daemon.answers.set("/api/system-info", { wait: new Promise(() => {}) });
    const input = await open("codex");
    act(() => input.focus());
    await act(async () => {});
    expect(loading()).toBe(true);
    expect(options()).not.toContain("native");
  });

  it.each(["claude-code", "codex"] as const)("%s: after a failure the engine's own models are listed", async (provider) => {
    daemon.answers.set(PROFILES, { status: 500, body: { error: "no" } });
    const input = await open(provider);
    act(() => input.focus());
    await waitFor(() => expect(options()).toContain(NATIVE[provider]));
  });

  it("after a failure a routed engine lists the active profile's models", async () => {
    daemon.systemInfo = { claudeCodeUseOpenRouter: true };
    daemon.answers.set(PROFILES, { status: 500, body: { error: "no" } });
    const input = await open("claude-code");
    act(() => input.focus());
    await waitFor(() => expect(shown()).toEqual([scopedModel("claude-code", "")]));
  });
});

it("New chat waits for the profiles when this browser last used a named one, though the active one is native", async () => {
  saveDefaultProvider("claude-code");
  saveDefaultApiProfile("claude-code", "prof_a");
  daemon.answers.set("/api/agent-settings/profiles", { wait: new Promise(() => {}) });
  const input = await openNewChat();
  act(() => input.focus());
  await waitFor(() => expect(daemon.requests.some((r) => r.url === "/api/system-info")).toBe(true));
  await act(async () => {});
  expect(screen.getByTestId("model-list-refresh").textContent).toMatch(/Loading…/);
  expect(screen.queryAllByRole("option").filter((o) => /native|opus/.test(o.textContent ?? ""))).toEqual([]);
});

async function openNewChat() {
  render(
    <MemoryRouter>
      <NewChatPanel onClose={() => {}} />
    </MemoryRouter>,
  );
  return (await screen.findByLabelText("Model")) as HTMLInputElement;
}

async function openEditor(Page: typeof CronJobs | typeof Triggers, button: string, provider: "claude-code" | "codex") {
  render(<Page agent={agent} />);
  fireEvent.click(await screen.findByRole("button", { name: button }));
  if (provider === "codex") fireEvent.click(await screen.findByRole("button", { name: /Codex/ }));
  return (await screen.findByLabelText("Model")) as HTMLInputElement;
}

async function openAliases(provider: "claude-code" | "codex") {
  if (!daemon.answers.has("/api/agent-settings/profiles")) daemon.answers.set("/api/agent-settings/profiles", {});
  daemon.answers.set("/api/agent-settings", { body: { modelAliases: [] } });
  render(<ModelAliasesSettings />);
  fireEvent.click(await screen.findByRole("button", { name: /Add alias/ }));
  return screen.getByPlaceholderText(provider === "codex" ? "gpt-6.2-sol" : /^opus/) as HTMLInputElement;
}
