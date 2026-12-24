/**
 * A staged API profile switch on the real chat page, and the one invariant it
 * must keep: nothing is ever sent on a profile other than the one the UI
 * shows as next.
 *
 * - A normal send carries the switch (`apiProfile` on POST /message).
 * - Voice uses the staged profile (`provider` + `apiProfile`, not the chat id).
 * - The paths that cannot carry one — a held message (Enqueue Send), a
 *   same-engine aside, rerun, continue, a same-engine fork — refuse while it is
 *   staged, saying why, and send nothing.
 * - A hand-off to another engine names that engine's profile, shown in its dialog.
 * - A chat on a deleted profile cannot send until one is picked, and a refusal
 *   the server explains is shown as it said it, with the message kept.
 *
 * Harness as Chat.enqueueSend.test.tsx.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "../testing/router";
import { Route, Routes } from "react-router";
import type { ReactNode } from "react";
import Chat from "./Chat";
import { addQuote, resetQuoteTraysForTests } from "../hooks/useQuoteTray";
import { resetModelCatalogsForTesting } from "../hooks/useModelCatalog";

const Q1 = "2026-01-01T10:00:00.000Z";
const A1 = "2026-01-01T10:00:01.000Z";

const LISTING = {
  profiles: {
    "claude-code": [
      { id: "default", name: "Regular" },
      { id: "prof_hipaa", name: "HIPAA", openRouterProfileId: "none" },
    ],
    codex: [
      { id: "default", name: "Default" },
      { id: "prof_cx", name: "Codex HIPAA", openRouterProfileId: "none" },
    ],
    pi: [{ id: "default", name: "Default" }],
    openrouter: [{ id: "default", name: "Default" }],
  },
  active: { "claude-code": "default", codex: "prof_cx", pi: "default", openrouter: "default" },
};

const state = vi.hoisted(() => ({
  running: false,
  startedAt: 1,
  metadata: "{}",
  held: [] as unknown[],
  voiceScope: undefined as unknown,
}));

vi.mock("../api/computerUse", () => ({ computerUseClient: { status: vi.fn(), open: vi.fn(), observe: vi.fn(), control: vi.fn(), action: vi.fn() } }));
vi.mock("../api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api")>()),
  getChat: vi.fn(async (id: string) => ({ id, title: "Work", folder: "/tmp", is_git_repo: true, metadata: state.metadata, slash_commands: [] })),
  getChatTree: vi.fn(async (id: string) => ({
    targetChatId: id,
    rootChatId: id,
    ancestors: [],
    tree: { chatId: id, title: "Work", provider: "claude-code", status: "ongoing", folder: "/tmp", createdAt: "", updatedAt: "", children: [] },
  })),
  getMessages: vi.fn(async () => [
    { role: "user", type: "text", content: "first question", timestamp: Q1 },
    { role: "assistant", type: "text", content: "first answer", timestamp: A1 },
  ]),
  getPending: vi.fn(async () => null),
  getActivity: vi.fn(async () => ({ activities: [], conditionWatch: null, awaitingChildren: 0, heldMessages: state.held })),
  markAsRead: vi.fn(async () => ({})),
  getSlashCommandsAndPlugins: vi.fn(async () => ({ slashCommands: [], plugins: [] })),
  getSystemInfo: vi.fn(async () => ({})),
  getCodexModelCatalog: vi.fn(async () => ({ models: [{ id: "codex-own", name: "C" }] })),
  getMcpTools: vi.fn(async () => ({ tools: [], servers: [] })),
  listKeywords: vi.fn(async () => ({ keywords: [] })),
  getNewChatInfo: vi.fn(async () => ({ folder: "/tmp", slash_commands: [], plugins: [] })),
  fetchApiProfiles: vi.fn(async () => ({ listing: LISTING })),
}));
vi.mock("../contexts/SessionContext", () => ({
  useIsSessionActive: (id?: string) => (id && state.running ? { type: "web", startedAt: state.startedAt } : null),
  useMetadataVersion: () => 0,
}));
vi.mock("../components/PromptInput", async (importOriginal) => {
  const { useEffect, useRef, useState } = await import("react");
  type Update = string | ((current: string) => string);
  type Variant = { enabled: boolean; reason?: string; whenUnavailable?: "menu" | "send" };
  function PromptInputStub(props: {
    onSend: (prompt: string, images?: File[]) => void;
    sendVariants?: { enqueue?: Variant; aside?: Variant };
    onSendVariant?: (variant: "enqueue" | "aside", prompt: string, files: File[]) => Promise<void>;
    accessory?: ReactNode;
    onSetValue?: (setter: (value: Update) => void) => void;
    onSnapshotRequest?: (get: (() => { prompt: string; files: File[] }) | null) => void;
    sendBlockedReason?: string;
    composerNotice?: string;
    menuItems?: { key: string; label: string; title?: string; onClick: () => void }[];
    voiceScope?: unknown;
  }) {
    const [text, setTextState] = useState("");
    const liveRef = useRef("");
    const setText = (next: string) => {
      liveRef.current = next;
      setTextState(next);
    };
    state.voiceScope = props.voiceScope;
    useEffect(() => {
      props.onSetValue?.(() => (value: Update) => setText(typeof value === "function" ? value(liveRef.current) : value));
    }, [props.onSetValue]);
    useEffect(() => {
      props.onSnapshotRequest?.(() => ({ prompt: liveRef.current, files: [] }));
    }, [props.onSnapshotRequest]);
    const variant = (name: "enqueue" | "aside") => {
      const v = props.sendVariants?.[name];
      if (!v) return null;
      return (
        <>
          <button
            type="button"
            disabled={!v.enabled}
            title={v.reason}
            data-when-unavailable={v.whenUnavailable}
            onClick={() => void props.onSendVariant!(name, liveRef.current.trim(), [])}
          >
            {name} send
          </button>
          {/* Run anyway, as a keyboard shortcut would: the page must refuse it too. */}
          <button type="button" onClick={() => void props.onSendVariant!(name, liveRef.current.trim(), [])}>
            {name} shortcut
          </button>
        </>
      );
    };
    return (
      <div>
        {props.accessory}
        {props.sendBlockedReason && <div role="note">{props.sendBlockedReason}</div>}
        {props.composerNotice && <div data-testid="composer-notice">{props.composerNotice}</div>}
        <textarea aria-label="Composer" value={text} onChange={(e) => setText(e.target.value)} />
        <button type="button" onClick={() => (props.onSend(text), setText(""))}>
          send
        </button>
        {variant("enqueue")}
        {variant("aside")}
        {props.menuItems?.map((item) => (
          <button key={item.key} type="button" title={item.title} onClick={item.onClick}>
            menu {item.label}
          </button>
        ))}
      </div>
    );
  }
  const real = await importOriginal<typeof import("../components/PromptInput")>();
  return { default: PromptInputStub, parseLeadingCommand: real.parseLeadingCommand };
});
vi.mock("../components/GitDiffView", () => ({ default: () => <div /> }));
vi.mock("../components/ChatDebugPanel", () => ({ default: () => <div /> }));

