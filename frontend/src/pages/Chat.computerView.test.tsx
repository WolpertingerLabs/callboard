import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryRouter } from "../testing/router";
import { Route, Routes, useNavigate } from "react-router";
import Chat from "./Chat";
import { computerUseClient as client } from "../api/computerUse";
import { stopChat, getPending, respondToChat, type PendingAction } from "../api";

const fixture = vi.hoisted(() => ({ native: false, active: { type: "web" }, metadataVersion: 0 }));
vi.mock("../api/computerUse", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/computerUse")>()),
  computerUseClient: { status: vi.fn(), open: vi.fn(), observe: vi.fn(), control: vi.fn(), action: vi.fn() },
}));
vi.mock("../api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api")>()),
  getChat: vi.fn(async (id: string) => ({
    id,
    title: "Computer test",
    folder: "/tmp",
    is_git_repo: true,
    metadata: fixture.native ? JSON.stringify({ nativeAgent: { parentThreadId: "parent", lifecycle: "running" } }) : "{}",
  })),
  getMessages: vi.fn(async () => []),
  getPending: vi.fn(async () => null),
  getActivity: vi.fn(async () => ({ activities: [], conditionWatch: null, awaitingChildren: 0 })),
  markAsRead: vi.fn(async () => ({})),
  getSlashCommandsAndPlugins: vi.fn(async () => ({ slashCommands: [], plugins: [] })),
  getSystemInfo: vi.fn(async () => ({})),
  getMcpTools: vi.fn(async () => ({ tools: [], servers: [] })),
  listKeywords: vi.fn(async () => ({ keywords: [] })),
  getNewChatInfo: vi.fn(async () => ({ folder: "/tmp", slash_commands: [], plugins: [] })),
  respondToChat: vi.fn(() => new Promise(() => {})),
  stopChat: vi.fn(async () => ({ stopped: true })),
}));
vi.mock("../contexts/SessionContext", () => ({ useIsSessionActive: () => fixture.active, useMetadataVersion: () => fixture.metadataVersion }));
vi.mock("../components/PromptInput", () => ({ default: ({ disabled }: { disabled: boolean }) => <textarea aria-label="Composer" disabled={disabled} /> }));
vi.mock("../components/GitDiffView", () => ({ default: () => <div>Git diff view</div> }));
vi.mock("../components/ChatDebugPanel", () => ({ default: () => <div>Debug view</div> }));
const mount = (path = "/chat/c1") =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/chat/new" element={<Chat />} />
        <Route path="/chat/:id" element={<Chat />} />
      </Routes>
    </MemoryRouter>,
  );
beforeEach(() => {
  fixture.native = false;
  vi.mocked(getPending).mockReset().mockResolvedValue(null);
  vi.mocked(respondToChat)
    .mockReset()
    .mockImplementation(() => new Promise(() => {}));
  Object.defineProperty(window, "innerWidth", { value: 1200, configurable: true });
  Element.prototype.scrollTo = vi.fn();
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      // The session reads active throughout, so the page attaches to its
      // stream: hold it open, as a live run's would be, until aborted. A
      // stream that failed at once would put the page in the reconnect loop.
      if (String(input).endsWith("/stream"))
        return new Promise((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError"))),
        );
      return { ok: true, json: async () => ({}) };
    }),
  );
  vi.mocked(client.status).mockResolvedValue({
    permission: "allow",
    capabilities: [],
    sessions: [{ id: "s1", kind: "native", controller: null, state: "awaiting_approval", generation: 0 }],
  });
  vi.mocked(client.control).mockResolvedValue({ id: "s1", state: "stopped" });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});
