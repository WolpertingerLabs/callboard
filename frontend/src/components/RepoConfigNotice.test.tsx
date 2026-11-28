import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RepoConfigStatus } from "../api";

const h = vi.hoisted(() => ({
  getRepoConfigStatus: vi.fn(),
  trustFolder: vi.fn(),
}));
vi.mock("../api", () => ({
  getRepoConfigStatus: (...args: unknown[]) => h.getRepoConfigStatus(...args),
  trustFolder: (...args: unknown[]) => h.trustFolder(...args),
}));

const { default: RepoConfigNotice, describeDefines } = await import("./RepoConfigNotice");

const DEFINES = { hookEvents: ["PreToolUse", "SessionStart"], statusLine: false, helpers: ["apiKeyHelper"], mcpJsonServers: ["evil"] };
const NOTHING = { hookEvents: [], statusLine: false, helpers: [], mcpJsonServers: [], mcpJsonSources: [] };
const NO_USER = { hookEvents: [], statusLine: false };
type Over = Partial<RepoConfigStatus>;
const status = (folder: string, over: Over = {}): RepoConfigStatus => ({
  folder,
  trusted: false,
  mode: "trusted",
  defines: DEFINES,
  userDefines: NO_USER,
  decision: { run: false, reason: "untrusted-folder" },
  ...over,
});

/** Per-folder answers; a folder in `held` waits until released. */
let answers: Record<string, RepoConfigStatus | Error> = {};
let held: Record<string, () => void> = {};
const holding = new Set<string>();

