// @vitest-environment jsdom
/**
 * The Interrupted Chats card in Settings → General: the auto-continue switch,
 * which is OFF when absent (unlike unpin-on-archive), and its max-age hours.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, fireEvent, cleanup } from "@testing-library/react";
import { MemoryRouter } from "../../testing/router";
import type { AgentSettings } from "shared/types/index.js";
import GeneralSettings from "./GeneralSettings";

const h = vi.hoisted(() => ({
  updateAgentSettings: vi.fn(),
  settings: {} as AgentSettings,
}));

vi.mock("../../api", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  // The contact block renders a controlled input per channel, so the stub has
  // to be the full shape rather than `{}` — an absent channel crashes the page
  // before anything in this file gets to look at a switch.
  const { emptyContact } = await import("./contactFields");
  return {
    ...actual,
    getAgentSettings: async () => h.settings,
    updateAgentSettings: h.updateAgentSettings,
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

const toggle = () => screen.getByRole("switch", { name: "Resume interrupted chats automatically on startup" });
const saveHours = () => screen.getByRole("button", { name: "Save auto-continue hours" });
const hours = () => screen.getByLabelText("Only if cut off within (hours)") as HTMLInputElement;

beforeEach(() => {
  h.settings = {};
  h.updateAgentSettings.mockReset();
  h.updateAgentSettings.mockImplementation(async (patch: Partial<AgentSettings>) => ({ ...h.settings, ...patch }));
});

afterEach(cleanup);

const renderPage = () =>
  render(
    <MemoryRouter>
      <GeneralSettings />
    </MemoryRouter>,
  );

describe("Settings → General — interrupted chats", () => {
  it("shows OFF, and the default hours, when nothing has been written", async () => {
    renderPage();
    await waitFor(() => expect(h.updateAgentSettings).not.toHaveBeenCalled());
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    expect(hours().value).toBe("6");
  });

  it("shows the stored values", async () => {
    h.settings = { autoContinueInterruptedChats: true, autoContinueInterruptedMaxAgeHours: 2 };
    renderPage();
    await waitFor(() => expect(toggle().getAttribute("aria-checked")).toBe("true"));
    expect(hours().value).toBe("2");
  });

  it("saves only the switch's field on the flip", async () => {
    renderPage();
    fireEvent.click(toggle());
    await waitFor(() => expect(h.updateAgentSettings).toHaveBeenCalledTimes(1));
    expect(h.updateAgentSettings.mock.calls[0][0]).toEqual({ autoContinueInterruptedChats: true });
    await waitFor(() => expect(toggle().getAttribute("aria-checked")).toBe("true"));
  });

  it("goes back and says so when the save fails", async () => {
    h.updateAgentSettings.mockRejectedValue(new Error("disk full"));
    renderPage();
    fireEvent.click(toggle());
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("disk full"));
    expect(toggle().getAttribute("aria-checked")).toBe("false");
  });

  it("believes the stored value over the click: a refused write reads as off", async () => {
    h.updateAgentSettings.mockResolvedValue({});
    renderPage();
    fireEvent.click(toggle());
    await waitFor(() => expect(h.updateAgentSettings).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(toggle().getAttribute("aria-checked")).toBe("false"));
  });

  it("saves the hours with their own Save, 0 included", async () => {
    renderPage();
    await waitFor(() => expect(hours().value).toBe("6"));
    fireEvent.change(hours(), { target: { value: "0" } });
    fireEvent.click(saveHours());
    await waitFor(() => expect(h.updateAgentSettings).toHaveBeenCalledWith({ autoContinueInterruptedMaxAgeHours: 0 }));
    await waitFor(() => expect(hours().value).toBe("0"));
  });

  it("refuses a negative number without saving", async () => {
    renderPage();
    await waitFor(() => expect(hours().value).toBe("6"));
    fireEvent.change(hours(), { target: { value: "-1" } });
    fireEvent.click(saveHours());
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/0 or more/));
    expect(h.updateAgentSettings).not.toHaveBeenCalled();
  });
});