it.each([768, 900, 1024, 1200, 1920])(
  "separates desktop safety controls from navigation/actions at %s px; preserves view navigation and independent stops",
  async (width) => {
    Object.defineProperty(window, "innerWidth", { value: width, configurable: true });
    mount();
    const computer = await screen.findByRole("radio", { name: "Show computer control" });
    expect(computer.closest("header")).toBeTruthy();
    expect(computer.closest("header")!.parentElement!.classList.contains("chat-layout")).toBe(true);
    expect(computer.closest("header")!.style.display).toBe("");
    expect(screen.getByTitle("Stop generation").classList.contains("chat-header-generation-stop")).toBe(true);
    expect(within(screen.getByRole("radiogroup", { name: "View mode" })).getAllByRole("radio")).toHaveLength(4);
    expect(screen.queryByLabelText("Target")).toBeNull();
    expect(screen.queryByRole("button", { name: /▸ Browser/ })).toBeNull();
    await screen.findByText(/1 waiting/);
    const strip = screen.getByRole("button", { name: "Stop computer control" }).parentElement!;
    expect(strip.parentElement).toBe(computer.closest("header"));
    expect(strip.closest(".chat-header-actions")).toBeNull();
    expect(computer.closest(".chat-header-actions")).toBeTruthy();
    expect(strip.previousElementSibling).toBe(screen.getByTitle("Stop generation"));
    expect(screen.getAllByRole("button", { name: "Stop computer control" })).toHaveLength(1);
    expect(client.status).toHaveBeenCalledTimes(1);
    fireEvent.click(computer);
    expect(screen.getByLabelText("Target")).toBeTruthy();
    expect(screen.getByLabelText("Composer")).toBeTruthy();
    expect(screen.getByLabelText("Target").closest(".computer-use-panel")).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "Show git diff" }));
    expect(screen.getByText("Git diff view")).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "Show debug metrics" }));
    expect(screen.getByText("Debug view")).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "Show chat" }));
    expect(screen.queryByLabelText("Target")).toBeNull();
    expect(client.open).not.toHaveBeenCalled();
    expect(client.observe).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTitle("Stop generation"));
    await waitFor(() => expect(stopChat).toHaveBeenCalledWith("c1"));
    expect(client.control).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Stop computer control" }));
    await waitFor(() => expect(client.control).toHaveBeenCalledWith("c1", "s1", "stop", 0));
    expect(stopChat).toHaveBeenCalledTimes(1);
  },
);
it("uses the mobile secondary view bar, with status and emergency stop visible even while overflow is closed", async () => {
  Object.defineProperty(window, "innerWidth", { value: 390, configurable: true });
  mount();
  await screen.findByText(/1 waiting/);
  const strip = screen.getByRole("button", { name: "Stop computer control" }).parentElement!;
  expect(strip.previousElementSibling?.className).toBe("chat-header chat-header-mobile");
  expect(strip.parentElement?.className).toBe("chat-layout");
  expect(strip.className).toBe("computer-use-header");
  expect(screen.getAllByRole("button", { name: "Stop computer control" })).toHaveLength(1);
  expect(client.status).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("radiogroup")).toBeNull();
  expect(screen.getByRole("button", { name: "Stop computer control" }).closest("[hidden]")).toBeNull();
  fireEvent.click(screen.getByTitle("Show actions"));
  const computer = screen.getByRole("radio", { name: "Show computer control" });
  expect(computer.closest("header")).toBeNull();
  fireEvent.click(computer);
  expect(screen.getByLabelText("Target")).toBeTruthy();
  fireEvent.click(screen.getByTitle("Hide actions"));
  expect(screen.getByRole("button", { name: "Stop computer control" })).toBeTruthy();
  act(() => {
    Object.defineProperty(window, "innerWidth", { value: 1200 });
    window.dispatchEvent(new Event("resize"));
  });
  const desktopStop = screen.getByRole("button", { name: "Stop computer control" });
  expect(desktopStop.parentElement?.parentElement).toBe(screen.getByRole("radio", { name: "Show computer control" }).closest("header"));
  expect(screen.getAllByRole("button", { name: "Stop computer control" })).toHaveLength(1);
  // Resizing moves the presentation, not the chat-scoped controller.
  expect(client.status).toHaveBeenCalledTimes(1);
});
it.each(["native child", "new chat"])("does not offer computer controls or polling for %s", async (kind) => {
  fixture.native = kind === "native child";
  mount(kind === "new chat" ? "/chat/new?folder=/tmp" : "/chat/c1");
  await act(async () => {});
  expect(screen.queryByRole("radio", { name: "Show computer control" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Stop computer control" })).toBeNull();
  expect(client.status).not.toHaveBeenCalled();
  expect(client.open).not.toHaveBeenCalled();
  if (fixture.native) expect((screen.getByLabelText("Composer") as HTMLTextAreaElement).disabled).toBe(true);
});

it.each([390, 1200])("keeps unused chat clean at %s px while Computer view offers offline Stop discovery without enabling", async (width) => {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true });
  vi.mocked(client.status).mockRejectedValue(new Error("offline"));
  const { container } = mount();
  await act(async () => {});
  expect(container.querySelector(".computer-use-header")).toBeNull();
  if (width === 390) fireEvent.click(screen.getByTitle("Show actions"));
  fireEvent.click(await screen.findByRole("radio", { name: "Show computer control" }));
  const reads = vi.mocked(client.status).mock.calls.length;
  fireEvent.click(screen.getByRole("button", { name: "Stop computer control" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Stop computer control" }).hasAttribute("disabled")).toBe(false));
  expect(vi.mocked(client.status).mock.calls.length).toBeGreaterThan(reads);
  expect(screen.getAllByRole("alert").some((node) => node.textContent?.includes("Retry Stop"))).toBe(true);
  fireEvent.click(screen.getByRole("radio", { name: "Show chat" }));
  expect(screen.getByRole("button", { name: "Stop computer control" })).toBeTruthy();
  expect(screen.getByRole("alert").textContent).toContain("Retry Stop");
  vi.mocked(client.status).mockResolvedValue({ permission: "allow", capabilities: [], sessions: [] });
  fireEvent.click(screen.getByRole("button", { name: "Stop computer control" }));
  await waitFor(() => expect(container.querySelector(".computer-use-header")).toBeNull());
  expect(screen.queryByRole("alert")).toBeNull();
  expect(client.open).not.toHaveBeenCalled();
  expect(client.observe).not.toHaveBeenCalled();
  expect(client.control).not.toHaveBeenCalled();
  expect(client.action).not.toHaveBeenCalled();
});

it.each([390, 1200].flatMap((width) => (["checking", "deny", "ask", "allow"] as const).map((permission) => ({ width, permission }))))(
  "hides unused $permission strip at $width px without hiding Computer entry",
  async ({ width, permission }) => {
    Object.defineProperty(window, "innerWidth", { value: width, configurable: true });
    if (permission === "checking") vi.mocked(client.status).mockReturnValue(new Promise(() => {}));
    else vi.mocked(client.status).mockResolvedValue({ permission, capabilities: [], sessions: [] });
    const { container } = mount();
    await act(async () => {});
    expect(container.querySelector(".computer-use-header")).toBeNull();
    if (width === 390) fireEvent.click(screen.getByTitle("Show actions"));
    fireEvent.click(await screen.findByRole("radio", { name: "Show computer control" }));
    expect(screen.getByRole("button", { name: "Stop computer control" })).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "Show chat" }));
    expect(container.querySelector(".computer-use-header")).toBeNull();
    expect(client.open).not.toHaveBeenCalled();
    expect(client.observe).not.toHaveBeenCalled();
    expect(client.control).not.toHaveBeenCalled();
    expect(client.action).not.toHaveBeenCalled();
  },
);

it.each([390, 1200])("keeps pending unused Stop visible after switching to Chat at %s px, until empty discovery resolves", async (width) => {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true });
  vi.mocked(client.status).mockRejectedValue(new Error("offline"));
  const { container } = mount();
  await act(async () => {});
  if (width === 390) fireEvent.click(screen.getByTitle("Show actions"));
  fireEvent.click(await screen.findByRole("radio", { name: "Show computer control" }));
  let resolve!: (value: Awaited<ReturnType<typeof client.status>>) => void;
  vi.mocked(client.status).mockReturnValueOnce(
    new Promise((yes) => {
      resolve = yes;
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Stop computer control" }));
  fireEvent.click(screen.getByRole("radio", { name: "Show chat" }));
  expect(screen.getByRole("button", { name: "Stop computer control" }).hasAttribute("disabled")).toBe(true);
  expect(screen.getByText("Stopping…")).toBeTruthy();
  vi.mocked(client.status).mockResolvedValue({ permission: "allow", capabilities: [], sessions: [] });
  await act(async () => resolve({ permission: "allow", capabilities: [], sessions: [] }));
  expect(container.querySelector(".computer-use-header")).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(client.control).not.toHaveBeenCalled();
  expect(client.open).not.toHaveBeenCalled();
  expect(client.observe).not.toHaveBeenCalled();
});

const enablePrompt = {
  type: "permission_request" as const,
  toolName: "mcp__computer_use__cu_request_control",
  requestId: "enable-server-id",
  humanOnly: true,
  controlRequest: true,
  input: { kind: "browser", target: "service-host", reason: "Check the page", permission: "ask" },
};
it("replays in-chat enablement after refresh, preserves composer draft and view, and retains failed approvals for retry", async () => {
  vi.mocked(getPending).mockResolvedValue(enablePrompt);
  vi.mocked(respondToChat).mockResolvedValueOnce({ ok: false, error: "This prompt changed" }).mockResolvedValueOnce({ ok: true });
  mount();
  const enable = await screen.findByRole("button", { name: "Enable browser control" });
  const composer = screen.getByLabelText("Composer") as HTMLTextAreaElement;
  fireEvent.change(composer, { target: { value: "my unfinished draft" } });
  fireEvent.click(enable);
  await screen.findByRole("alert");
  expect(screen.getByRole("button", { name: "Enable browser control" })).toBeTruthy();
  expect(respondToChat).toHaveBeenCalledWith("c1", true, undefined, undefined, "enable-server-id");
  expect(screen.queryByLabelText("Target")).toBeNull();
  expect(composer.value).toBe("my unfinished draft");
  fireEvent.click(enable);
  await waitFor(() => expect(screen.queryByRole("button", { name: "Enable browser control" })).toBeNull());
  expect(composer.value).toBe("my unfinished draft");
  expect(client.open).not.toHaveBeenCalled();
  expect(client.observe).not.toHaveBeenCalled();
});
it("an open (non-blocking) request leaves the composer usable, and answering it brings up the next queued prompt", async () => {
  const actionPrompt: PendingAction = {
    type: "permission_request",
    requestId: "action-server-id",
    toolName: "mcp__computer_use__cu_action",
    humanOnly: true,
    nonBlocking: true,
    input: { summary: "Click at (1, 2) in the managed browser on service-host", action: { type: "click", x: 1, y: 2 } },
  };
  vi.mocked(getPending)
    .mockResolvedValueOnce({ ...enablePrompt, nonBlocking: true })
    .mockResolvedValue(actionPrompt);
  vi.mocked(respondToChat).mockResolvedValue({ ok: true });
  mount();
  const enable = await screen.findByRole("button", { name: "Enable browser control" });
  // Nothing is suspended on this card, so the composer stays in view.
  const composer = screen.getByLabelText("Composer");
  expect(composer.closest("div[style*='display: none']")).toBeNull();
  expect(screen.getByText(/isn’t waiting on this/)).toBeTruthy();
  fireEvent.click(enable);
  await waitFor(() => expect(respondToChat).toHaveBeenCalledWith("c1", true, undefined, undefined, "enable-server-id"));
  // The next open request was waiting behind it and is read, not pushed.
  await screen.findByRole("button", { name: "Confirm" });
  expect(screen.getByText(/Click at \(1, 2\)/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Enable browser control" })).toBeNull();
});
it("network failure keeps consent visible and refresh replaces a stale card without approving it", async () => {
  vi.mocked(getPending).mockResolvedValue(enablePrompt);
  vi.mocked(respondToChat).mockRejectedValueOnce(new Error("Network offline"));
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Enable browser control" }));
  await screen.findByText(/Network offline/);
  vi.mocked(getPending).mockResolvedValue({ ...enablePrompt, requestId: "replacement", input: { ...enablePrompt.input, reason: "New reason" } });
  fireEvent.click(screen.getByRole("button", { name: "Refresh pending request" }));
  await screen.findByText("New reason");
  expect(respondToChat).toHaveBeenCalledTimes(1);
});
it("SSE renders the trusted card and the actual creation failure without changing view or losing draft", async () => {
  let emit!: (event: unknown) => void;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: unknown, init?: RequestInit) => {
      if (!String(_url).endsWith("/stream")) return { ok: true, json: async () => ({}) };
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          emit = (event) => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
          init?.signal?.addEventListener("abort", () => {
            try {
              controller.close();
            } catch {
              /* already closed */
            }
          });
        },
      });
      return { ok: true, body };
    }),
  );
  mount();
  await waitFor(() => expect(emit).toBeDefined());
  const composer = screen.getByLabelText("Composer") as HTMLTextAreaElement;
  fireEvent.change(composer, { target: { value: "retain this draft" } });
  act(() => emit(enablePrompt));
  await screen.findByRole("button", { name: "Enable browser control" });
  act(() =>
    emit({
      type: "message_update",
      controlRequestResult: { requestId: "enable-server-id", message: "Target is no longer available. Fix host setup before retrying." },
    }),
  );
  await screen.findByText(/Target is no longer available/);
  expect(screen.queryByRole("button", { name: "Enable browser control" })).toBeNull();
  expect(screen.queryByLabelText("Target")).toBeNull();
  expect(composer.value).toBe("retain this draft");
  expect(client.observe).not.toHaveBeenCalled();
});