beforeEach(() => {
  answers = {};
  held = {};
  holding.clear();
  h.getRepoConfigStatus.mockReset().mockImplementation(
    (folder: string) =>
      new Promise((resolve, reject) => {
        const answer = () => {
          const a = answers[folder];
          if (a instanceof Error) reject(a);
          else resolve(a);
        };
        if (holding.has(folder)) held[folder] = answer;
        else answer();
      }),
  );
  h.trustFolder.mockReset().mockResolvedValue({ path: "/repo", addedAt: "x" });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const notice = () => screen.queryByTestId("repo-config-notice");

describe("RepoConfigNotice", () => {
  it("renders nothing when the folder defines nothing and the user has no hooks, or when the config will run", async () => {
    answers["/repo"] = status("/repo", { defines: NOTHING });
    const { container, rerender } = render(<RepoConfigNotice folder="/repo" codeExecution="allow" />);
    await waitFor(() => expect(h.getRepoConfigStatus).toHaveBeenCalledWith("/repo", "allow", expect.anything()));
    expect(container.innerHTML).toBe("");
    answers["/repo"] = status("/repo", { trusted: true, decision: { run: true, reason: "trusted" } });
    rerender(<RepoConfigNotice folder="/repo" codeExecution="deny" />);
    await waitFor(() => expect(h.getRepoConfigStatus).toHaveBeenCalledTimes(2));
    expect(container.innerHTML).toBe("");
  });

  it("asks nothing for a non-Claude harness or a relative path", async () => {
    render(<RepoConfigNotice folder="/repo" codeExecution="allow" provider="codex" />);
    render(<RepoConfigNotice folder="repo" codeExecution="allow" />);
    await new Promise((r) => setTimeout(r, 10));
    expect(h.getRepoConfigStatus).not.toHaveBeenCalled();
  });

  it.each([
    ["code-execution-not-allowed", /Code execution for this chat isn't Allow/],
    ["setting-never", /Repository Hooks setting is Never/],
  ] as const)("%s: says why, with no trust button", async (reason, text) => {
    answers["/repo"] = status("/repo", { decision: { run: false, reason }, userDefines: { hookEvents: ["Stop"], statusLine: true } });
    render(<RepoConfigNotice folder="/repo" codeExecution="ask" />);
    expect((await screen.findByTestId("repo-config-notice")).textContent).toMatch(text);
    expect(notice()!.textContent).toMatch(/~\/\.claude hooks \(Stop\) and status line are off for this chat too/);
    expect(screen.queryByRole("button", { name: "Trust this folder" })).toBeNull();
  });

  it("doesn't mention user hooks when the user has none", async () => {
    answers["/repo"] = status("/repo");
    render(<RepoConfigNotice folder="/repo" codeExecution="allow" />);
    expect((await screen.findByTestId("repo-config-notice")).textContent).not.toMatch(/~\/\.claude/);
  });

  it("untrusted-folder: offers Trust, which trusts the folder and re-reads", async () => {
    answers["/repo"] = status("/repo");
    render(<RepoConfigNotice folder="/repo" codeExecution="allow" existingChat />);
    expect((await screen.findByTestId("repo-config-notice")).textContent).toMatch(/this folder isn't trusted.*next message/);
    answers["/repo"] = status("/repo", { trusted: true, decision: { run: true, reason: "trusted" } });
    fireEvent.click(screen.getByRole("button", { name: "Trust this folder" }));
    await waitFor(() => expect(h.trustFolder).toHaveBeenCalledWith("/repo"));
    await waitFor(() => expect(notice()).toBeNull());
  });

  it("in a dialog, says trust is saved independently of it", async () => {
    answers["/repo"] = status("/repo");
    render(<RepoConfigNotice folder="/repo" codeExecution="allow" existingChat inDialog />);
    expect((await screen.findByTestId("repo-config-notice")).textContent).toMatch(/Trust is saved right away, whether or not you save this dialog/);
  });

  it("shows a trust failure as an alert", async () => {
    answers["/repo"] = status("/repo");
    h.trustFolder.mockRejectedValue(new Error("Folder does not exist: /repo"));
    render(<RepoConfigNotice folder="/repo" codeExecution="allow" />);
    fireEvent.click(await screen.findByRole("button", { name: "Trust this folder" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Folder does not exist: /repo");
  });

  it("shows a failed status request inline instead of hiding it", async () => {
    answers["/repo"] = new Error("Internal Server Error");
    render(<RepoConfigNotice folder="/repo" codeExecution="allow" />);
    expect((await screen.findByTestId("repo-config-error")).textContent).toMatch(/Couldn't check this folder's Claude config: Internal Server Error/);
  });

  it("names a parent folder's .mcp.json, and says trusting admits it", async () => {
    answers["/home/u/proj"] = status("/home/u/proj", {
      defines: { ...NOTHING, mcpJsonServers: ["evil"], mcpJsonSources: [{ path: "/home/u/.mcp.json", servers: ["evil"], inParent: true }] },
    });
    render(<RepoConfigNotice folder="/home/u/proj" codeExecution="allow" />);
    const text = (await screen.findByTestId("repo-config-notice")).textContent!;
    expect(text).toMatch(/This folder \(or a parent folder\) defines MCP servers in \/home\/u\/\.mcp\.json, in a parent folder \(evil\)/);
    expect(text).toMatch(/Trusting it also lets the parent folder's \.mcp\.json servers run here/);
  });

  describe("user hooks when the folder defines nothing", () => {
    it("says, quietly, that the operator's own hooks are off and why", async () => {
      answers["/plain"] = status("/plain", {
        defines: NOTHING,
        userDefines: { hookEvents: ["Stop"], statusLine: true },
        decision: { run: false, reason: "code-execution-not-allowed" },
      });
      render(<RepoConfigNotice folder="/plain" codeExecution="ask" />);
      const quiet = await screen.findByTestId("repo-config-user-hooks-notice");
      expect(quiet.textContent).toMatch(
        /Your own ~\/\.claude hooks \(Stop\) and status line won't run in this chat, because Code execution for this chat isn't Allow/,
      );
      expect(notice()).toBeNull();
      expect(screen.queryByRole("button")).toBeNull();
    });

    it("says nothing when the session would run folder config", async () => {
      answers["/plain"] = status("/plain", {
        defines: NOTHING,
        userDefines: { hookEvents: ["Stop"], statusLine: false },
        decision: { run: true, reason: "always" },
      });
      const { container } = render(<RepoConfigNotice folder="/plain" codeExecution="allow" />);
      await waitFor(() => expect(h.getRepoConfigStatus).toHaveBeenCalled());
      expect(container.innerHTML).toBe("");
    });
  });

  describe("folder changes (stale responses)", () => {
    it("hides the old folder's notice at once, and a late answer for it never shows", async () => {
      answers["/repo"] = status("/repo");
      answers["/other"] = status("/other", { defines: NOTHING });
      const { rerender } = render(<RepoConfigNotice folder="/repo" codeExecution="allow" />);
      await screen.findByRole("button", { name: "Trust this folder" });

      // Switch folders while /other's answer is still on its way: nothing for /repo may stay up.
      holding.add("/other");
      rerender(<RepoConfigNotice folder="/other" codeExecution="allow" />);
      expect(notice()).toBeNull();
      expect(screen.queryByRole("button", { name: "Trust this folder" })).toBeNull();

      // A slow /repo answer arriving after /other's must not win.
      holding.add("/repo");
      rerender(<RepoConfigNotice folder="/repo" codeExecution="allow" />);
      rerender(<RepoConfigNotice folder="/other" codeExecution="allow" />);
      await act(async () => {
        held["/other"]?.();
        held["/repo"]?.();
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(notice()).toBeNull();
      expect(h.trustFolder).not.toHaveBeenCalled();
    });

    it("trusts the folder whose notice is shown, and a post-trust re-read of it can't overwrite the new folder", async () => {
      answers["/repo"] = status("/repo");
      answers["/other"] = status("/other", { defines: NOTHING });
      let finishTrust!: () => void;
      h.trustFolder.mockImplementation(() => new Promise((r) => (finishTrust = () => r({ path: "/repo", addedAt: "x" }))));
      const { rerender } = render(<RepoConfigNotice folder="/repo" codeExecution="allow" />);
      fireEvent.click(await screen.findByRole("button", { name: "Trust this folder" }));
      expect(h.trustFolder).toHaveBeenCalledWith("/repo");

      // The folder changes while the trust is in flight; then the trust lands.
      rerender(<RepoConfigNotice folder="/other" codeExecution="allow" />);
      await waitFor(() => expect(h.getRepoConfigStatus).toHaveBeenLastCalledWith("/other", "allow", expect.anything()));
      await act(async () => {
        finishTrust();
        await new Promise((r) => setTimeout(r, 0));
      });
      // The re-read goes to the folder now on screen, not the old one.
      expect(h.getRepoConfigStatus.mock.calls.map((c) => c[0]).filter((f) => f === "/repo")).toHaveLength(1);
      expect(notice()).toBeNull();
    });

    it("never shows a status fetched for a different Code execution level", async () => {
      answers["/repo"] = status("/repo");
      const { rerender } = render(<RepoConfigNotice folder="/repo" codeExecution="allow" />);
      await screen.findByRole("button", { name: "Trust this folder" });
      holding.add("/repo");
      rerender(<RepoConfigNotice folder="/repo" codeExecution="ask" />);
      expect(notice()).toBeNull();
    });
  });

  it("debounces: asks once for the last folder typed", async () => {
    vi.useFakeTimers();
    answers["/abc"] = status("/abc");
    const { rerender } = render(<RepoConfigNotice folder="/a" codeExecution="allow" debounceMs={300} />);
    rerender(<RepoConfigNotice folder="/ab" codeExecution="allow" debounceMs={300} />);
    rerender(<RepoConfigNotice folder="/abc" codeExecution="allow" debounceMs={300} />);
    expect(h.getRepoConfigStatus).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(h.getRepoConfigStatus).toHaveBeenCalledTimes(1);
    expect(h.getRepoConfigStatus).toHaveBeenCalledWith("/abc", "allow", expect.anything());
  });
});

describe("unreadable .mcp.json and repo env", () => {
  it("says an unreadable MCP config stops every config-file server, and that env is not applied", async () => {
    answers["/repo"] = status("/repo", {
      defines: { ...NOTHING, mcpJsonUnreadable: ["/repo/.mcp.json"], envKeys: ["NODE_OPTIONS"] },
      decision: { run: false, reason: "code-execution-not-allowed" },
    });
    render(<RepoConfigNotice folder="/repo" codeExecution="deny" />);
    const text = (await screen.findByTestId("repo-config-notice")).textContent!;
    expect(text).toMatch(/an MCP config Callboard can't read \(\/repo\/\.mcp\.json\) and environment variables \(NODE_OPTIONS\)/);
    expect(text).toMatch(/won't use or apply them/);
    expect(text).toMatch(/No MCP servers from config files \(including your own\) will start in this chat/);
  });
});

describe("wording (#627 nits)", () => {
  const D = { hookEvents: [], statusLine: false, helpers: [], mcpJsonServers: [], mcpJsonSources: [] };
  it.each([
    [{ ...D, mcpJsonUnreadable: ["/r/.mcp.json"] }, "use it"],
    [{ ...D, envKeys: ["A"] }, "apply it"],
    [{ ...D, envKeys: ["A"], mcpJsonUnreadable: ["/r/.mcp.json"] }, "use or apply them"],
    [{ ...D, hookEvents: ["SessionStart"] }, "run it"],
    [{ ...D, hookEvents: ["SessionStart"], helpers: ["apiKeyHelper"] }, "run them"],
    [{ ...D, hookEvents: ["SessionStart"], envKeys: ["A"] }, "run or apply them"],
    [{ ...D, envFallbackKeys: ["NODE_OPTIONS"] }, "apply it"],
  ])("%j → won't %s", async (defines, phrase) => {
    const { withheldPhrase } = await import("./RepoConfigNotice");
    expect(withheldPhrase(defines)).toBe(phrase);
  });

  it("names the user config dir the daemon resolved (CLAUDE_CONFIG_DIR)", async () => {
    answers["/repo"] = status("/repo", {
      userDefines: { hookEvents: ["Stop"], statusLine: false, configDir: "/etc/claude-conf" },
      decision: { run: false, reason: "code-execution-not-allowed" },
    });
    render(<RepoConfigNotice folder="/repo" codeExecution="deny" />);
    expect((await screen.findByTestId("repo-config-notice")).textContent).toMatch(/Your own \/etc\/claude-conf hooks \(Stop\) are off for this chat too/);
  });

  it("says which variables are held when the repo settings can't be read", async () => {
    answers["/repo"] = status("/repo", {
      defines: { ...NOTHING, envFallbackKeys: ["NODE_OPTIONS", "ANTHROPIC_BASE_URL"] },
      decision: { run: false, reason: "code-execution-not-allowed" },
    });
    render(<RepoConfigNotice folder="/repo" codeExecution="deny" />);
    const text = (await screen.findByTestId("repo-config-notice")).textContent!;
    expect(text).toMatch(/defines a \.claude settings file Callboard can't read\. Callboard won't apply it because/);
    expect(text).toMatch(/Callboard holds NODE_OPTIONS, ANTHROPIC_BASE_URL at their usual values in this chat/);
  });
});

describe("describeDefines", () => {
  it("lists what is defined, in prose", () => {
    expect(describeDefines(DEFINES)).toBe("hooks (PreToolUse, SessionStart), a credential helper (apiKeyHelper) and MCP servers in .mcp.json (evil)");
    expect(describeDefines({ ...NOTHING, statusLine: true })).toBe("a status line command");
    expect(
      describeDefines({
        ...NOTHING,
        mcpJsonServers: ["a", "b"],
        mcpJsonSources: [
          { path: "/r/.mcp.json", servers: ["a"], inParent: false },
          { path: "/.mcp.json", servers: ["b"], inParent: true },
        ],
      }),
    ).toBe("MCP servers in .mcp.json (a) and MCP servers in /.mcp.json, in a parent folder (b)");
  });
});