type Reply = { status: number; body: unknown };
/** Pushes an SSE frame into the open /stream of the chat (a run another tab started). */
let pushFrame: ((frame: unknown) => void) | null = null;
/** Ends the stream of this tab's last POST /message without a completion frame, as a Stop from elsewhere does. */
let endMessageStream: (() => void) | null = null;
let replies: Record<string, Reply[]> = {};
const json = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
const posts = (path: string) =>
  vi
    .mocked(fetch)
    .mock.calls.filter(([url, init]) => String(url) === path && (init?.method ?? "GET") === "POST")
    .map(([, init]) => (typeof init?.body === "string" ? JSON.parse(init.body) : init?.body));

beforeEach(() => {
  pushFrame = null;
  endMessageStream = null;
  state.running = false;
  state.startedAt = 1;
  state.metadata = "{}";
  state.held = [];
  state.voiceScope = undefined;
  replies = {};
  resetQuoteTraysForTests();
  resetModelCatalogsForTesting();
  Object.defineProperty(window, "innerWidth", { value: 1200, configurable: true });
  Element.prototype.scrollTo = vi.fn();
  Element.prototype.scrollIntoView = vi.fn();
  for (const name of ["IntersectionObserver", "ResizeObserver"])
    vi.stubGlobal(
      name,
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const queued = replies[`${method} ${url}`]?.shift();
      if (queued) return json(queued.status, queued.body);
      if (url === "/api/chats/original/stream") {
        const encoder = new TextEncoder();
        return {
          ok: true,
          status: 200,
          body: new ReadableStream({
            start(controller) {
              pushFrame = (frame) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
            },
          }),
          json: async () => ({}),
        };
      }
      if (url === "/api/chats/original/message" && method === "POST") {
        // Like the daemon (the expectedApiProfile contract): a send whose
        // expected profile isn't the stored one is refused before anything
        // runs; an accepted one stores the profile it switched to (Default as
        // no stamp).
        const sent = typeof init?.body === "string" ? (JSON.parse(init.body) as { apiProfile?: string; expectedApiProfile?: string }) : {};
        const stored = (JSON.parse(state.metadata) as { apiProfileId?: string }).apiProfileId ?? "default";
        if (sent.expectedApiProfile && sent.expectedApiProfile !== stored) {
          return json(409, { error: "This chat's API profile changed.", code: "api_profile_changed", currentApiProfile: stored });
        }
        if (sent.apiProfile) {
          const meta = JSON.parse(state.metadata) as Record<string, unknown>;
          if (sent.apiProfile === "default") delete meta.apiProfileId;
          else meta.apiProfileId = sent.apiProfile;
          state.metadata = JSON.stringify(meta);
        }
        return {
          ok: true,
          status: 200,
          body: new ReadableStream({
            start(controller) {
              endMessageStream = () => controller.close();
            },
          }),
          json: async () => ({}),
        };
      }
      if (url === "/api/chats/original/fork" && method === "POST") return json(200, { id: "forked", folder: "/tmp", metadata: "{}" });
      return json(200, {});
    }),
  );
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const tree = () => (
  <MemoryRouter initialEntries={["/chat/original"]}>
    <Routes>
      <Route path="/chat/:id" element={<Chat />} />
    </Routes>
  </MemoryRouter>
);

async function open() {
  const view = render(tree());
  await screen.findByText("first answer");
  return view;
}

/** Stage a switch to HIPAA from the composer's Model menu. */
async function stageHipaa() {
  fireEvent.click(await screen.findByRole("button", { name: /^menu Model/ }));
  fireEvent.change(await screen.findByLabelText("API profile"), { target: { value: "prof_hipaa" } });
  await screen.findByTestId("api-profile-chip");
}

const type = (value: string) => fireEvent.change(screen.getByLabelText("Composer") as HTMLTextAreaElement, { target: { value } });