it("review: replacing an answered question before its HTTP response must not inherit answers", async () => {
  let emit!: (event: unknown) => void;
  let resolve!: (value: { ok: boolean }) => void;
  vi.mocked(respondToChat)
    .mockReturnValueOnce(
      new Promise((yes) => {
        resolve = yes;
      }),
    )
    .mockResolvedValue({ ok: true });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: unknown, init?: RequestInit) => {
      if (!String(url).endsWith("/stream")) return { ok: true, json: async () => ({}) };
      return {
        ok: true,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            emit = (event) => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
            init?.signal?.addEventListener("abort", () => {
              try {
                controller.close();
              } catch {}
            });
          },
        }),
      };
    }),
  );
  mount();
  await waitFor(() => expect(emit).toBeDefined());
  act(() => emit({ type: "user_question", questions: [{ question: "First question", options: [{ label: "First answer" }] }] }));
  fireEvent.click(await screen.findByRole("button", { name: "First answer" }));
  fireEvent.click(screen.getByRole("button", { name: "Submit" }));
  act(() => emit({ type: "user_question", questions: [{ question: "Second question", options: [{ label: "Second answer" }] }] }));
  await screen.findByText("Second question");
  await act(async () => resolve({ ok: true }));
  fireEvent.click(screen.getByRole("button", { name: "Submit" }));
  expect(vi.mocked(respondToChat).mock.calls.at(-1)?.[2]).toEqual({ answers: {} });
});

