// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, fireEvent, cleanup, within } from "@testing-library/react";
import ApiSettings from "./ApiSettings";
import { resetModelCatalogsForTesting } from "../../hooks/useModelCatalog";

/**
 * The Credentials control, at the level `credentialMode.test.ts` cannot reach.
 *
 * That file owns the mapping; what is only decidable here is the wiring around
 * it — that a click PUTs the routing fields *and nothing else*, that the
 * OpenRouter segment is gated on a key the daemon actually holds rather than one
 * typed into the box beside it, and that the setup which is not selected stays
 * on the page instead of unmounting. The last one is the whole point of the
 * feature and is invisible to a unit test of the mapping.
 */

const h = vi.hoisted(() => ({
  updateAgentSettings: vi.fn(),
  getSystemInfo: vi.fn(),
  settings: {} as Record<string, unknown>,
  systemInfo: {} as Record<string, unknown>,
}));

vi.mock("../../api", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    getAgentSettings: async () => h.settings,
    updateAgentSettings: h.updateAgentSettings,
    getSystemInfo: h.getSystemInfo,
    // `aliases` matters: OpenRouterModelSelector destructures both keys and maps
    // over them, so a catalog stub missing one crashes the routed model pickers.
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

/**
 * The section box a header belongs to.
 *
 * Segments are looked up inside one rather than by name alone: the Codex tab
 * deliberately renders two rows of them — Credentials, and the parked-login
 * picker inside OpenAI Codex — and they name the same two credentials, because
 * one credential should have one name wherever it appears.
 */
function section(header: string): HTMLElement {
  const hits = screen.getAllByText(header).filter((n) => n.tagName === "SPAN");
  expect(hits.length).toBe(1);
  return hits[0].parentElement!.parentElement!;
}

function segment(sectionHeader: string, name: string): HTMLElement {
  return within(section(sectionHeader)).getByRole("button", { name });
}

/**
 * The page's top tab strip. Its buttons carry an icon; segments do not — and an
 * engine's status dot carries an aria-label, so a tab's accessible name is its
 * label followed by whatever the dot says.
 */
function tab(name: string): HTMLElement {
  const hits = screen.getAllByRole("button", { name: new RegExp(`^${name}( |$)`) }).filter((b) => b.querySelector("svg"));
  expect(hits.length).toBe(1);
  return hits[0];
}

async function renderSettings(settings: Record<string, unknown>, systemInfo: Record<string, unknown> = {}) {
  h.settings = settings;
  h.systemInfo = { models: [], ...systemInfo };
  // Read through `h` on every call rather than closed over, so a case that moves
  // the payload mid-test sees the new one on the next fetch.
  h.getSystemInfo.mockImplementation(async () => h.systemInfo);
  render(<ApiSettings />);
  await waitFor(() => expect(screen.getByText(/Which credential .* chats run on/)).toBeTruthy());
}

describe("Settings → API credentials control", () => {
  afterEach(() => {
    cleanup();
    resetModelCatalogsForTesting();
  });
  beforeEach(() => {
    h.getSystemInfo.mockReset();
    h.updateAgentSettings.mockReset();
    h.updateAgentSettings.mockImplementation(async (patch: Record<string, unknown>) => ({ ...h.settings, ...patch }));
  });

  it("disables the OpenRouter segment until a key is stored, and says what to do", async () => {
    await renderSettings({});
    expect(segment("Credentials", "OpenRouter")).toHaveProperty("disabled", true);
    expect(screen.getByText("Add an OpenRouter key below and Save first.")).toBeTruthy();
    // The field that hint points at has to be reachable from here, which is why
    // the routing section no longer hides its inputs behind its own toggle.
    expect(screen.getByLabelText(/OpenRouter API Key/)).toBeTruthy();
  });

  it("ignores a typed-but-unsaved key, because the daemon does not have it", async () => {
    await renderSettings({});
    fireEvent.change(screen.getByLabelText(/OpenRouter API Key/), { target: { value: "sk-or-typed" } });
    expect(segment("Credentials", "OpenRouter")).toHaveProperty("disabled", true);
  });

  it("writes only the Claude Code routing flag, and leaves the Anthropic setup on the page", async () => {
    await renderSettings({ claudeCodeOpenRouterApiKey: "sk-or-x", claudeCodeUseOpenRouter: false });
    expect(screen.getByText(/Inactive — Claude Code is on your Anthropic credentials/)).toBeTruthy();

    fireEvent.click(segment("Credentials", "OpenRouter"));

    await waitFor(() => expect(h.updateAgentSettings).toHaveBeenCalledWith({ claudeCodeUseOpenRouter: true }));
    // Two sections go inactive, not one: API Endpoint is part of the native
    // setup for the same reason Authentication is.
    await waitFor(() => expect(screen.getAllByText(/Inactive — OpenRouter is handling this/).length).toBe(2));
    // Still mounted, still editable — "both are configured" is now something the
    // page states rather than something a user flips a switch to find out.
    expect(screen.getByLabelText(/^API Key/)).toBeTruthy();
    expect(screen.getByLabelText(/Auth Token/)).toBeTruthy();
    expect(screen.getByLabelText(/^Base URL/)).toBeTruthy();
  });

  it("parks the Codex auth mode instead of overwriting it", async () => {
    await renderSettings({ codexOpenRouterApiKey: "sk-or-x", codexAuthMode: "api-key" });
    fireEvent.click(tab("Codex"));
    await waitFor(() => expect(segment("Credentials", "ChatGPT subscription")).toBeTruthy());
    // One live control for one decision: the parked picker is not on the page
    // until there is something parked.
    expect(within(section("OpenAI Codex")).queryByRole("button", { name: "ChatGPT subscription" })).toBeNull();

    fireEvent.click(segment("Credentials", "OpenRouter"));

    await waitFor(() => expect(h.updateAgentSettings).toHaveBeenCalledWith({ codexUseOpenRouter: true }));
    await waitFor(() => expect(screen.getByText(/Inactive — OpenRouter is handling this/)).toBeTruthy());
    // The parked choice is the one that was there, and changing it from here
    // moves only that field.
    fireEvent.click(segment("OpenAI Codex", "ChatGPT subscription"));
    await waitFor(() => expect(h.updateAgentSettings).toHaveBeenCalledWith({ codexAuthMode: "subscription" }));
  });

  /** Settings as the daemon reports them for a Codex harness routed through OpenRouter with no native login at all. */
  const ROUTED_CODEX_SYSTEM_INFO = {
    codexUseOpenRouter: true,
    codexConfigured: true,
    codexAuthSource: null,
    codexAuthNote:
      "Routed through OpenRouter — authenticated with the OpenRouter key on this tab, or with the OpenRouter credentials already in your environment when none is stored here.",
  };

  it("does not claim a native Codex login while OpenRouter is doing the authenticating", async () => {
    // `codexConfigured` is forced true so the New Chat gate lets Codex through
    // on an OpenRouter key alone. This section is answering the other question —
    // what "When you switch back → ChatGPT subscription", four lines above,
    // would land on — and reading the forced flag told this user they were
    // logged in and then withheld the one command that would make it true.
    await renderSettings({ codexUseOpenRouter: true, codexOpenRouterApiKey: "sk-or-x", codexAuthMode: "subscription" }, ROUTED_CODEX_SYSTEM_INFO);
    fireEvent.click(tab("Codex"));

    const codex = await waitFor(() => section("OpenAI Codex"));
    expect(within(codex).queryByText(/Configured via config.toml/)).toBeNull();
    expect(within(codex).queryByText(/Logged in \(auth.json found\)/)).toBeNull();
    expect(within(codex).getByText("Not configured")).toBeTruthy();
    // The instruction the forced flag used to suppress, and the qualification
    // that keeps "Not configured" from reading as "Codex is broken".
    expect(within(codex).getByText(/once in a terminal to authenticate/)).toBeTruthy();
    expect(within(codex).getByText(/Routed through OpenRouter/)).toBeTruthy();
  });

  it("refetches system-info after a credential write, so the forced values move with the flag", async () => {
    // The click deliberately does not adopt the settings PUT response — that
    // would discard unsaved edits elsewhere on the page. `systemInfo` is the opposite case: no effect
    // derives editable state from it, and one of its fields is computed *from*
    // the flag just written, so without this the Codex tab kept reporting
    // credentials that the flag behind them no longer implied.
    await renderSettings({ codexUseOpenRouter: true, codexOpenRouterApiKey: "sk-or-x", codexAuthMode: "subscription" }, ROUTED_CODEX_SYSTEM_INFO);
    fireEvent.click(tab("Codex"));
    await waitFor(() => expect(screen.getByText(/Routed through OpenRouter/)).toBeTruthy());

    // What the daemon answers once the flag is off: nothing forces the
    // configured state any more.
    h.systemInfo = { ...h.systemInfo, codexUseOpenRouter: false, codexConfigured: false, codexAuthNote: undefined };

    fireEvent.click(segment("Credentials", "ChatGPT subscription"));

    await waitFor(() => expect(h.updateAgentSettings).toHaveBeenCalledWith({ codexUseOpenRouter: false, codexAuthMode: "subscription" }));
    await waitFor(() => expect(screen.queryByText(/Routed through OpenRouter/)).toBeNull());
    expect(h.getSystemInfo).toHaveBeenCalledTimes(2);
  });

  it("keeps the Codex OpenRouter segment disabled when only the environment routes it", async () => {
    // The Codex predicate is narrower than the Claude Code one on its env half:
    // with no stored key and no endpoint override, callboard injects nothing and
    // the user's own config.toml wiring stands. Copying the Claude Code gate here
    // gave this user an enabled segment, an "Inactive" badge over the section
    // actually in effect, and every chat still on the ChatGPT login.
    await renderSettings({}, { codexOpenRouterDetected: true });
    fireEvent.click(tab("Codex"));
    await waitFor(() => expect(segment("Credentials", "OpenRouter")).toHaveProperty("disabled", true));
    expect(within(section("Credentials")).getByText(/Callboard leaves that wiring alone/)).toBeTruthy();
  });

  it("enables it once there is an endpoint override to honour", async () => {
    await renderSettings({ codexOpenRouterBaseUrl: "https://eu.openrouter.ai/api/v1" }, { codexOpenRouterDetected: true });
    fireEvent.click(tab("Codex"));
    await waitFor(() => expect(segment("Credentials", "OpenRouter")).toHaveProperty("disabled", false));
  });

  it("shows Anthropic, not OpenRouter, when the environment routes but nothing is stored", async () => {
    // Both backend predicates open with `if (!flag) return false`, and an
    // unsaved flag is undefined — so seeding the control from a detected env
    // made it claim a routing the daemon was not doing. Anthropic is the
    // truthful rendering; the banner is where the environment gets mentioned.
    await renderSettings({}, { claudeCodeOpenRouterDetected: true });
    expect(segment("Credentials", "Anthropic")).toHaveProperty("disabled", false);
    expect(screen.queryByText(/Inactive — OpenRouter is handling this/)).toBeNull();
    expect(screen.getByText(/Detected OpenRouter in your environment/)).toBeTruthy();
  });

  it("does not tell the BYO-gateway user their chats are on Anthropic", async () => {
    // The env this user exports is exactly what `detectClaudeCodeOpenRouterEnv`
    // matches, and `getApiEnvOverrides`'s native branch sets ANTHROPIC_BASE_URL
    // from `apiBaseUrl` — it never *unsets* an inherited one. So their chats
    // really do run through OpenRouter with the flag off, and "Claude Code is on
    // your Anthropic credentials" was the page stating the opposite. Taking the
    // native branch says callboard added nothing; it does not say the ambient
    // env was undone, which is all this badge may now claim.
    await renderSettings({}, { claudeCodeOpenRouterDetected: true });

    expect(screen.queryByText(/on your Anthropic credentials/)).toBeNull();
    expect(screen.getByText(/Inactive — Callboard is not routing this; your environment's own ANTHROPIC_BASE_URL already does/)).toBeTruthy();
  });

  it("does not credit the environment for an endpoint the API Endpoint field overrides", async () => {
    // The mirror image of the case above, and the one callboard can actually
    // check: the native branch never *unsets* an inherited ANTHROPIC_BASE_URL,
    // but `if (s.apiBaseUrl) env.ANTHROPIC_BASE_URL = s.apiBaseUrl` does
    // overwrite it. So for a user with both, the environment's own URL is the
    // one thing that is *not* in effect — which is what the detected sentence
    // was telling them it was.
    await renderSettings({ apiBaseUrl: "https://gateway.internal/v1" }, { claudeCodeOpenRouterDetected: true });

    expect(screen.queryByText(/your environment's own ANTHROPIC_BASE_URL already does/)).toBeNull();
    expect(screen.getByText(/Inactive — Callboard is not routing this; the API Endpoint below overrides your environment's ANTHROPIC_BASE_URL/)).toBeTruthy();
  });

  it("keeps the Codex badge from contradicting the banner four lines under it", async () => {
    // "Inactive — Codex is on your ChatGPT login" sat directly above "Callboard
    // leaves that wiring alone rather than replacing it with its own". Codex's
    // detect is a loose `openrouter.ai` grep of config.toml, so callboard cannot
    // assert either credential here — only that it is not the one routing.
    await renderSettings({}, { codexOpenRouterDetected: true });
    fireEvent.click(tab("Codex"));

    await waitFor(() => expect(screen.getByText(/Inactive — Callboard is not routing this/)).toBeTruthy());
    expect(screen.queryByText(/on your ChatGPT login/)).toBeNull();
    expect(within(section("Route through OpenRouter")).getByText(/Callboard leaves that wiring alone/)).toBeTruthy();
  });

  it("still names the parked native credential when no gateway is detected", async () => {
    // The plain case has to keep reading as a sentence — the qualification above
    // is for the detected env, not a blanket retreat into vagueness.
    await renderSettings({ codexAuthMode: "api-key" });
    fireEvent.click(tab("Codex"));

    await waitFor(() => expect(screen.getByText(/Inactive — Codex is on your OpenAI API key/)).toBeTruthy());
  });

  it("says so when the stored selection is not what the daemon is doing", async () => {
    // Reachable: the flag was saved on, then the key was cleared and saved. The
    // segment stays selected because that is what is stored, but every badge on
    // the page reports effective routing — so the disagreement is stated rather
    // than left for a badge to get backwards.
    await renderSettings({ claudeCodeUseOpenRouter: true });
    expect(screen.getByText(/Selected, but not in effect/)).toBeTruthy();
    expect(screen.queryByText(/Inactive — OpenRouter is handling this/)).toBeNull();
    expect(screen.getByText(/Inactive — Claude Code is on your Anthropic credentials/)).toBeTruthy();
  });

  it("does not re-PUT the credential that is already selected", async () => {
    // Safe only because the control is seeded from the stored flag alone: what
    // is displayed is what the daemon holds, so re-picking it would set
    // `apiFieldsTouched` and drop the SDK info cache for a value that did not
    // move.
    await renderSettings({ claudeCodeOpenRouterApiKey: "sk-or-x" });
    fireEvent.click(segment("Credentials", "Anthropic"));
    expect(h.updateAgentSettings).not.toHaveBeenCalled();
  });

  it("puts the control back when the write fails", async () => {
    await renderSettings({ claudeCodeOpenRouterApiKey: "sk-or-x" });
    h.updateAgentSettings.mockRejectedValueOnce(new Error("daemon unreachable"));

    fireEvent.click(segment("Credentials", "OpenRouter"));

    await waitFor(() => expect(screen.getByText("daemon unreachable")).toBeTruthy());
    expect(screen.getByText(/Inactive — Claude Code is on your Anthropic credentials/)).toBeTruthy();
  });

  it("keeps one control's failure off another control's heading", async () => {
    await renderSettings({ claudeCodeOpenRouterApiKey: "sk-or-x", codexOpenRouterApiKey: "sk-or-y" });
    h.updateAgentSettings.mockRejectedValueOnce(new Error("daemon unreachable"));

    fireEvent.click(segment("Credentials", "OpenRouter"));
    await waitFor(() => expect(screen.getByText("daemon unreachable")).toBeTruthy());

    fireEvent.click(tab("Codex"));
    await waitFor(() => expect(segment("Credentials", "ChatGPT subscription")).toBeTruthy());
    expect(screen.queryByText("daemon unreachable")).toBeNull();
  });

  /**
   * The guarantee, rather than the mapping: a round trip through OpenRouter and
   * back writes the routing field twice and touches nothing else on the page.
   *
   * The two surviving edits pin that the instant-save writes only the routing
   * field and leaves unsaved form state alone. (The second edit used to live on
   * the retired ACP harness's tab, whose Default Model re-seeded from
   * `settings`; the pi tab now stands in for "another tab's unsaved edit".)
   */
  it("survives a round trip with unsaved edits on two tabs intact", async () => {
    await renderSettings({ claudeCodeOpenRouterApiKey: "sk-or-x" });

    fireEvent.click(tab("pi"));
    await waitFor(() => expect(document.getElementById("piBaseUrl")).toBeTruthy());
    fireEvent.change(document.getElementById("piBaseUrl")!, { target: { value: "https://pi.unsaved" } });

    fireEvent.click(tab("Claude"));
    fireEvent.change(await screen.findByLabelText(/^API Key/), { target: { value: "sk-ant-unsaved" } });

    fireEvent.click(segment("Credentials", "OpenRouter"));
    await waitFor(() => expect(h.updateAgentSettings).toHaveBeenCalledWith({ claudeCodeUseOpenRouter: true }));
    fireEvent.click(segment("Credentials", "Anthropic"));
    await waitFor(() => expect(h.updateAgentSettings).toHaveBeenCalledWith({ claudeCodeUseOpenRouter: false }));

    expect(h.updateAgentSettings).toHaveBeenCalledTimes(2);
    expect(h.updateAgentSettings.mock.calls.map((call) => Object.keys(call[0] as Record<string, unknown>))).toEqual([
      ["claudeCodeUseOpenRouter"],
      ["claudeCodeUseOpenRouter"],
    ]);

    expect(screen.getByLabelText(/^API Key/)).toHaveProperty("value", "sk-ant-unsaved");
    fireEvent.click(tab("pi"));
    await waitFor(() => expect(document.getElementById("piBaseUrl")).toHaveProperty("value", "https://pi.unsaved"));
  });
});

describe("Settings → API route subscription through OpenRouter", () => {
  afterEach(cleanup);
  beforeEach(() => {
    h.getSystemInfo.mockReset();
    h.updateAgentSettings.mockReset();
    h.updateAgentSettings.mockImplementation(async (patch: Record<string, unknown>) => ({ ...h.settings, ...patch }));
  });

  const checkbox = () => screen.queryByLabelText("Route subscription through OpenRouter") as HTMLInputElement | null;

  it("is hidden with no account-wide key, and in the OpenRouter credential mode", async () => {
    await renderSettings({});
    expect(checkbox()).toBeNull();
    cleanup();
    await renderSettings({ openRouterApiKey: "••••abcd", claudeCodeUseOpenRouter: true, claudeCodeOpenRouterApiKey: "k" });
    expect(checkbox()).toBeNull();
  });

  it("shows under the subscription with a saved key, and writes only its flag at once", async () => {
    await renderSettings({ openRouterApiKey: "••••abcd" });
    expect(checkbox()!.checked).toBe(false);
    fireEvent.click(checkbox()!);
    await waitFor(() => expect(h.updateAgentSettings).toHaveBeenCalledWith({ claudeCodeSubscriptionViaOpenRouter: true }));
    // In effect now, so the manual endpoint says it is overridden.
    await waitFor(() => expect(screen.getByText(/Inactive — routed through OpenRouter/)).toBeTruthy());
  });

  it("reverts the box when the write fails", async () => {
    h.updateAgentSettings.mockRejectedValueOnce(new Error("nope"));
    await renderSettings({ openRouterApiKey: "••••abcd" });
    fireEvent.click(checkbox()!);
    await waitFor(() => expect(screen.getByText("nope")).toBeTruthy());
    expect(checkbox()!.checked).toBe(false);
  });

  it("stays visible to untick when ticked and the key is gone, and says why it does nothing", async () => {
    await renderSettings({ claudeCodeSubscriptionViaOpenRouter: true });
    expect(checkbox()!.checked).toBe(true);
    expect(screen.getByText(/add an OpenRouter key on the OpenRouter tab/)).toBeTruthy();
    expect(screen.queryByText(/Inactive — routed through OpenRouter/)).toBeNull();
  });

  it("says a manual API key makes it inert", async () => {
    await renderSettings({ claudeCodeSubscriptionViaOpenRouter: true, openRouterApiKey: "••••abcd", apiKey: "••••wxyz" });
    expect(screen.getByText(/an API key or auth token is set under Authentication/)).toBeTruthy();
    expect(screen.queryByText(/Inactive — routed through OpenRouter/)).toBeNull();
  });

  it("offers Codex the same box under the ChatGPT subscription, with the experimental note", async () => {
    await renderSettings({ openRouterApiKey: "••••abcd" });
    fireEvent.click(tab("Codex"));
    await waitFor(() => expect(checkbox()).toBeTruthy());
    expect(screen.getByText(/Experimental: OpenRouter currently rejects Codex requests/)).toBeTruthy();
    fireEvent.click(checkbox()!);
    await waitFor(() => expect(h.updateAgentSettings).toHaveBeenCalledWith({ codexSubscriptionViaOpenRouter: true }));
  });

  it("hides the Codex box in api-key mode", async () => {
    await renderSettings({ openRouterApiKey: "••••abcd", codexAuthMode: "api-key" });
    fireEvent.click(tab("Codex"));
    await waitFor(() => expect(segment("Credentials", "OpenAI API key")).toBeTruthy());
    expect(checkbox()).toBeNull();
  });

  it("keeps a ticked box through the page's Save", async () => {
    await renderSettings({ openRouterApiKey: "••••abcd" });
    fireEvent.click(checkbox()!);
    await waitFor(() => expect(h.updateAgentSettings).toHaveBeenCalledWith({ claudeCodeSubscriptionViaOpenRouter: true }));
    await waitFor(() => expect(checkbox()!.disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(h.updateAgentSettings).toHaveBeenCalledTimes(2));
    expect(h.updateAgentSettings.mock.calls[1][0]).toMatchObject({ claudeCodeSubscriptionViaOpenRouter: true });
  });

  it("unticks a stale box whose key is gone, writing false", async () => {
    await renderSettings({ claudeCodeSubscriptionViaOpenRouter: true });
    fireEvent.click(checkbox()!);
    await waitFor(() => expect(h.updateAgentSettings).toHaveBeenCalledWith({ claudeCodeSubscriptionViaOpenRouter: false }));
    expect(checkbox()?.checked ?? false).toBe(false);
  });

  it("is still ticked after switching Credentials to OpenRouter and back", async () => {
    await renderSettings({ openRouterApiKey: "••••abcd", claudeCodeOpenRouterApiKey: "sk-or-x", claudeCodeSubscriptionViaOpenRouter: true });
    expect(checkbox()!.checked).toBe(true);
    fireEvent.click(segment("Credentials", "OpenRouter"));
    await waitFor(() => expect(h.updateAgentSettings).toHaveBeenCalledWith({ claudeCodeUseOpenRouter: true }));
    await waitFor(() => expect(checkbox()).toBeNull());
    await waitFor(() => expect(segment("Credentials", "Anthropic")).toHaveProperty("disabled", false));
    fireEvent.click(segment("Credentials", "Anthropic"));
    await waitFor(() => expect(h.updateAgentSettings).toHaveBeenCalledWith({ claudeCodeUseOpenRouter: false }));
    await waitFor(() => expect(checkbox()!.checked).toBe(true));
    // Neither switch wrote the box's own flag.
    expect(h.updateAgentSettings.mock.calls.every(([patch]) => !("claudeCodeSubscriptionViaOpenRouter" in patch))).toBe(true);
  });

  it("warns on Codex when the box is ticked and the key is gone", async () => {
    await renderSettings({ codexSubscriptionViaOpenRouter: true });
    fireEvent.click(tab("Codex"));
    await waitFor(() => expect(checkbox()!.checked).toBe(true));
    expect(screen.getByText(/add an OpenRouter key on the OpenRouter tab/)).toBeTruthy();
  });

  it("explains a box hidden by a manual API key instead of dropping it silently", async () => {
    await renderSettings({ openRouterApiKey: "••••abcd", authToken: "••••wxyz" });
    expect(checkbox()).toBeNull();
    expect(screen.getByText(/unavailable while an API key or auth token is set/)).toBeTruthy();
    cleanup();
    // No hint when the key is what is missing, or once the box is showing.
    await renderSettings({ authToken: "••••wxyz" });
    expect(screen.queryByText(/unavailable while an API key or auth token is set/)).toBeNull();
  });
});

describe("Settings → API → Claude: Disable prompt caching", () => {
  afterEach(cleanup);
  const box = () => screen.getByLabelText("Disable prompt caching") as HTMLInputElement;
  const envNote = () => screen.queryByText(/Claude Code runs without caching even with this off/);

  it.each([
    ["Anthropic", {}],
    ["OpenRouter", { claudeCodeUseOpenRouter: true, claudeCodeOpenRouterApiKey: "sk-or" }],
    ["subscription via OpenRouter", { claudeCodeSubscriptionViaOpenRouter: true, openRouterApiKey: "sk-or" }],
  ])("is offered with the %s credential, and sent by Save", async (_mode, settings) => {
    h.updateAgentSettings.mockReset();
    h.updateAgentSettings.mockImplementation(async (patch: Record<string, unknown>) => ({ ...h.settings, ...patch }));
    await renderSettings(settings);
    expect(box().checked).toBe(false);
    expect(envNote()).toBeNull();
    fireEvent.click(box());
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(h.updateAgentSettings).toHaveBeenCalledTimes(1));
    expect(h.updateAgentSettings.mock.calls[0][0]).toMatchObject({ disablePromptCaching: true });
  });

  it("says so when the environment already turns caching off and the box is unticked", async () => {
    await renderSettings({}, { promptCachingDisabledByEnv: true });
    expect(envNote()).toBeTruthy();
    fireEvent.click(box());
    expect(envNote()).toBeNull();
  });
});