describe("a staged profile switch", () => {
  it("rides on a normal send, and the header and menu say so", async () => {
    await open();
    await stageHipaa();
    expect(screen.getByTestId("api-profile-chip").textContent).toContain("HIPAA");
    expect(screen.getByRole("button", { name: /^menu Model/ }).title).toMatch(/Switch to the HIPAA API profile pending/);
    type("PHI-1");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "send" }));
    });
    await waitFor(() => expect(posts("/api/chats/original/message")).toHaveLength(1));
    expect(posts("/api/chats/original/message")[0]).toMatchObject({ prompt: "PHI-1", apiProfile: "prof_hipaa" });
  });

  it("is whose models the Model menu lists; before it, the chat's own profile's, not the active one's", async () => {
    const asked = () =>
      vi
        .mocked(fetch)
        .mock.calls.map(([url]) => String(url))
        .filter((url) => url.startsWith("/api/openrouter/models"));
    const { fetchApiProfiles } = await import("../api");
    vi.mocked(fetchApiProfiles).mockResolvedValueOnce({
      listing: {
        ...LISTING,
        profiles: { ...LISTING.profiles, "claude-code": LISTING.profiles["claude-code"].map((p) => ({ ...p, usesOpenRouter: true })) },
        active: { ...LISTING.active, "claude-code": "prof_hipaa" },
      },
    });
    await open();
    fireEvent.click(await screen.findByRole("button", { name: /^menu Model/ }));
    await waitFor(() => expect(asked()).toEqual(["/api/openrouter/models?provider=claude-code&apiProfile=default"]));
    fireEvent.change(await screen.findByLabelText("API profile"), { target: { value: "prof_hipaa" } });
    await waitFor(() => expect(asked().at(-1)).toBe("/api/openrouter/models?provider=claude-code&apiProfile=prof_hipaa"));
  });

  describe("model lists", () => {
    const asked = () =>
      vi
        .mocked(fetch)
        .mock.calls.map(([url]) => String(url))
        .filter((url) => /^\/api\/(openrouter|pi)\/models/.test(url));
    const routed = {
      ...LISTING,
      profiles: { ...LISTING.profiles, "claude-code": LISTING.profiles["claude-code"].map((p) => ({ ...p, usesOpenRouter: true })) },
    };
    const quote = () =>
      act(async () => {
        addQuote("original", { id: "q1", messageIndex: 1, timestamp: A1, role: "assistant", text: "first" });
      });

    it("the composer lists nothing until the chat has loaded and its profile is known", async () => {
      const api = await import("../api");
      state.metadata = JSON.stringify({ apiProfileId: "prof_hipaa" });
      vi.mocked(api.fetchApiProfiles).mockResolvedValueOnce({ listing: routed });
      let load!: () => void;
      const real = vi.mocked(api.getChat).getMockImplementation()!;
      vi.mocked(api.getChat).mockImplementation(async (...args) => {
        await new Promise<void>((r) => (load = r));
        return real(...args);
      });
      try {
        render(tree());
        fireEvent.click(await screen.findByRole("button", { name: /^menu Model/ }));
        await act(async () => {});
        expect(asked()).toEqual([]);
        await act(async () => load());
        await waitFor(() => expect(asked()).toEqual(["/api/openrouter/models?provider=claude-code&apiProfile=prof_hipaa"]));
      } finally {
        vi.mocked(api.getChat).mockImplementation(real);
      }
    });

    /** `/system-info` says both engines' active profiles are native; run `body` with the profiles held until `release()`. */
    async function native(body: (release: () => Promise<void>) => Promise<void>) {
      const api = await import("../api");
      vi.mocked(api.getSystemInfo).mockResolvedValue({ models: [] } as unknown as Awaited<ReturnType<typeof api.getSystemInfo>>);
      let answer!: (v: Awaited<ReturnType<typeof api.fetchApiProfiles>>) => void;
      vi.mocked(api.fetchApiProfiles).mockReturnValueOnce(new Promise((r) => (answer = r)));
      try {
        await body(() => act(async () => answer({ listing: LISTING })));
      } finally {
        vi.mocked(api.getSystemInfo).mockResolvedValue({} as Awaited<ReturnType<typeof api.getSystemInfo>>);
      }
    }
    const named = (name: string) => screen.queryAllByRole("option", { name });

    it("the composer lists a native chat's models before the profiles answer, and typing goes on through it", () =>
      native(async (release) => {
        state.metadata = JSON.stringify({});
        await open();
        fireEvent.click(await screen.findByRole("button", { name: /^menu Model/ }));
        const input = document.getElementById("inlineClaudeModel") as HTMLInputElement;
        act(() => input.focus());
        await waitFor(() => expect(named("opus Opus")).toHaveLength(1));
        fireEvent.change(input, { target: { value: "claude-opus-5-" } });
        await release();
        expect(document.getElementById("inlineClaudeModel")).toBe(input);
        expect(document.activeElement).toBe(input);
        expect(input.value).toBe("claude-opus-5-");
      }));

    it("a chat on a named profile waits for them, whatever the active one runs on", () =>
      native(async () => {
        state.metadata = JSON.stringify({ apiProfileId: "prof_hipaa" });
        await open();
        fireEvent.click(await screen.findByRole("button", { name: /^menu Model/ }));
        act(() => (document.getElementById("inlineClaudeModel") as HTMLInputElement).focus());
        await act(async () => {});
        expect(screen.getByTestId("model-list-refresh").textContent).toMatch(/Loading…/);
        expect(named("opus Opus")).toEqual([]);
      }));

    it.each([
      ["Default", {}, 1],
      ["a named profile, so the target's must be picked", { apiProfileId: "prof_hipaa" }, 0],
    ])("an aside on another native engine, from a chat on %s, before the profiles answer", (_name, metadata, listed) =>
      native(async () => {
        state.metadata = JSON.stringify(metadata);
        await open();
        await quote();
        fireEvent.change(await screen.findByLabelText("Aside harness"), { target: { value: "codex" } });
        act(() => screen.getByLabelText("Aside model").focus());
        await act(async () => {});
        expect(named("codex-own C")).toHaveLength(listed);
        expect(screen.getByTestId("model-list-refresh").textContent?.includes("Loading…")).toBe(listed === 0);
      }),
    );

    it("an aside on the chat's engine lists the chat's own profile's models", async () => {
      const api = await import("../api");
      state.metadata = JSON.stringify({ apiProfileId: "prof_hipaa" });
      vi.mocked(api.fetchApiProfiles).mockResolvedValueOnce({ listing: routed });
      await open();
      await quote();
      fireEvent.change(await screen.findByLabelText("Aside harness"), { target: { value: "claude-code" } });
      await waitFor(() => expect(asked()).toEqual(["/api/openrouter/models?provider=claude-code&apiProfile=prof_hipaa"]));
    });

    it("an aside and a hand-off list nothing of the target engine while the profiles load", async () => {
      const api = await import("../api");
      vi.mocked(api.fetchApiProfiles).mockReturnValueOnce(new Promise(() => {}));
      await open();
      await quote();
      fireEvent.change(await screen.findByLabelText("Aside harness"), { target: { value: "pi" } });
      fireEvent.click(screen.getAllByTitle("Fork conversation from here")[0]!);
      fireEvent.click(screen.getByText("pi", { selector: "button" }));
      await screen.findByRole("dialog");
      await act(async () => {});
      expect(asked()).toEqual([]);
    });

    it("with an older daemon's listing, an aside and a hand-off take the routing from /system-info", async () => {
      const api = await import("../api");
      vi.mocked(api.getSystemInfo).mockResolvedValue({ claudeCodeUseOpenRouter: true, codexUseOpenRouter: true } as Awaited<
        ReturnType<typeof api.getSystemInfo>
      >);
      try {
        await open();
        await quote();
        fireEvent.change(await screen.findByLabelText("Aside harness"), { target: { value: "claude-code" } });
        await waitFor(() => expect(asked()).toEqual(["/api/openrouter/models?provider=claude-code&apiProfile=default"]));
        fireEvent.click(screen.getAllByTitle("Fork conversation from here")[0]!);
        fireEvent.click(screen.getByText("Codex", { selector: "button" }));
        await screen.findByRole("dialog");
        await waitFor(() => expect(asked()).toContain("/api/openrouter/models?provider=codex&apiProfile=prof_cx"));
      } finally {
        vi.mocked(api.getSystemInfo).mockResolvedValue({} as Awaited<ReturnType<typeof api.getSystemInfo>>);
      }
    });
  });

  it("is what voice uses: the staged engine and profile, not the chat id", async () => {
    await open();
    // An existing chat: by id, with the profile this tab shows as the guard.
    await waitFor(() => expect(state.voiceScope).toEqual({ chatId: "original", expectedApiProfile: "default" }));
    await stageHipaa();
    await waitFor(() => expect(state.voiceScope).toEqual({ provider: "claude-code", apiProfile: "prof_hipaa" }));
  });

  it("blocks Enqueue Send (Alt+Enter hold) with a reason, and nothing is held", async () => {
    // The reviewer's repro: staged on an idle chat, then another tab starts a run.
    const view = await open();
    await stageHipaa();
    state.running = true;
    view.rerender(tree());
    await screen.findByRole("button", { name: "enqueue send" });
    const hold = screen.getByRole("button", { name: "enqueue send" }) as HTMLButtonElement;
    expect(hold.disabled).toBe(true);
    expect(hold.title).toMatch(/switch to the HIPAA API profile is staged/i);
    // Its shortcut opens the menu with that reason, rather than falling back to a plain send.
    expect(hold.dataset.whenUnavailable).toBe("menu");
    type("PHI-3");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "enqueue shortcut" }));
    });
    expect(posts("/api/chats/original/held")).toEqual([]);
    expect(await screen.findByText(/switch to the HIPAA API profile is staged/i)).toBeTruthy();
  });

  it("blocks a same-engine aside from the composer, and nothing is forked", async () => {
    await open();
    await stageHipaa();
    const aside = screen.getByRole("button", { name: "aside send" }) as HTMLButtonElement;
    expect(aside.disabled).toBe(true);
    type("PHI-4");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "aside shortcut" }));
    });
    expect(posts("/api/chats/original/fork")).toEqual([]);
  });

  it.each(["Rerun from here", "Continue from here", "Fork here"])("blocks %s, saying why", async (label) => {
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    await open();
    await stageHipaa();
    fireEvent.click(screen.getAllByTitle("Fork conversation from here")[0]!);
    fireEvent.click(screen.getByText(label));
    expect(alert).toHaveBeenCalledWith(expect.stringMatching(/switch to the HIPAA API profile is staged/i));
    expect(posts("/api/chats/original/fork")).toEqual([]);
    expect(vi.mocked(fetch).mock.calls.some(([url]) => /\/(rerun|continue-from)/.test(String(url)))).toBe(false);
  });
});

