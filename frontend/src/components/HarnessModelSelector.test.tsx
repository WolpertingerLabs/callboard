/**
 * The model field stays the same input whatever its list does: what is typed,
 * the focus and the caret survive the profile becoming known and a switch
 * between OpenRouter's models and the engine's own.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { fakeModelDaemon, scopedModel } from "../testing/fakeModelDaemon";
import { resetModelCatalogsForTesting } from "../hooks/useModelCatalog";
import { resetSystemInfoCache, type ForkProvider } from "../api";
import HarnessModelSelector from "./HarnessModelSelector";

let daemon: ReturnType<typeof fakeModelDaemon>;
beforeEach(() => {
  resetModelCatalogsForTesting();
  resetSystemInfoCache();
  daemon = fakeModelDaemon();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Field({ provider, apiProfile, start = "" }: { provider: ForkProvider; apiProfile: string | null; start?: string }) {
  const [value, setValue] = useState(start);
  return <HarnessModelSelector provider={provider} listing={daemon.listing} apiProfile={apiProfile} fallback={{}} value={value} onChange={setValue} />;
}
const options = () => screen.queryAllByRole("option").map((o) => o.textContent ?? "");
const lists = (text: string) => waitFor(() => expect(options().some((o) => o.includes(text))).toBe(true));
const NATIVE = { "claude-code": "claude-native", codex: "codex-native" } as const;

describe.each(["claude-code", "codex"] as const)("%s", (provider) => {
  it.each([
    ["not known → native", null, "default", NATIVE[provider]],
    ["not known → OpenRouter", null, "prof_a", scopedModel(provider, "prof_a")],
    ["native → OpenRouter", "default", "prof_a", scopedModel(provider, "prof_a")],
    ["OpenRouter → native", "prof_a", "default", NATIVE[provider]],
    ["one key → another", "prof_a", "prof_b", scopedModel(provider, "prof_b")],
  ])("%s: the input, its text, focus and caret stay; only the list changes", async (_name, from, to, listed) => {
    const view = render(<Field provider={provider} apiProfile={from} />);
    const input = screen.getByRole("combobox") as HTMLInputElement;
    input.focus();
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: "-" } });
    input.setSelectionRange(0, 1);
    view.rerender(<Field provider={provider} apiProfile={to} />);
    expect(screen.getByRole("combobox")).toBe(input);
    expect(document.activeElement).toBe(input);
    expect([input.value, input.selectionStart, input.selectionEnd]).toEqual(["-", 0, 1]);
    // The dropdown is still open, now on the new list and nothing else.
    await lists(listed);
    const others = [NATIVE[provider], scopedModel(provider, "prof_a"), scopedModel(provider, "prof_b")].filter((m) => m !== listed);
    for (const other of others) expect(options().join()).not.toContain(other);
    fireEvent.change(input, { target: { value: "mine" } });
    expect(input.value).toBe("mine");
  });
});

it("pi: not known → a key's list keeps the input", async () => {
  const view = render(<Field provider="pi" apiProfile={null} />);
  const input = screen.getByRole("combobox");
  input.focus();
  view.rerender(<Field provider="pi" apiProfile="prof_a" />);
  await lists(scopedModel("pi", "prof_a"));
  expect(screen.getByRole("combobox")).toBe(input);
  expect(document.activeElement).toBe(input);
});

it("loads only the list in use", async () => {
  const view = render(<Field provider="claude-code" apiProfile={null} />);
  await act(async () => {});
  expect(daemon.requests).toEqual([]);
  view.rerender(<Field provider="codex" apiProfile="prof_a" />);
  await waitFor(() => expect(daemon.requests.map((r) => r.url)).toEqual(["/api/openrouter/models?provider=codex&apiProfile=prof_a"]));
});

it("another engine's field starts closed", async () => {
  const view = render(<Field provider="claude-code" apiProfile="default" />);
  fireEvent.focus(screen.getByRole("combobox"));
  await lists("claude-native");
  view.rerender(<Field provider="codex" apiProfile="default" />);
  expect(screen.getByRole("combobox").getAttribute("aria-expanded")).toBe("false");
});
