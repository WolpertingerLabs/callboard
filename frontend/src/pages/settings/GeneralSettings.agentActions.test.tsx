// @vitest-environment jsdom
/**
 * The "Agent actions" control in Settings → General: Collapsed by default,
 * saved per browser, and announced so a mounted chat re-flows its groups.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { MemoryRouter } from "../../testing/router";
import GeneralSettings from "./GeneralSettings";
import { AGENT_ACTIONS_DISPLAY_CHANGE_EVENT, getAgentActionsDisplay } from "../../utils/localStorage";

vi.mock("../../api", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const { emptyContact } = await import("./contactFields");
  return {
    ...actual,
    getAgentSettings: async () => ({}),
    updateAgentSettings: async () => ({}),
    fetchInstanceName: async () => "callboard",
    updateInstanceName: async (n: string) => n,
    randomizeInstanceName: async () => "callboard",
    listThemes: async () => [],
    fetchIgnoredProjectDirs: async () => ({ prefixes: [], defaults: [] }),
    fetchUserContact: async () => emptyContact,
    fetchUserContactAvailability: async () => null,
    getDaemonStatus: async () => ({ dashboardUrl: null }),
  };
});

vi.mock("../../App", () => ({ reloadCustomTheme: () => {} }));

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const renderPage = () =>
  render(
    <MemoryRouter>
      <GeneralSettings />
    </MemoryRouter>,
  );
const option = (name: string) => screen.getByRole<HTMLInputElement>("radio", { name });

describe("Settings → General — agent actions", () => {
  it("shows Collapsed when nothing has been chosen", () => {
    renderPage();
    expect(screen.getByRole("radiogroup", { name: "Agent actions" })).toBeTruthy();
    expect(option("Collapsed into a summary").checked).toBe(true);
    expect(option("Expanded").checked).toBe(false);
  });

  it("saves a choice and tells mounted chats", () => {
    const listener = vi.fn();
    window.addEventListener(AGENT_ACTIONS_DISPLAY_CHANGE_EVENT, listener);
    renderPage();
    fireEvent.click(option("Expanded"));
    window.removeEventListener(AGENT_ACTIONS_DISPLAY_CHANGE_EVENT, listener);
    expect(option("Expanded").checked).toBe(true);
    expect(getAgentActionsDisplay()).toBe("expanded");
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("is a native radio group (one name), so arrow keys move the choice", () => {
    renderPage();
    const radios = [option("Collapsed into a summary"), option("Expanded")];
    expect(radios.every((r) => r.type === "radio" && r.name === "agentActionsDisplay")).toBe(true);
  });
});