describe("every send names the profile it was shown (expectedApiProfile), and switches only when staged", () => {
  it("a plain send carries the profile shown as a guard, and no switch", async () => {
    await open();
    type("hello");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "send" }));
    });
    await waitFor(() => expect(posts("/api/chats/original/message")).toHaveLength(1));
    const body = posts("/api/chats/original/message")[0];
    expect(body).toMatchObject({ prompt: "hello", expectedApiProfile: "default" });
    expect(body).not.toHaveProperty("apiProfile");
  });

  it("the round-2 sequence: HIPAA → switch to Regular → run stopped elsewhere → back to HIPAA sends on HIPAA", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const { getChat } = await import("../api");
    state.metadata = JSON.stringify({ apiProfileId: "prof_hipaa" });
    const view = await open();
    fireEvent.click(await screen.findByRole("button", { name: /^menu Model/ }));
    fireEvent.change(await screen.findByLabelText("API profile"), { target: { value: "default" } });
    expect(screen.getByTestId("api-profile-chip").textContent).toContain("Regular");
    const readsBefore = vi.mocked(getChat).mock.calls.length;
    type("REG-11");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "send" }));
    });
    await waitFor(() => expect(posts("/api/chats/original/message")).toHaveLength(1));
    expect(posts("/api/chats/original/message")[0]).toMatchObject({ prompt: "REG-11", apiProfile: "default", expectedApiProfile: "prof_hipaa" });
    // Accepted: applied at once, and re-read from the server.
    await waitFor(() => expect(screen.queryByTestId("api-profile-chip")).toBeNull());
    expect(screen.getByRole("button", { name: "enqueue send" })).toHaveProperty("disabled", false);
    expect(vi.mocked(getChat).mock.calls.length).toBeGreaterThan(readsBefore);
    const readsDuring = vi.mocked(getChat).mock.calls.length;
    await act(async () => {
      endMessageStream!();
    });
    await waitFor(() => expect(vi.mocked(getChat).mock.calls.length).toBeGreaterThan(readsDuring));
    view.rerender(tree());
    fireEvent.click(screen.getByRole("button", { name: /^menu Model/ }));
    fireEvent.change(await screen.findByLabelText("API profile"), { target: { value: "prof_hipaa" } });
    expect(screen.getByTestId("api-profile-chip").textContent).toContain("HIPAA");
    type("PHI-12");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "send" }));
    });
    await waitFor(() => expect(posts("/api/chats/original/message")).toHaveLength(2));
    expect(posts("/api/chats/original/message")[1]).toMatchObject({ prompt: "PHI-12", apiProfile: "prof_hipaa", expectedApiProfile: "default" });
  });

  it("round 3, the reconnect case: a tab that missed a switch made elsewhere never switches the chat back — refused, told, draft kept", async () => {
    const { getChat } = await import("../api");
    // Tab opens on a Regular chat…
    await open();
    expect(screen.queryByTestId("api-profile-chip")).toBeNull();
    // …loses its connection; another device switches the chat to HIPAA.
    state.metadata = JSON.stringify({ apiProfileId: "prof_hipaa" });
    const readsBefore = vi.mocked(getChat).mock.calls.length;
    type("REG-52");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "send" }));
    });
    await waitFor(() => expect(posts("/api/chats/original/message")).toHaveLength(1));
    const body = posts("/api/chats/original/message")[0];
    // What it was shown, as a guard — never a switch.
    expect(body).toMatchObject({ prompt: "REG-52", expectedApiProfile: "default" });
    expect(body).not.toHaveProperty("apiProfile");
    // Refused: still HIPAA on the server; the tab says so, shows it, keeps the draft.
    expect(JSON.parse(state.metadata)).toEqual({ apiProfileId: "prof_hipaa" });
    expect((await screen.findByTestId("composer-notice")).textContent).toMatch(/switched to the HIPAA API profile elsewhere/);
    await waitFor(() => expect((screen.getByLabelText("Composer") as HTMLTextAreaElement).value).toBe("REG-52"));
    expect(vi.mocked(getChat).mock.calls.length).toBeGreaterThan(readsBefore);
    await waitFor(() => expect(screen.getByTestId("api-profile-chip").textContent).toContain("HIPAA"));
    // A deliberate fresh send now goes on what it shows, and the notice clears.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "send" }));
    });
    await waitFor(() => expect(posts("/api/chats/original/message")).toHaveLength(2));
    expect(posts("/api/chats/original/message")[1]).toMatchObject({ prompt: "REG-52", expectedApiProfile: "prof_hipaa" });
    await waitFor(() => expect(screen.queryByTestId("composer-notice")).toBeNull());
  });

  it("a fork or hand-off carries the guard too, and a refusal is explained and re-reads the chat", async () => {
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    await open();
    replies["POST /api/chats/original/fork"] = [{ status: 409, body: { error: "changed", code: "api_profile_changed", currentApiProfile: "prof_hipaa" } }];
    fireEvent.click(screen.getAllByTitle("Fork conversation from here")[0]!);
    await act(async () => {
      fireEvent.click(screen.getByText("Fork here"));
    });
    await waitFor(() => expect(posts("/api/chats/original/fork")).toHaveLength(1));
    expect(posts("/api/chats/original/fork")[0]).toMatchObject({ expectedApiProfile: "default" });
    await waitFor(() => expect(alert).toHaveBeenCalledWith(expect.stringMatching(/switched to the HIPAA API profile elsewhere/)));
  });
});

