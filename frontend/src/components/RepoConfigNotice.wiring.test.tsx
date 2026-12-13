/**
 * The repository Claude config notice, as wired into the new-chat panel and the
 * chat permissions dialog: which folder and Code execution level each one asks
 * about. The real `../api` module, with `fetch` stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "../testing/router";
import { normalizePermissions } from "shared/types/permissions.js";
import NewChatPanel from "./NewChatPanel";
import ChatPermissionsModal from "./ChatPermissionsModal";
import { addRecentDirectory, getDefaultPermissions } from "../utils/localStorage";

/** Every repo-config URL the component asked for. */
let asked: URL[] = [];

/** Answers `/folders/repo-config` for any folder: it defines a hook and is untrusted. */
function serve() {
  return vi.fn((input: string) => {
    const url = new URL(String(input), "http://x");
    if (url.pathname === "/api/folders/repo-config") {
      asked.push(url);
      const folder = url.searchParams.get("folder")!;
      const ce = url.searchParams.get("codeExecution");
      const body = {
        folder,
        trusted: false,
        mode: "trusted",
        defines: { hookEvents: ["SessionStart"], statusLine: false, helpers: [], mcpJsonServers: [], mcpJsonSources: [] },
        userDefines: { hookEvents: [], statusLine: false },
        decision: ce === "allow" ? { run: false, reason: "untrusted-folder" } : { run: false, reason: "code-execution-not-allowed" },
      };
      return Promise.resolve({ ok: true, json: async () => body });
    }
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
}

const rowOf = (label: string) => screen.getByText(label).parentElement!.parentElement!;

beforeEach(() => {
  asked = [];
  localStorage.clear();
  vi.stubGlobal("fetch", serve());
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ChatPermissionsModal", () => {
  it("asks about the chat's folder at the dialog's Code execution level, and says trust doesn't wait for Save", async () => {
    render(
      <ChatPermissionsModal
        isOpen
        onClose={() => {}}
        chatId="chat-1"
        folder="/work/repo"
        provider="claude-code"
        permissions={normalizePermissions({ codeExecution: "ask" })}
        onPermissionsChange={() => {}}
      />,
    );
    const first = await screen.findByTestId("repo-config-notice");
    expect(first.textContent).toMatch(/Code execution for this chat isn't Allow.*next message/);
    expect(asked.at(-1)!.searchParams.get("folder")).toBe("/work/repo");

    fireEvent.click(within(rowOf("Code Execution")).getByRole("radio", { name: "Allow" }));
    await waitFor(() => expect(asked.at(-1)!.searchParams.get("codeExecution")).toBe("allow"));
    const notice = await screen.findByRole("button", { name: "Trust this folder" });
    expect(notice.parentElement!.textContent).toMatch(/Trust is saved right away, whether or not you save this dialog/);
  });

  it("renders no notice for a Codex chat, and none without a folder", async () => {
    render(
      <ChatPermissionsModal
        isOpen
        onClose={() => {}}
        chatId="c"
        folder="/work/repo"
        provider="codex"
        permissions={normalizePermissions(undefined)}
        onPermissionsChange={() => {}}
      />,
    );
    render(<ChatPermissionsModal isOpen onClose={() => {}} chatId="c" permissions={normalizePermissions(undefined)} onPermissionsChange={() => {}} />);
    await new Promise((r) => setTimeout(r, 50));
    expect(asked).toEqual([]);
  });
});

describe("NewChatPanel", () => {
  it("asks about the folder shown (debounced), at the panel's Code execution level", async () => {
    addRecentDirectory("/work/recent");
    render(
      <MemoryRouter>
        <NewChatPanel onClose={() => {}} />
      </MemoryRouter>,
    );
    await screen.findByTestId("repo-config-notice", undefined, { timeout: 2000 });
    expect(asked.at(-1)!.searchParams.get("folder")).toBe("/work/recent");
    expect(asked.at(-1)!.searchParams.get("codeExecution")).toBe(getDefaultPermissions().codeExecution);

    // Typing a path asks once, for what was typed, after the debounce.
    const before = asked.length;
    const input = screen.getByPlaceholderText(/Project folder path/) as HTMLInputElement;
    for (const v of ["/w", "/wo", "/work/typed"]) fireEvent.change(input, { target: { value: v } });
    await waitFor(() => expect(asked.at(-1)!.searchParams.get("folder")).toBe("/work/typed"), { timeout: 2000 });
    expect(asked.slice(before).map((u) => u.searchParams.get("folder"))).toEqual(["/work/typed"]);
  });
});
