/**
 * "Questions from this chat": who answers a child chat's AskUserQuestions.
 * Shown only for an existing chat with a parent on Claude Code, and saved
 * through the permissions PATCH as a delta like the review flags.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { normalizePermissions } from "shared/types/permissions.js";
import ChatPermissionsModal from "./ChatPermissionsModal";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const base = {
  isOpen: true,
  onClose: () => {},
  permissions: normalizePermissions(undefined),
  onPermissionsChange: () => {},
  review: { modelReview: false, parentAnswers: false },
};

it("shows the three-way control for a Claude Code chat with a parent, with Ask me selected by default", () => {
  render(<ChatPermissionsModal {...base} chatId="c1" hasParent provider="claude-code" />);
  const group = screen.getByRole("radiogroup", { name: "Questions from this chat" });
  expect(group).toBeTruthy();
  expect((screen.getByRole("radio", { name: /Ask me/ }) as HTMLInputElement).checked).toBe(true);
  expect((screen.getByRole("radio", { name: /Parent decides/ }) as HTMLInputElement).checked).toBe(false);
  expect((screen.getByRole("radio", { name: /Parent answers/ }) as HTMLInputElement).checked).toBe(false);
});

it.each([
  ["no parent", { chatId: "c1", hasParent: false, provider: "claude-code" }],
  ["Codex", { chatId: "c1", hasParent: true, provider: "codex" }],
  ["pi", { chatId: "c1", hasParent: true, provider: "pi" }],
  ["a new chat", { chatId: undefined, hasParent: true, provider: "claude-code" }],
])("hides the control for %s", (_label, props) => {
  render(<ChatPermissionsModal {...base} {...props} />);
  expect(screen.queryByTestId("question-routing-settings")).toBeNull();
});

it("reflects the stored routing and saves only a change, as questionRouting", async () => {
  const api = await import("../api");
  const spy = vi.spyOn(api, "updateChatPermissions").mockResolvedValue({} as never);
  const onRouting = vi.fn();
  const onClose = vi.fn();
  render(
    <ChatPermissionsModal
      {...base}
      onClose={onClose}
      chatId="c1"
      hasParent
      provider="claude-code"
      questionRouting="parent_decides"
      onQuestionRoutingChange={onRouting}
    />,
  );
  expect((screen.getByRole("radio", { name: /Parent decides/ }) as HTMLInputElement).checked).toBe(true);
  const save = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
  expect(save.disabled).toBe(true);
  fireEvent.click(screen.getByRole("radio", { name: /Parent answers/ }));
  expect(save.disabled).toBe(false);
  fireEvent.click(save);
  await vi.waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(spy).toHaveBeenCalledWith("c1", expect.anything(), { questionRouting: "parent" });
  expect(onRouting).toHaveBeenCalledWith("parent");
});

it("a permissions-only save sends no questionRouting, so it cannot undo another tab's choice", async () => {
  const api = await import("../api");
  const spy = vi.spyOn(api, "updateChatPermissions").mockResolvedValue({} as never);
  const onRouting = vi.fn();
  render(<ChatPermissionsModal {...base} chatId="c1" hasParent provider="claude-code" questionRouting="user" onQuestionRoutingChange={onRouting} />);
  const row = screen.getByText("File Read").parentElement!.parentElement!;
  fireEvent.click(row.querySelector('input[value="allow"]')!);
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await vi.waitFor(() => expect(spy).toHaveBeenCalled());
  expect(spy.mock.calls[0][2]).toEqual({});
  expect(onRouting).not.toHaveBeenCalled();
});

it("switching back to the stored value leaves nothing to save", () => {
  render(<ChatPermissionsModal {...base} chatId="c1" hasParent provider="claude-code" questionRouting="parent" />);
  const save = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
  fireEvent.click(screen.getByRole("radio", { name: /Ask me/ }));
  expect(save.disabled).toBe(false);
  fireEvent.click(screen.getByRole("radio", { name: /Parent answers/ }));
  expect(save.disabled).toBe(true);
});

it("re-seeds from the stored routing when it changes while the modal is open", () => {
  const { rerender } = render(<ChatPermissionsModal {...base} chatId="c1" hasParent provider="claude-code" questionRouting="user" />);
  expect((screen.getByRole("radio", { name: /Ask me/ }) as HTMLInputElement).checked).toBe(true);
  rerender(<ChatPermissionsModal {...base} chatId="c1" hasParent provider="claude-code" questionRouting="parent" />);
  expect((screen.getByRole("radio", { name: /Parent answers/ }) as HTMLInputElement).checked).toBe(true);
  // Shown as stored, so there is nothing to save.
  expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
});

it("a failed save keeps the modal open with the error and does not report the routing as saved", async () => {
  const api = await import("../api");
  vi.spyOn(api, "updateChatPermissions").mockRejectedValue(new Error("questionRouting must be one of: user, parent, parent_decides"));
  const onRouting = vi.fn();
  const onClose = vi.fn();
  render(
    <ChatPermissionsModal
      {...base}
      onClose={onClose}
      chatId="c1"
      hasParent
      provider="claude-code"
      questionRouting="user"
      onQuestionRoutingChange={onRouting}
    />,
  );
  fireEvent.click(screen.getByRole("radio", { name: /Parent answers/ }));
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByText(/questionRouting must be one of/);
  expect(onClose).not.toHaveBeenCalled();
  expect(onRouting).not.toHaveBeenCalled();
  // The choice is still there to retry.
  expect((screen.getByRole("radio", { name: /Parent answers/ }) as HTMLInputElement).checked).toBe(true);
});