describe("another device's run (round 4)", () => {
  it("the reviewer's two-device case: B switches the chat and starts a run; this tab re-reads at the start, so a hold goes on what it shows", async () => {
    const { getChat } = await import("../api");
    state.metadata = JSON.stringify({ apiProfileId: "prof_hipaa" });
    const view = await open();
    expect(screen.getByTestId("api-profile-chip").textContent).toBe("HIPAA");
    // Device B moves the chat to Regular (Default), then its run starts.
    state.metadata = "{}";
    const readsBefore = vi.mocked(getChat).mock.calls.length;
    state.running = true;
    view.rerender(tree());
    // Re-read at the run's start: the header now says what the chat is on.
    await waitFor(() => expect(vi.mocked(getChat).mock.calls.length).toBeGreaterThan(readsBefore));
    await waitFor(() => expect(screen.queryByTestId("api-profile-chip")).toBeNull());
    replies["POST /api/chats/original/held"] = [{ status: 200, body: { heldMessage: { id: "h1" }, heldMessages: [] } }];
    type("PHI-72");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "enqueue send" }));
    });
    await waitFor(() => expect(posts("/api/chats/original/held")).toHaveLength(1));
    expect(posts("/api/chats/original/held")[0]).toMatchObject({ text: "PHI-72", expectedApiProfile: "default" });
  });

  it("back-to-back runs with no idle moment this tab saw (its own stopped run, then B's): the new run still re-reads", async () => {
    const { getChat } = await import("../api");
    state.metadata = JSON.stringify({ apiProfileId: "prof_hipaa" });
    state.running = true;
    const view = await open();
    expect(screen.getByTestId("api-profile-chip").textContent).toBe("HIPAA");
    state.metadata = "{}";
    const readsBefore = vi.mocked(getChat).mock.calls.length;
    state.startedAt = 2;
    view.rerender(tree());
    await waitFor(() => expect(vi.mocked(getChat).mock.calls.length).toBeGreaterThan(readsBefore));
    await waitFor(() => expect(screen.queryByTestId("api-profile-chip")).toBeNull());
  });

  it("a hold from a tab that still shows the old profile is refused (409 api_profile_changed): nothing held, told why, draft kept", async () => {
    const { getChat } = await import("../api");
    state.metadata = JSON.stringify({ apiProfileId: "prof_hipaa" });
    const view = await open();
    state.running = true;
    view.rerender(tree());
    await screen.findByRole("button", { name: "enqueue send" });
    // B's switch lands after this tab's last read.
    state.metadata = "{}";
    replies["POST /api/chats/original/held"] = [{ status: 409, body: { error: "changed", code: "api_profile_changed", currentApiProfile: "default" } }];
    const readsBefore = vi.mocked(getChat).mock.calls.length;
    type("PHI-73");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "enqueue send" }));
    });
    await waitFor(() => expect(posts("/api/chats/original/held")).toHaveLength(1));
    expect(posts("/api/chats/original/held")[0]).toMatchObject({ text: "PHI-73", expectedApiProfile: "prof_hipaa" });
    expect(await screen.findByText(/switched to the Regular API profile elsewhere/)).toBeTruthy();
    expect((screen.getByLabelText("Composer") as HTMLTextAreaElement).value).toBe("PHI-73");
    await waitFor(() => expect(vi.mocked(getChat).mock.calls.length).toBeGreaterThan(readsBefore));
  });

  it("a voice or read-aloud refusal elsewhere on the page re-reads the chat", async () => {
    const { getChat } = await import("../api");
    await open();
    const readsBefore = vi.mocked(getChat).mock.calls.length;
    act(() => {
      window.dispatchEvent(new CustomEvent("callboard:api-profile-changed", { detail: { chatId: "original" } }));
    });
    await waitFor(() => expect(vi.mocked(getChat).mock.calls.length).toBeGreaterThan(readsBefore));
  });
});