it("review: a pending enablement HTTP response must not block another chat's answers", async () => {
  const prompt = (id: string) => ({
    type: "permission_request" as const,
    toolName: "mcp__computer_use__cu_request_control",
    requestId: id,
    humanOnly: true,
    controlRequest: true,
    input: { kind: "browser", target: "host", reason: id, permission: "allow" },
  });
  vi.mocked(getPending).mockImplementation(async (id) => prompt(id));
  vi.mocked(respondToChat).mockImplementation(() => new Promise(() => {}));
  function Jump() {
    const navigate = useNavigate();
    return <button onClick={() => navigate("/chat/c2")}>Other chat</button>;
  }
  render(
    <MemoryRouter initialEntries={["/chat/c1"]}>
      <Jump />
      <Routes>
        <Route path="/chat/:id" element={<Chat />} />
      </Routes>
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Enable browser control" }));
  expect(respondToChat).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Other chat" }));
  await screen.findByText("c2");
  fireEvent.click(screen.getByRole("button", { name: "Deny" }));
  expect(respondToChat).toHaveBeenCalledTimes(2);
});

it("review: pending refresh from previous chat must not replace current chat's card", async () => {
  const prompt = (id: string) => ({
    type: "permission_request" as const,
    toolName: "mcp__computer_use__cu_request_control",
    requestId: id,
    humanOnly: true,
    controlRequest: true,
    input: { kind: "browser", target: "host", reason: id, permission: "allow" },
  });
  vi.mocked(getPending).mockImplementation(async (id) => prompt(id));
  vi.mocked(respondToChat).mockResolvedValue({ ok: false, error: "Refresh required" });
  function Jump() {
    const navigate = useNavigate();
    return <button onClick={() => navigate("/chat/c2")}>Other chat</button>;
  }
  render(
    <MemoryRouter initialEntries={["/chat/c1"]}>
      <Jump />
      <Routes>
        <Route path="/chat/:id" element={<Chat />} />
      </Routes>
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Enable browser control" }));
  await screen.findByText(/Refresh required/);
  let resolve!: (value: any) => void;
  vi.mocked(getPending).mockReturnValueOnce(
    new Promise((yes) => {
      resolve = yes;
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Refresh pending request" }));
  fireEvent.click(screen.getByRole("button", { name: "Other chat" }));
  await screen.findByText("c2");
  await act(async () => resolve(prompt("c1")));
  expect(screen.queryByText("c1")).toBeNull();
  expect(screen.queryByText("c2")).not.toBeNull();
});

function streamFixture() {
  let emit!: (event: unknown) => void;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: unknown, init?: RequestInit) => {
      if (!String(url).endsWith("/stream")) return { ok: true, json: async () => ({}) };
      return {
        ok: true,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            emit = (event) => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
            init?.signal?.addEventListener("abort", () => {
              try {
                controller.close();
              } catch {
                /* closed */
              }
            });
          },
        }),
      };
    }),
  );
  return { emit: (event: unknown) => emit(event), ready: () => waitFor(() => expect(emit).toBeDefined()) };
}
it("replacement prompt can submit while A is pending and A's finally cannot unlock B", async () => {
  const stream = streamFixture();
  let resolveA!: (result: { ok: boolean }) => void;
  let resolveB!: (result: { ok: boolean }) => void;
  vi.mocked(respondToChat)
    .mockReturnValueOnce(
      new Promise((r) => {
        resolveA = r;
      }),
    )
    .mockReturnValueOnce(
      new Promise((r) => {
        resolveB = r;
      }),
    );
  mount();
  await stream.ready();
  act(() => stream.emit(enablePrompt));
  fireEvent.click(await screen.findByRole("button", { name: "Enable browser control" }));
  await screen.findByText(/Submitting response/);
  act(() => stream.emit({ ...enablePrompt, requestId: "B", input: { ...enablePrompt.input, reason: "B request" } }));
  await screen.findByText("B request");
  // B replaced A under the cursor: a click straight away is ignored…
  const enableB = await screen.findByRole("button", { name: "Enable browser control" });
  expect((enableB as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(enableB);
  expect(respondToChat).toHaveBeenCalledTimes(1);
  // …and it unlocks a second later.
  await waitFor(() => expect((screen.getByRole("button", { name: "Enable browser control" }) as HTMLButtonElement).disabled).toBe(false), { timeout: 2000 });
  fireEvent.click(screen.getByRole("button", { name: "Enable browser control" }));
  expect(respondToChat).toHaveBeenCalledTimes(2);
  await act(async () => resolveA({ ok: true }));
  expect(screen.getByRole("button", { name: "Deny" }).closest("fieldset")?.disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Deny" }));
  expect(respondToChat).toHaveBeenCalledTimes(2);
  await act(async () => resolveB({ ok: false }));
  expect(screen.getByRole("button", { name: "Deny" }).closest("fieldset")?.disabled).toBe(false);
});
it.each(["success", "failure"])("late pending refresh %s cannot overwrite newer SSE state", async (outcome) => {
  const stream = streamFixture();
  vi.mocked(getPending).mockResolvedValue(enablePrompt);
  vi.mocked(respondToChat).mockResolvedValue({ ok: false, error: "Refresh required" });
  mount();
  await stream.ready();
  fireEvent.click(await screen.findByRole("button", { name: "Enable browser control" }));
  await screen.findByText(/Refresh required/);
  let resolve!: (value: PendingAction | null) => void;
  let reject!: (error: Error) => void;
  vi.mocked(getPending).mockReturnValueOnce(
    new Promise((yes, no) => {
      resolve = yes;
      reject = no;
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Refresh pending request" }));
  act(() => stream.emit({ type: "user_question", questions: [{ question: "Newer question", options: [] }] }));
  await screen.findByText("Newer question");
  await act(async () => (outcome === "success" ? resolve(enablePrompt) : reject(new Error("old refresh error"))));
  expect(screen.getByText("Newer question")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Enable browser control" })).toBeNull();
  expect(screen.queryByText(/Could not refresh/)).toBeNull();
});
it("same-question retry retains its answer after network failure", async () => {
  const stream = streamFixture();
  vi.mocked(respondToChat).mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ ok: true });
  mount();
  await stream.ready();
  act(() => stream.emit({ type: "user_question", questions: [{ question: "Question", options: [{ label: "Answer" }] }] }));
  fireEvent.click(await screen.findByRole("button", { name: "Answer" }));
  fireEvent.click(screen.getByRole("button", { name: "Submit" }));
  await screen.findByText(/offline/);
  fireEvent.click(screen.getByRole("button", { name: "Submit" }));
  await waitFor(() => expect(respondToChat).toHaveBeenCalledTimes(2));
  expect(vi.mocked(respondToChat).mock.calls[1][2]).toEqual({ answers: { Question: "Answer" } });
});
it("the existing message_error reader shows migration guidance without mounting an obsolete consent card", async () => {
  const stream = streamFixture();
  mount();
  await stream.ready();
  act(() => stream.emit({ type: "message_error", content: "Reload this Callboard tab to confirm computer control. No action has been approved." }));
  await screen.findByText(/Reload this Callboard tab/);
  expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull();
  expect(respondToChat).not.toHaveBeenCalled();
});

const actionCard = (requestId: string, summary = "Click at (1, 2) in the managed browser on service-host"): PendingAction => ({
  type: "permission_request",
  requestId,
  toolName: "mcp__computer_use__cu_action",
  humanOnly: true,
  nonBlocking: true,
  input: { summary, action: { type: "click", x: 1, y: 2 } },
});
const composerHidden = () => screen.getByLabelText("Composer").closest("div[style*='display: none']") !== null;

it("a non-blocking card arriving over SSE mid-run leaves the composer up, and outlives the run's end", async () => {
  const stream = streamFixture();
  mount();
  await stream.ready();
  act(() => stream.emit({ ...actionCard("live-1"), content: "" }));
  await screen.findByRole("button", { name: "Confirm" });
  expect(composerHidden()).toBe(false);
  act(() => stream.emit({ type: "message_complete", content: "" }));
  // The run ended; the request did not.
  await waitFor(() => expect(screen.getByRole("button", { name: "Confirm" })).toBeTruthy());
  expect(composerHidden()).toBe(false);
});

it("an older-bundle-shaped card (no nonBlocking) still hides the composer until answered", async () => {
  vi.mocked(getPending).mockResolvedValue({ ...actionCard("old-1"), nonBlocking: undefined });
  mount();
  await screen.findByRole("button", { name: "Confirm" });
  expect(composerHidden()).toBe(true);
});

it("after a refresh on an idle chat, a non-blocking card does not make the chat look running", async () => {
  const previous = fixture.active;
  fixture.active = null as never;
  try {
    vi.mocked(getPending).mockResolvedValue(actionCard("idle-1"));
    mount();
    await screen.findByRole("button", { name: "Confirm" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByTitle("Stop generation")).toBeNull();
    expect(screen.getByTitle("No active generation")).toBeTruthy();
  } finally {
    fixture.active = previous;
  }
});

it("a card taken down by controlRequestResult or promptResolved brings up what was queued behind it", async () => {
  const stream = streamFixture();
  mount();
  await stream.ready();
  act(() => stream.emit({ ...actionCard("first"), content: "" }));
  await screen.findByText(/Click at \(1, 2\)/);
  vi.mocked(getPending).mockResolvedValue({ ...enablePrompt, requestId: "queued", nonBlocking: true });
  act(() =>
    stream.emit({
      type: "message_update",
      controlRequestResult: { requestId: "first", message: "The GUI action request was withdrawn: the human pressed Stop." },
    }),
  );
  await screen.findByRole("button", { name: "Enable browser control" });
  expect(screen.queryByText(/Click at \(1, 2\)/)).toBeNull();

  vi.mocked(getPending).mockResolvedValue(actionCard("after-parent", "Press Enter in the managed browser on service-host"));
  act(() => stream.emit({ type: "message_update", promptResolved: { requestId: "queued", message: "Answered by the parent chat." } }));
  await screen.findByText(/Press Enter/);
});

it("a Computer-view Stop or Revoke re-reads, so a withdrawn card goes away on an idle chat", async () => {
  const { emitComputerControlSettled } = await import("../utils/computerControlEvents");
  vi.mocked(getPending).mockResolvedValueOnce(actionCard("withdrawn-1")).mockResolvedValue(null);
  mount();
  await screen.findByRole("button", { name: "Confirm" });
  act(() => emitComputerControlSettled("c1"));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull());
});

it("an answer /respond refuses for a non-blocking card shows what is current, not a generic error", async () => {
  vi.mocked(getPending)
    .mockResolvedValueOnce(actionCard("stale-1"))
    .mockResolvedValue(actionCard("fresh-2", "Press Enter in the managed browser on service-host"));
  const why = "That request was already resolved or withdrawn: it was withdrawn because you pressed Stop.";
  vi.mocked(respondToChat).mockResolvedValue({ ok: false, status: 409, code: "resolved", error: why });
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));
  await screen.findByText(/Press Enter/);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByText(why)).toBeTruthy();
});

it("a refusal that left the request open (403) keeps the card up and shows the error", async () => {
  // Still open server-side: /pending keeps returning it.
  vi.mocked(getPending).mockResolvedValue(actionCard("still-open"));
  vi.mocked(respondToChat).mockResolvedValue({ ok: false, status: 403, error: "This confirmation requires a logged-in session, not an API key." });
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));
  await screen.findByRole("alert");
  expect(screen.getByRole("alert").textContent).toContain("logged-in session");
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(screen.getByRole("button", { name: "Confirm" })).toBeTruthy();
  expect(screen.getByText(/Click at \(1, 2\)/)).toBeTruthy();
});

it("a card the daemon withdraws in the background goes away on the next metadata bump, with no stream", async () => {
  const previous = fixture.active;
  fixture.active = null as never;
  try {
    vi.mocked(getPending).mockResolvedValueOnce(actionCard("bg-1")).mockResolvedValue(null);
    const view = mount();
    await screen.findByRole("button", { name: "Confirm" });
    // The watchdog withdrew it (a takeover, a permission change): the daemon bumps metadataVersion.
    fixture.metadataVersion++;
    view.rerender(
      <MemoryRouter initialEntries={["/chat/c1"]}>
        <Routes>
          <Route path="/chat/:id" element={<Chat />} />
        </Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull());
  } finally {
    fixture.active = previous;
  }
});
