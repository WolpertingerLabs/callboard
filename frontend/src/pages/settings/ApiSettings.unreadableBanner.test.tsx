// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { SettingsFileUnreadableBanner } from "./ApiSettings";

/** Settings → API, when GET reports the settings file as unreadable. */
afterEach(cleanup);

describe("SettingsFileUnreadableBanner", () => {
  it("says the fields are defaults and that saving is refused, with the read error", () => {
    render(<SettingsFileUnreadableBanner settingsFile={{ state: "unreadable", error: "Unexpected end of JSON input" }} />);
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toMatch(/could not be read/);
    expect(alert.textContent).toMatch(/show defaults, not your stored settings/);
    expect(alert.textContent).toMatch(/Saving is refused/);
    expect(alert.textContent).toMatch(/Unexpected end of JSON input/);
  });

  it("for a dangling symlink, says a save creates the target", () => {
    render(<SettingsFileUnreadableBanner settingsFile={{ state: "unreadable", danglingLink: true }} />);
    expect(screen.getByRole("alert").textContent).toMatch(/symlink whose target does not exist.*Saving here creates the file/);
  });
});