describe("held messages held back for a profile change (#699 resume)", () => {
  const blocked = (id: string, text: string) => ({
    id,
    chatId: "original",
    text,
    createdAt: "",
    state: "failed",
    apiProfileAtHold: "prof_hipaa",
    blockedReason: "api_profile_changed",
    currentApiProfile: "default",
  });
  const CONTAINED = {
    ...LISTING,
    profiles: {
      ...LISTING.profiles,
      "claude-code": [
        { id: "default", name: "Regular", contentPolicy: "open" },
        { id: "prof_hipaa", name: "HIPAA", openRouterProfileId: "none", contentPolicy: "contained", allowedHandoffProfiles: [] },
      ],
    },
  };

  it("Resend all, from a contained profile: the stronger confirm; accepted, resume with acceptApiProfile = the profile shown", async () => {
    const api = await import("../api");
    vi.mocked(api.fetchApiProfiles).mockImplementation(async () => ({ listing: CONTAINED as typeof LISTING }));
    try {
      state.held = [blocked("h1", "PHI-1"), blocked("h2", "PHI-2")];
      const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
      await open();
      const resendAll = await screen.findByRole("button", { name: "Resend all on Regular" });
      fireEvent.click(resendAll);
      expect(confirm).toHaveBeenCalledWith(
        "HIPAA is a contained profile. Resending 2 held messages on Regular sends them, with this chat's history, outside HIPAA. Continue?",
      );
      expect(posts("/api/chats/original/held/resume")).toEqual([]);
      confirm.mockReturnValue(true);
      replies["POST /api/chats/original/held/resume"] = [{ status: 200, body: { resumed: 2, blocked: 0, started: true, heldMessages: [] } }];
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Resend all on Regular" }));
      });
      await waitFor(() => expect(posts("/api/chats/original/held/resume")).toEqual([{ acceptApiProfile: "default" }]));
      await waitFor(() => expect(screen.queryByRole("button", { name: "Resend all on Regular" })).toBeNull());
    } finally {
      vi.mocked(api.fetchApiProfiles).mockImplementation(async () => ({ listing: LISTING }));
    }
  });

  it("from an open profile: a plain confirm naming where they were held; a stale view is refused (409) and explained", async () => {
    const { getChat } = await import("../api");
    state.held = [blocked("h1", "PHI-1"), blocked("h2", "PHI-2")];
    vi.spyOn(window, "confirm").mockImplementation((text) => {
      expect(text).toBe("Resend 2 held messages on the Regular API profile? They were held on HIPAA.");
      return true;
    });
    await open();
    replies["POST /api/chats/original/held/resume"] = [
      { status: 409, body: { error: "changed", code: "api_profile_changed", currentApiProfile: "prof_hipaa" } },
    ];
    const readsBefore = vi.mocked(getChat).mock.calls.length;
    await act(async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Resend all on Regular" }));
    });
    expect(await screen.findByText(/switched to the HIPAA API profile elsewhere, so nothing was resent/)).toBeTruthy();
    await waitFor(() => expect(vi.mocked(getChat).mock.calls.length).toBeGreaterThan(readsBefore));
  });

  it("one message's Resend, held on a contained profile: the same contained confirm (count 1); declining takes back and sends nothing", async () => {
    const api = await import("../api");
    vi.mocked(api.fetchApiProfiles).mockImplementation(async () => ({ listing: CONTAINED as typeof LISTING }));
    try {
      state.held = [blocked("h1", "PHI-1")];
      const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
      await open();
      fireEvent.click(await screen.findByRole("button", { name: "Resend on Regular" }));
      expect(confirm).toHaveBeenCalledWith(
        "HIPAA is a contained profile. Resending 1 held message on Regular sends it, with this chat's history, outside HIPAA. Continue?",
      );
      expect(posts("/api/chats/original/held/h1/take")).toEqual([]);
      expect(posts("/api/chats/original/message")).toEqual([]);
      // Accepted: taken back and sent, on the profile shown.
      confirm.mockReturnValue(true);
      replies["POST /api/chats/original/held/h1/take"] = [{ status: 200, body: { heldMessage: blocked("h1", "PHI-1") } }];
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Resend on Regular" }));
      });
      await waitFor(() => expect(posts("/api/chats/original/message")).toHaveLength(1));
      expect(posts("/api/chats/original/message")[0]).toMatchObject({ prompt: "PHI-1", expectedApiProfile: "default" });
    } finally {
      vi.mocked(api.fetchApiProfiles).mockImplementation(async () => ({ listing: LISTING }));
    }
  });

  it("one message's Resend, held on an open named profile: the plain confirm, as Resend all", async () => {
    state.held = [blocked("h1", "PHI-1")];
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await open();
    fireEvent.click(await screen.findByRole("button", { name: "Resend on Regular" }));
    expect(confirm).toHaveBeenCalledWith("Resend 1 held message on the Regular API profile? It was held on HIPAA.");
    expect(posts("/api/chats/original/held/h1/take")).toEqual([]);
  });

  it("the Resend label names the chat's current profile (what the send uses), not the one at block time", async () => {
    // Held back when the chat went to Default; the chat has since moved back to HIPAA.
    state.metadata = JSON.stringify({ apiProfileId: "prof_hipaa" });
    state.held = [blocked("h1", "PHI-1")];
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    await open();
    expect(await screen.findByRole("button", { name: "Resend on HIPAA" })).toBeTruthy();
    // The line still says what happened.
    expect(screen.getByText(/switched to the Regular API profile after you held it/)).toBeTruthy();
    // Back on the profile it was held on: nothing to confirm.
    replies["POST /api/chats/original/held/h1/take"] = [{ status: 200, body: { heldMessage: blocked("h1", "PHI-1") } }];
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Resend on HIPAA" }));
    });
    await waitFor(() => expect(posts("/api/chats/original/message")).toHaveLength(1));
    expect(confirm).not.toHaveBeenCalled();
  });

  it("a plain Resume says how many stayed held for the profile change", async () => {
    state.held = [blocked("h1", "PHI-1"), { id: "h3", chatId: "original", text: "paused one", createdAt: "", state: "paused" }];
    await open();
    replies["POST /api/chats/original/held/resume"] = [
      { status: 200, body: { resumed: 1, blocked: 1, started: false, heldMessages: [blocked("h1", "PHI-1")] } },
    ];
    await act(async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Resume queue" }));
    });
    expect(await screen.findByText(/1 message stayed held — the chat's API profile changed since it was held/)).toBeTruthy();
  });
});

