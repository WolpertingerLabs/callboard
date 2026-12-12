// @vitest-environment jsdom
/**
 * The selector holds no model list of its own: suggestions come from the
 * backend, which falls back to its own `STATIC_MODELS` (codex-models.ts) when
 * the Codex CLI can't be read. If /api itself fails, the field is free text.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { cleanup, render, screen, fireEvent, waitFor } from "@testing-library/react";

const getCodexModels = vi.fn();
vi.mock("../api", () => ({ getCodexModelCatalog: async () => ({ models: await getCodexModels() }) }));

const CodexModelSelector = (await import("./CodexModelSelector")).default;
const { resetModelCatalogsForTesting } = await import("../hooks/useModelCatalog");

beforeEach(() => {
  resetModelCatalogsForTesting();
  getCodexModels.mockReset();
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("CodexModelSelector", () => {
  it("offers no hardcoded slugs when the backend is unreachable, and still takes free text", async () => {
    getCodexModels.mockRejectedValue(new Error("offline"));
    const onChange = vi.fn();
    render(<CodexModelSelector value="" onChange={onChange} />);
    await waitFor(() => expect(getCodexModels).toHaveBeenCalled());
    const box = screen.getByRole("combobox");
    fireEvent.focus(box);
    expect(screen.queryByText(/^gpt-/)).toBeNull();
    fireEvent.change(box, { target: { value: "gpt-anything" } });
    expect(onChange).toHaveBeenCalledWith("gpt-anything");
  });

  it("shows the catalog the backend serves", async () => {
    getCodexModels.mockResolvedValue([{ id: "live-model", name: "Live", visibility: "list" }]);
    render(<CodexModelSelector value="" onChange={vi.fn()} />);
    fireEvent.focus(screen.getByRole("combobox"));
    expect(await screen.findByText("live-model")).toBeTruthy();
  });
});
