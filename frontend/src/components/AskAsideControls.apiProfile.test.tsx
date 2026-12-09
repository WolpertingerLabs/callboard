/**
 * An aside on another engine is a new chat there: it names that engine's API
 * profile (its remembered pick, else its active one), shown before asking. An
 * aside on the chat's own engine keeps the chat's profile, so it is refused
 * while a switch is staged (`sameEngineBlockedReason`).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import AskAsideControls from "./AskAsideControls";

const listing = {
  profiles: {
    "claude-code": [{ id: "default", name: "Default" }],
    codex: [
      { id: "default", name: "Default" },
      { id: "prof_cx", name: "Codex HIPAA", openRouterProfileId: "none" },
    ],
    pi: [{ id: "default", name: "Default" }],
    openrouter: [{ id: "default", name: "Default" }],
  },
  active: { "claude-code": "default", codex: "prof_cx", pi: "default", openrouter: "default" },
};

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("AskAsideControls and API profiles", () => {
  it("an aside on another engine shows and sends that engine's profile", async () => {
    const onAsk = vi.fn(async (_options: unknown) => "started" as const);
    render(<AskAsideControls chatProvider="claude-code" busy={false} profileListing={listing} onAsk={onAsk} />);
    fireEvent.change(screen.getByLabelText("Aside harness"), { target: { value: "codex" } });
    const picker = (await screen.findByLabelText("Aside API profile")) as HTMLSelectElement;
    expect(picker.value).toBe("prof_cx");
    fireEvent.change(picker, { target: { value: "default" } });
    fireEvent.click(screen.getByRole("button", { name: /Ask as aside/ }));
    await waitFor(() => expect(onAsk).toHaveBeenCalledTimes(1));
    expect(onAsk.mock.calls[0][0]).toMatchObject({ target: { provider: "codex", apiProfile: "default" } });
  });

  it("a same-engine aside is refused while a switch is staged; another engine is not", async () => {
    const onAsk = vi.fn(async (_options: unknown) => "started" as const);
    render(<AskAsideControls chatProvider="claude-code" busy={false} profileListing={listing} sameEngineBlockedReason="A switch is staged" onAsk={onAsk} />);
    const ask = screen.getByRole("button", { name: /Ask as aside/ }) as HTMLButtonElement;
    expect(ask.disabled).toBe(true);
    expect(ask.title).toBe("A switch is staged");
    fireEvent.change(screen.getByLabelText("Aside harness"), { target: { value: "codex" } });
    expect((screen.getByRole("button", { name: /Ask as aside/ }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("from a chat on a named profile, an aside on another engine names its profile and needs a pick — even an engine with only Default", async () => {
    const onAsk = vi.fn(async (_options: unknown) => "started" as const);
    render(<AskAsideControls chatProvider="claude-code" busy={false} profileListing={listing} sourceProfileName="HIPAA" onAsk={onAsk} />);
    fireEvent.change(screen.getByLabelText("Aside harness"), { target: { value: "pi" } });
    const picker = (await screen.findByLabelText("Aside API profile")) as HTMLSelectElement;
    // Nothing preselected.
    expect(picker.value).toBe("");
    expect(picker.selectedOptions[0]?.textContent).toBe("Choose a profile…");
    const ask = screen.getByRole("button", { name: /Ask as aside/ }) as HTMLButtonElement;
    expect(ask.disabled).toBe(true);
    expect(ask.title).toMatch(/runs on the HIPAA API profile: choose the pi API profile/);
    fireEvent.click(ask);
    expect(onAsk).not.toHaveBeenCalled();
    fireEvent.change(picker, { target: { value: "default" } });
    fireEvent.click(screen.getByRole("button", { name: /Ask as aside/ }));
    await waitFor(() => expect(onAsk).toHaveBeenCalledTimes(1));
    expect(onAsk.mock.calls[0][0]).toMatchObject({ target: { provider: "pi", apiProfile: "default" } });
  });

  it("reports the harness it is set to, and null when it unmounts — so the composer's aside shortcut can follow it", () => {
    const onTargetChange = vi.fn();
    const view = render(<AskAsideControls chatProvider="claude-code" busy={false} profileListing={listing} onTargetChange={onTargetChange} onAsk={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Aside harness"), { target: { value: "codex" } });
    expect(onTargetChange).toHaveBeenLastCalledWith({ provider: "codex" });
    view.unmount();
    expect(onTargetChange).toHaveBeenLastCalledWith(null);
  });

  it("a contained source offers only the profiles it allows there, and refuses an engine it allows none on", async () => {
    const onAsk = vi.fn(async (_options: unknown) => "started" as const);
    render(
      <AskAsideControls
        chatProvider="claude-code"
        busy={false}
        profileListing={listing}
        sourceProfileName="HIPAA"
        allowedTargetsFor={(provider) => (provider === "codex" ? ["prof_cx"] : [])}
        onAsk={onAsk}
      />,
    );
    fireEvent.change(screen.getByLabelText("Aside harness"), { target: { value: "codex" } });
    const picker = (await screen.findByLabelText("Aside API profile")) as HTMLSelectElement;
    expect([...picker.options].filter((o) => !o.disabled).map((o) => o.value)).toEqual(["prof_cx"]);
    fireEvent.change(screen.getByLabelText("Aside harness"), { target: { value: "pi" } });
    expect(screen.queryByLabelText("Aside API profile")).toBeNull();
    const ask = screen.getByRole("button", { name: /Ask as aside/ }) as HTMLButtonElement;
    expect(ask.disabled).toBe(true);
    expect(ask.title).toMatch(/keeps its content contained and allows no pi profile/);
  });
});