describe("leaving a named profile", () => {
  it("asks first, naming how much history goes where; declining stages nothing", async () => {
    state.metadata = JSON.stringify({ apiProfileId: "prof_hipaa" });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await open();
    fireEvent.click(await screen.findByRole("button", { name: /^menu Model/ }));
    fireEvent.change(await screen.findByLabelText("API profile"), { target: { value: "default" } });
    expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/This chat's history \(2 messages\) will be sent to the Regular API profile/));
    expect(screen.getByTestId("api-profile-chip").textContent).toBe("HIPAA");
    confirm.mockReturnValue(true);
    fireEvent.change(screen.getByLabelText("API profile"), { target: { value: "default" } });
    await waitFor(() => expect(screen.getByTestId("api-profile-chip").textContent).toContain("→ Regular"));
  });

  it("entering one from Default doesn't ask", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await open();
    await stageHipaa();
    expect(confirm).not.toHaveBeenCalled();
  });
});

describe("a staged switch and runs started elsewhere", () => {
  it("survives the end of a run another tab started: it is still what the next message uses", async () => {
    const view = await open();
    await stageHipaa();
    state.running = true;
    view.rerender(tree());
    await waitFor(() => expect(pushFrame).not.toBeNull());
    await act(async () => {
      pushFrame!({ type: "message_complete" });
    });
    state.running = false;
    view.rerender(tree());
    expect(screen.getByTestId("api-profile-chip").textContent).toContain("HIPAA");
    type("PHI-7");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "send" }));
    });
    await waitFor(() => expect(posts("/api/chats/original/message")).toHaveLength(1));
    expect(posts("/api/chats/original/message")[0]).toMatchObject({ apiProfile: "prof_hipaa" });
  });
});

describe("a hand-off to another engine", () => {
  it("shows and sends that engine's profile (its active one by default)", async () => {
    await open();
    fireEvent.click(screen.getAllByTitle("Fork conversation from here")[0]!);
    fireEvent.click(screen.getByText("Codex"));
    const picker = (await screen.findByLabelText("Codex API profile")) as HTMLSelectElement;
    expect(picker.value).toBe("prof_cx");
    fireEvent.change(picker, { target: { value: "default" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Continue in Codex on Default" }));
    });
    await waitFor(() => expect(posts("/api/chats/original/fork")).toHaveLength(1));
    expect(posts("/api/chats/original/fork")[0]).toMatchObject({ provider: "codex", apiProfile: "default" });
  });

  it("from a chat on a named profile: the confirm names it and needs an explicit pick, even for an engine with only Default", async () => {
    state.metadata = JSON.stringify({ apiProfileId: "prof_hipaa" });
    await open();
    fireEvent.click(screen.getAllByTitle("Fork conversation from here")[0]!);
    fireEvent.click(screen.getByText("pi"));
    expect(await screen.findByText(/This chat runs on the HIPAA API profile\. Choose which pi profile its history goes to\./)).toBeTruthy();
    const picker = screen.getByLabelText("pi API profile") as HTMLSelectElement;
    expect(picker.value).toBe("");
    const confirm = screen.getByRole("button", { name: "Continue in pi" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.click(confirm);
    expect(posts("/api/chats/original/fork")).toEqual([]);
    fireEvent.change(picker, { target: { value: "default" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Continue in pi on Default" }));
    });
    await waitFor(() => expect(posts("/api/chats/original/fork")).toHaveLength(1));
    expect(posts("/api/chats/original/fork")[0]).toMatchObject({ provider: "pi", apiProfile: "default" });
  });

  it("from a chat with a switch to a named profile staged, the hand-off needs a pick too", async () => {
    await open();
    await stageHipaa();
    fireEvent.click(screen.getAllByTitle("Fork conversation from here")[0]!);
    fireEvent.click(screen.getByText("Codex"));
    const picker = (await screen.findByLabelText("Codex API profile")) as HTMLSelectElement;
    expect(picker.value).toBe("");
    expect((screen.getByRole("button", { name: "Continue in Codex" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("a chat on a deleted profile", () => {
  it("cannot send until a profile is picked, and says so", async () => {
    state.metadata = JSON.stringify({ apiProfileId: "prof_gone" });
    await open();
    expect(await screen.findByRole("note")).toHaveProperty("textContent", expect.stringMatching(/API profile was deleted/));
    expect(screen.getByTestId("api-profile-chip").textContent).toContain("Profile deleted");
    type("PHI-5");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "send" }));
    });
    expect(posts("/api/chats/original/message")).toEqual([]);
    // Picking a live profile lets it send, on that profile.
    fireEvent.click(screen.getByRole("button", { name: /^menu Model/ }));
    fireEvent.change(await screen.findByLabelText("API profile"), { target: { value: "default" } });
    await waitFor(() => expect(screen.queryByRole("note")).toBeNull());
    type("PHI-5");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "send" }));
    });
    await waitFor(() => expect(posts("/api/chats/original/message")).toHaveLength(1));
    expect(posts("/api/chats/original/message")[0]).toMatchObject({ apiProfile: "default" });
  });

  it("a refusal the server explains is shown as it said it, and the message goes back in the composer", async () => {
    await open();
    replies["POST /api/chats/original/message"] = [
      { status: 409, body: { error: "This chat's Claude Code API profile no longer exists (it was deleted).", code: "api_profile_missing" } },
    ];
    type("PHI-6");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "send" }));
    });
    expect(await screen.findByText(/API profile no longer exists/)).toBeTruthy();
    expect(screen.queryByText("Network error occurred")).toBeNull();
    await waitFor(() => expect((screen.getByLabelText("Composer") as HTMLTextAreaElement).value).toBe("PHI-6"));
  });
});

