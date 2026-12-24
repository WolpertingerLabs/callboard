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