describe("a chat on a contained profile — containment limits agents, not the user", () => {
  const CONTAINED = {
    ...LISTING,
    profiles: {
      ...LISTING.profiles,
      "claude-code": [
        { id: "default", name: "Regular", contentPolicy: "open" },
        {
          id: "prof_hipaa",
          name: "HIPAA",
          openRouterProfileId: "none",
          contentPolicy: "contained",
          allowedHandoffProfiles: [{ provider: "codex", id: "prof_cx" }],
        },
      ],
    },
  };
  const STRONG = /^HIPAA is a contained profile\. Moving this chat's history \(\d+ messages?\) to (.+) sends it outside HIPAA\. Continue\?$/;
  beforeEach(async () => {
    const api = await import("../api");
    vi.mocked(api.fetchApiProfiles).mockImplementation(async () => ({ listing: CONTAINED as typeof LISTING }));
    state.metadata = JSON.stringify({ apiProfileId: "prof_hipaa" });
  });
  afterEach(async () => {
    const api = await import("../api");
    vi.mocked(api.fetchApiProfiles).mockImplementation(async () => ({ listing: LISTING }));
  });

  it("the composer's switch lists every profile; leaving the contained one asks the stronger confirm, and declining stages nothing", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await open();
    fireEvent.click(await screen.findByRole("button", { name: /^menu Model/ }));
    const picker = (await screen.findByLabelText("API profile")) as HTMLSelectElement;
    expect([...picker.options].map((o) => o.value)).toEqual(["default", "prof_hipaa"]);
    fireEvent.change(picker, { target: { value: "default" } });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0][0]).toMatch(STRONG);
    expect(confirm.mock.calls[0][0]).toContain("to Regular sends it outside HIPAA");
    expect(screen.getByTestId("api-profile-chip").textContent).toBe("HIPAA");
    confirm.mockReturnValue(true);
    fireEvent.change(screen.getByLabelText("API profile"), { target: { value: "default" } });
    await waitFor(() => expect(screen.getByTestId("api-profile-chip").textContent).toContain("→ Regular"));
  });

  it("a hand-off lists every profile; to one it doesn't allow, the stronger confirm — declining forks nothing and keeps the dialog", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await open();
    fireEvent.click(screen.getAllByTitle("Fork conversation from here")[0]!);
    fireEvent.click(screen.getByText("Codex"));
    const picker = (await screen.findByLabelText("Codex API profile")) as HTMLSelectElement;
    expect([...picker.options].filter((o) => !o.disabled).map((o) => o.value)).toEqual(["default", "prof_cx"]);
    fireEvent.change(picker, { target: { value: "default" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Continue in Codex on Default" }));
    });
    // Names the engine, and counts only the history the fork carries (up to the picked message).
    expect(confirm.mock.calls[0][0]).toBe(
      "HIPAA is a contained profile. Moving this chat's history (1 message) to Codex · Default sends it outside HIPAA. Continue?",
    );
    expect(posts("/api/chats/original/fork")).toEqual([]);
    expect(screen.getByRole("dialog")).toBeTruthy();
    confirm.mockReturnValue(true);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Continue in Codex on Default" }));
    });
    await waitFor(() => expect(posts("/api/chats/original/fork")).toHaveLength(1));
    expect(posts("/api/chats/original/fork")[0]).toMatchObject({ provider: "codex", apiProfile: "default" });
  });

  it("a hand-off to a profile it allows doesn't ask", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await open();
    fireEvent.click(screen.getAllByTitle("Fork conversation from here")[0]!);
    fireEvent.click(screen.getByText("Codex"));
    fireEvent.change(await screen.findByLabelText("Codex API profile"), { target: { value: "prof_cx" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Continue in Codex on Codex HIPAA" }));
    });
    await waitFor(() => expect(posts("/api/chats/original/fork")).toHaveLength(1));
    expect(confirm).not.toHaveBeenCalled();
  });

  it("an aside on another engine, to a profile it doesn't allow, asks the stronger confirm; declining sends nothing", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await open();
    act(() => {
      addQuote("original", { id: "q1", messageIndex: 1, timestamp: A1, role: "assistant", text: "first" });
    });
    fireEvent.change(await screen.findByLabelText("Aside harness"), { target: { value: "codex" } });
    fireEvent.change(await screen.findByLabelText("Aside API profile"), { target: { value: "default" } });
    type("what about this?");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Ask as aside/ }));
    });
    expect(confirm.mock.calls[0][0]).toMatch(STRONG);
    expect(posts("/api/chats/original/fork")).toEqual([]);
    confirm.mockReturnValue(true);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Ask as aside/ }));
    });
    await waitFor(() => expect(posts("/api/chats/original/fork")).toHaveLength(1));
    expect(posts("/api/chats/original/fork")[0]).toMatchObject({ kind: "aside", provider: "codex", apiProfile: "default" });
  });

  it("content that came from a contained profile (#699's contentOrigin) asks too, even on an open one now", async () => {
    state.metadata = JSON.stringify({ contentOrigin: { provider: "claude-code", id: "prof_hipaa" } });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await open();
    fireEvent.click(screen.getAllByTitle("Fork conversation from here")[0]!);
    fireEvent.click(screen.getByText("pi"));
    await act(async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Continue in pi on Default" }));
    });
    expect(confirm.mock.calls[0]?.[0]).toMatch(/^HIPAA is a contained profile\./);
    expect(posts("/api/chats/original/fork")).toEqual([]);
  });

  it("a fork the daemon refuses as contained (an agent-side refusal surfacing here) is explained as such", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    await open();
    replies["POST /api/chats/original/fork"] = [{ status: 409, body: { error: "contained", code: "api_profile_contained" } }];
    fireEvent.click(screen.getAllByTitle("Fork conversation from here")[0]!);
    fireEvent.click(screen.getByText("Codex"));
    fireEvent.change(await screen.findByLabelText("Codex API profile"), { target: { value: "prof_cx" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Continue in Codex on Codex HIPAA" }));
    });
    await waitFor(() => expect(alert).toHaveBeenCalledWith(expect.stringMatching(/keeps its content contained/)));
  });
});
