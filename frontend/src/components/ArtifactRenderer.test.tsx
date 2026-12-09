// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { StrictMode } from "react";
import { render, screen, cleanup, fireEvent, waitFor, act } from "@testing-library/react";
import ArtifactRenderer from "./ArtifactRenderer";
import { injectCss, readCss } from "../testing/cssCascade";
import { artifactLookup, chatPolicyLookup, judgeRender } from "./artifactGrant";
import { BRIDGE_HELLO, BRIDGE_INIT, BRIDGE_REPLY, BRIDGE_REQUEST, type BridgeStorageApi } from "./artifactBridge";
import { ARTIFACT_BRIDGE_READ_RECHECK_MS, ARTIFACT_BRIDGE_WRITE_RECHECK_MS } from "../api";
import type { Artifact, DefaultPermissions, RenderArtifactToolResult } from "../api";

/**
 * ArtifactRenderer as mounted — the wiring `artifactBridge.test.ts` cannot see.
 *
 * That file proves the rules on a bridge driven by hand. What is only
 * decidable here is that the component actually connects them to the real
 * iframe: nothing mounts until the result has been checked against the
 * artifact as it is now, the grant is the lesser of the result's and the
 * artifact's current access, the sandbox is exactly `allow-scripts`, the
 * frame's src carries the mount's token, a hello from *this* frame is what
 * binds, a second load cuts it off, fullscreen is the same frame, and
 * changing the grant is a new frame (new token) rather than a re-grant to the
 * running document.
 */

const h = vi.hoisted(() => ({ getArtifactVersionSource: vi.fn(), getArtifact: vi.fn(), getChatPermissions: vi.fn() }));

vi.mock("../api", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, getArtifactVersionSource: h.getArtifactVersionSource, getArtifact: h.getArtifact, getChatPermissions: h.getChatPermissions };
});

const SHA = "a".repeat(64);

const base: RenderArtifactToolResult = {
  type: "render_artifact",
  artifact_id: "cramhouse",
  version: 3,
  sha256: SHA,
  name: "Cramhouse",
  content_type: "html",
  storage_key: "birds",
  storage_access: "read",
};

function artifact(over: Partial<Artifact> = {}): Artifact {
  return {
    id: "cramhouse",
    name: "Cramhouse",
    contentType: "html",
    storageAccess: "readwrite",
    currentVersion: 3,
    created: "c",
    updated: "u",
    versions: [{ version: 3, created: "c", size: 10, sha256: SHA }],
    ...over,
  };
}

function api(): BridgeStorageApi & {
  readText: ReturnType<typeof vi.fn>;
  write: ReturnType<typeof vi.fn>;
  list: ReturnType<typeof vi.fn>;
  remove: ReturnType<typeof vi.fn>;
} {
  return {
    list: vi.fn(async () => []),
    readText: vi.fn(async () => "hello"),
    readBlob: vi.fn(async () => ({ blob: new Blob() })),
    write: vi.fn(async (_k: string, name: string) => ({ name, mimeType: "text/plain", size: 1, sha256: "s", created: "c", updated: "u" })),
    remove: vi.fn(async () => undefined),
  };
}

async function frameOf(container: HTMLElement): Promise<HTMLIFrameElement> {
  return waitFor(() => {
    const frame = container.querySelector("iframe");
    if (!frame) throw new Error("no iframe");
    return frame;
  });
}

function tokenOf(frame: HTMLIFrameElement): string {
  const m = /\?bridge=([0-9a-f]{32})&sha256=[0-9a-f]{64}$/.exec(frame.getAttribute("src") ?? "");
  if (!m) throw new Error(`no token in ${frame.getAttribute("src")}`);
  return m[1];
}

interface FakePort {
  postMessage: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  onmessage: ((e: MessageEvent) => void) | null;
}

/** A window `message` event from `source`, carrying `ports` — jsdom's MessageEvent cannot take fake ports, so they are defined on. */
function windowMessage(data: unknown, source: unknown, ports: FakePort[] = []) {
  const ev = new MessageEvent("message", { data, source: source as Window });
  Object.defineProperty(ev, "ports", { value: ports });
  window.dispatchEvent(ev);
}

/** What the served shim does at parse time: hello to the parent with the token from its src, transferring a port. */
function hello(frame: HTMLIFrameElement, token = tokenOf(frame)): FakePort {
  const port: FakePort = { postMessage: vi.fn(), close: vi.fn(), onmessage: null };
  windowMessage({ __callboard: BRIDGE_HELLO, token }, frame.contentWindow, [port]);
  return port;
}

const request = (port: FakePort, token: string, body: Record<string, unknown>) =>
  port.onmessage?.({ data: { __callboard: BRIDGE_REQUEST, token, ...body } } as MessageEvent);
const sent = (port: FakePort) => port.postMessage.mock.calls.map((c) => c[0]);

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  h.getArtifact.mockResolvedValue(artifact());
  artifactLookup.clear(); // the tab-wide re-check cache outlives mounts — and cases
  chatPolicyLookup.clear();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("ArtifactRenderer — mounting", () => {
  it("renders html in a frame sandboxed to allow-scripts only, from the render route with this mount's token", async () => {
    const { container } = render(<ArtifactRenderer data={base} bridgeApi={api()} />);
    const frame = await frameOf(container);
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    // The token, and the sha256 the mount was judged for — the server serves only bytes that hash to it.
    expect(frame.getAttribute("src")).toMatch(new RegExp(`^/api/artifacts/cramhouse/versions/3/render\\?bridge=[0-9a-f]{32}&sha256=${SHA}$`));
  });

  it("encodes the id in the render URL", async () => {
    h.getArtifact.mockResolvedValue(artifact({ id: "a b/../c" }));
    const { container } = render(<ArtifactRenderer data={{ ...base, artifact_id: "a b/../c" }} bridgeApi={api()} />);
    expect((await frameOf(container)).getAttribute("src")).toMatch(/^\/api\/artifacts\/a%20b%2F..%2Fc\/versions\/3\/render\?bridge=/);
  });

  it("mounts nothing until the artifact has been checked", async () => {
    let resolve!: (a: Artifact) => void;
    h.getArtifact.mockReturnValue(new Promise<Artifact>((r) => (resolve = r)));
    const { container } = render(<ArtifactRenderer data={base} bridgeApi={api()} />);
    await new Promise((r) => setTimeout(r, 10));
    expect(container.querySelector("iframe")).toBeNull();
    expect(h.getArtifact).toHaveBeenCalledWith("cramhouse");
    await act(async () => resolve(artifact()));
    await frameOf(container);
  });
});

describe("ArtifactRenderer — bridge wiring", () => {
  it("a hello from its frame with its token binds; init and replies go down the port, never to the frame's window", async () => {
    const storage = api();
    const { container } = render(<ArtifactRenderer data={base} bridgeApi={storage} />);
    const frame = await frameOf(container);
    const toWindow = vi.spyOn(frame.contentWindow!, "postMessage");
    const token = tokenOf(frame);

    const port = hello(frame);
    expect(sent(port)).toEqual([{ __callboard: BRIDGE_INIT, storageKey: "birds", access: "read" }]);
    fireEvent.load(frame);

    request(port, token, { id: "r1", op: "read", name: "deck.json" });
    await waitFor(() => expect(sent(port)).toHaveLength(2));
    expect(sent(port)[1]).toEqual({ __callboard: BRIDGE_REPLY, id: "r1", ok: true, result: "hello" });
    expect(storage.readText).toHaveBeenCalledWith("birds", "deck.json");

    // Write under a read grant is refused.
    request(port, token, { id: "w1", op: "write", name: "deck.json", data: "x" });
    await waitFor(() => expect(sent(port)).toHaveLength(3));
    expect(sent(port)[2]).toMatchObject({ id: "w1", ok: false });
    expect(storage.write).not.toHaveBeenCalled();

    // The frame navigates itself: the bridge is dead.
    fireEvent.load(frame);
    expect(port.close).toHaveBeenCalled();
    request(port, token, { id: "r2", op: "read", name: "deck.json" });
    await new Promise((r) => setTimeout(r, 10));
    expect(sent(port)).toHaveLength(3);
    expect(storage.readText).toHaveBeenCalledTimes(1);
    expect(toWindow).not.toHaveBeenCalled();
  });

  it("a hello with the right token but from another source, or the wrong token from the frame, binds nothing", async () => {
    const { container } = render(<ArtifactRenderer data={base} bridgeApi={api()} />);
    const frame = await frameOf(container);
    const token = tokenOf(frame);
    const stranger: FakePort = { postMessage: vi.fn(), close: vi.fn(), onmessage: null };
    windowMessage({ __callboard: BRIDGE_HELLO, token }, window, [stranger]);
    const wrong = hello(frame, "f".repeat(32));
    expect(stranger.postMessage).not.toHaveBeenCalled();
    expect(wrong.postMessage).not.toHaveBeenCalled();
    expect(sent(hello(frame))).toHaveLength(1);
  });

  it("an unbound render initialises with access none and shows no key badge", async () => {
    const { container } = render(<ArtifactRenderer data={{ ...base, storage_key: undefined, storage_access: "readwrite" }} bridgeApi={api()} />);
    const port = hello(await frameOf(container));
    expect(sent(port)[0]).toMatchObject({ storageKey: null, access: "none" });
    expect(screen.queryByTestId("artifact-key-badge")).toBeNull();
  });

  it("changing the grant mounts a new frame with a new token", async () => {
    const { container, rerender } = render(<ArtifactRenderer data={base} bridgeApi={api()} />);
    const first = await frameOf(container);
    const firstToken = tokenOf(first);
    rerender(<ArtifactRenderer data={{ ...base, storage_access: "readwrite" }} bridgeApi={api()} />);
    await waitFor(() => expect(container.querySelector("iframe")).not.toBe(first));
    const second = await frameOf(container);
    expect(tokenOf(second)).not.toBe(firstToken);
    expect(sent(hello(second))[0]).toMatchObject({ access: "readwrite" });
  });
});

describe("ArtifactRenderer — the grant is re-checked against the artifact as it is now", () => {
  it("grants the lesser of the result's access and the artifact's current access (downgraded since)", async () => {
    h.getArtifact.mockResolvedValue(artifact({ storageAccess: "read" }));
    const { container } = render(<ArtifactRenderer data={{ ...base, storage_access: "readwrite" }} bridgeApi={api()} />);
    expect(sent(hello(await frameOf(container)))[0]).toMatchObject({ storageKey: "birds", access: "read" });
    expect(screen.getByTestId("artifact-key-badge").textContent).toBe("birds · read");
  });

  it("an artifact since lowered to none gets no storage at all, and no key badge", async () => {
    h.getArtifact.mockResolvedValue(artifact({ storageAccess: "none" }));
    const { container } = render(<ArtifactRenderer data={{ ...base, storage_access: "readwrite" }} bridgeApi={api()} />);
    expect(sent(hello(await frameOf(container)))[0]).toMatchObject({ access: "none" });
    expect(screen.queryByTestId("artifact-key-badge")).toBeNull();
  });

  it("never grants more than the result recorded, even if the artifact was raised since", async () => {
    h.getArtifact.mockResolvedValue(artifact({ storageAccess: "readwrite" }));
    const { container } = render(<ArtifactRenderer data={{ ...base, storage_access: "read" }} bridgeApi={api()} />);
    expect(sent(hello(await frameOf(container)))[0]).toMatchObject({ access: "read" });
  });

  it.each<[string, () => void, Partial<RenderArtifactToolResult>, RegExp]>([
    ["deleted", () => h.getArtifact.mockRejectedValue(new Error("Artifact not found: cramhouse")), {}, /"cramhouse" no longer exists/],
    ["unreachable", () => h.getArtifact.mockRejectedValue(new Error("Failed to fetch")), {}, /could not check the artifact \(Failed to fetch\)/],
    [
      "version pruned",
      () => h.getArtifact.mockResolvedValue(artifact({ versions: [{ version: 60, created: "c", size: 1, sha256: SHA }] })),
      {},
      /no longer kept/,
    ],
    [
      "deleted and recreated (same version number, different bytes)",
      () => h.getArtifact.mockResolvedValue(artifact({ versions: [{ version: 3, created: "c", size: 1, sha256: "b".repeat(64) }] })),
      {},
      /has been replaced/,
    ],
    ["bound but written before sha256 pinning", () => undefined, { sha256: undefined }, /predates version pinning/],
  ])("fails closed when the artifact is %s: the error box, and no frame", async (_label, arrange, over, message) => {
    arrange();
    const { container } = render(<ArtifactRenderer data={{ ...base, ...over }} bridgeApi={api()} />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(message);
    expect(container.querySelector("iframe")).toBeNull();
  });

  it("an unbound result from before sha256 pinning still renders (it holds no grant)", async () => {
    const { container } = render(<ArtifactRenderer data={{ ...base, sha256: undefined, storage_key: undefined, storage_access: "none" }} bridgeApi={api()} />);
    await frameOf(container);
  });

  it("a deleted svg or markdown artifact also shows the error box, never the raw 404", async () => {
    h.getArtifact.mockRejectedValue(new Error("Artifact not found: cramhouse"));
    for (const content_type of ["svg", "markdown"] as const) {
      const { container, unmount } = render(<ArtifactRenderer data={{ ...base, content_type }} />);
      expect((await screen.findByRole("alert")).textContent).toMatch(/no longer exists/);
      expect(container.querySelector("img")).toBeNull();
      expect(h.getArtifactVersionSource).not.toHaveBeenCalled();
      unmount();
    }
  });

  it("judgeRender: the rules on their own", () => {
    expect(judgeRender(base, artifact())).toEqual({ status: "ok", access: "read", sha256: SHA });
    expect(judgeRender({ ...base, storage_access: "readwrite" }, artifact({ storageAccess: "read" }))).toEqual({ status: "ok", access: "read", sha256: SHA });
    expect(judgeRender({ ...base, storage_key: undefined, storage_access: "readwrite" }, artifact())).toEqual({ status: "ok", access: "none", sha256: SHA });
    expect(judgeRender(base, artifact({ contentType: "svg" })).status).toBe("refused");
  });
});

describe("ArtifactRenderer — fullscreen is the same frame", () => {
  it("a load delivered right after the iframe commits still clears Loading", async () => {
    // The frame's `load` can land between the commit that inserts the iframe and
    // React's passive-effect flush — a fast or cached load in a browser, and CI's
    // timing in this file. React only leaves that gap when its scheduler yields
    // after the commit (its 5 ms slice ran out: a cold or loaded machine), so the
    // clock is made to run fast here to make it yield every time. The
    // MutationObserver then fires in exactly the gap: a microtask after the commit.
    let t = performance.now();
    const now = vi.spyOn(performance, "now").mockImplementation(() => (t += 10));
    try {
      const { container } = render(<ArtifactRenderer data={base} bridgeApi={api()} />);
      await new Promise<void>((resolve) => {
        const mo = new MutationObserver(() => {
          const f = container.querySelector("iframe");
          if (f) {
            mo.disconnect();
            f.dispatchEvent(new Event("load"));
            resolve();
          }
        });
        mo.observe(container, { childList: true, subtree: true });
      });
      await new Promise((r) => setTimeout(r, 50));
      await act(async () => {});
    } finally {
      now.mockRestore();
    }
    expect(screen.queryByText("Loading...")).toBeNull();
    expect(screen.getByTitle("Fullscreen")).toBeTruthy();
  });

  it("expanding restyles the one frame (no second frame, no reload) and the bridge keeps serving it", async () => {
    const storage = api();
    const { container } = render(<ArtifactRenderer data={base} bridgeApi={storage} />);
    const frame = await frameOf(container);
    const token = tokenOf(frame);
    const port = hello(frame);
    fireEvent.load(frame);

    fireEvent.click(screen.getByTitle("Fullscreen"));
    expect(document.querySelectorAll("iframe")).toHaveLength(1);
    expect(document.querySelector("iframe")).toBe(frame);
    expect(screen.getByTestId("artifact-frame-box").style.position).toBe("fixed");
    expect(screen.getByTestId("artifact-fullscreen-backdrop")).toBeTruthy();

    request(port, token, { id: "r1", op: "list" });
    await waitFor(() => expect(sent(port)).toHaveLength(2));
    expect(sent(port)[1]).toMatchObject({ id: "r1", ok: true });

    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.querySelector("iframe")).toBe(frame);
    expect(screen.getByTestId("artifact-frame-box").style.position).toBe("");
    expect(screen.queryByTestId("artifact-fullscreen-backdrop")).toBeNull();
    expect(port.close).not.toHaveBeenCalled();
  });

  it("display_mode fullscreen no longer opens by itself: the render starts inline", async () => {
    const { container } = render(<ArtifactRenderer data={{ ...base, display_mode: "fullscreen" }} bridgeApi={api()} />);
    fireEvent.load(await frameOf(container));
    expect(screen.getByTestId("artifact-frame-box").style.position).toBe("");
    expect(screen.queryByTestId("artifact-fullscreen-backdrop")).toBeNull();
    // The user can still open it.
    fireEvent.click(screen.getByTitle("Fullscreen"));
    expect(screen.getByTestId("artifact-frame-box").style.position).toBe("fixed");
    expect(document.querySelectorAll("iframe")).toHaveLength(1);
  });

  it("a markdown artifact with display_mode fullscreen stays inline too", async () => {
    h.getArtifact.mockResolvedValue(artifact({ contentType: "markdown" }));
    h.getArtifactVersionSource.mockResolvedValue("# Notes");
    render(<ArtifactRenderer data={{ ...base, content_type: "markdown", display_mode: "fullscreen" }} />);
    await screen.findByRole("heading", { name: "Notes" });
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
    expect(screen.getAllByRole("heading", { name: "Notes" })).toHaveLength(1);
  });
});

describe("ArtifactRenderer — other types", () => {
  it("renders svg through <img>, never a frame", async () => {
    h.getArtifact.mockResolvedValue(artifact({ contentType: "svg" }));
    const { container } = render(<ArtifactRenderer data={{ ...base, content_type: "svg" }} />);
    await waitFor(() => expect(container.querySelector("img")?.getAttribute("src")).toBe(`/api/artifacts/cramhouse/versions/3/render?sha256=${SHA}`));
    expect(container.querySelector("iframe")).toBeNull();
  });

  it("an error is not sticky: switching to another version clears it", async () => {
    h.getArtifact.mockResolvedValue(
      artifact({
        contentType: "svg",
        versions: [
          { version: 3, created: "c", size: 1, sha256: SHA },
          { version: 4, created: "c", size: 1, sha256: SHA },
        ],
      }),
    );
    const svg = { ...base, content_type: "svg" as const };
    const { container, rerender } = render(<ArtifactRenderer data={svg} />);
    const img = await waitFor(() => {
      const el = container.querySelector("img");
      if (!el) throw new Error("no img yet");
      return el;
    });
    fireEvent.error(img);
    expect((await screen.findByRole("alert")).textContent).toMatch(/image failed to load/);
    rerender(<ArtifactRenderer data={{ ...svg, version: 4 }} />);
    await waitFor(() => expect(container.querySelector("img")?.getAttribute("src")).toBe(`/api/artifacts/cramhouse/versions/4/render?sha256=${SHA}`));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("renders markdown from the source text through MarkdownRenderer, never a frame", async () => {
    h.getArtifact.mockResolvedValue(artifact({ contentType: "markdown" }));
    h.getArtifactVersionSource.mockResolvedValue("# Deck notes\n\n<script>window.pwned = 1</script>");
    const { container } = render(<ArtifactRenderer data={{ ...base, content_type: "markdown" }} />);
    expect(await screen.findByRole("heading", { name: "Deck notes" })).toBeTruthy();
    // Pinned like the frame: the source route refuses bytes that no longer hash to the judged sha.
    expect(h.getArtifactVersionSource).toHaveBeenCalledWith("cramhouse", 3, SHA);
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
  });

  describe("markdown document styling", () => {
    // jsdom doesn't load imported CSS, so the real stylesheets are injected:
    // index.css (whose reset zeroes list padding) and MarkdownRenderer.css.
    let removeCss = () => {};
    beforeEach(() => {
      removeCss = injectCss(readCss("index.css"), readCss("components/MarkdownRenderer.css")).remove;
    });
    afterEach(() => removeCss());

    const doc = [
      "# Title",
      "",
      "Intro paragraph.",
      "",
      ...Array.from({ length: 12 }, (_, i) => `${i + 1}. Step ${i + 1}`),
      "",
      "- Outer",
      "  - Inner",
      "    - Innermost",
      "",
      "> quoted",
    ].join("\n");

    async function renderDoc(props: Partial<Parameters<typeof ArtifactRenderer>[0]> = {}) {
      h.getArtifact.mockResolvedValue(artifact({ contentType: "markdown" }));
      h.getArtifactVersionSource.mockResolvedValue(doc);
      const utils = render(<ArtifactRenderer data={{ ...base, content_type: "markdown" }} {...props} />);
      await screen.findByRole("heading", { name: "Title" });
      return utils;
    }

    it("indents ordered (10+ items) and nested lists, spaces lines, and pads the box", async () => {
      const { container } = await renderDoc();
      const root = container.querySelector<HTMLElement>(".artifact-markdown")!;
      expect(root).toBeTruthy();
      expect(getComputedStyle(root).lineHeight).toBe("1.65");
      const ol = root.querySelector("ol")!;
      expect(ol.querySelectorAll(":scope > li")).toHaveLength(12);
      // Wide enough for a two- (and three-) digit marker; the reset would leave 0.
      expect(getComputedStyle(ol).paddingLeft).toBe("2.25em");
      const lists = root.querySelectorAll("ul");
      expect(lists).toHaveLength(3);
      for (const ul of lists) expect(getComputedStyle(ul).paddingLeft).toBe("2.25em");
      expect(getComputedStyle(root.querySelector("p")!).marginBottom).toBe("0.9em");
      expect(screen.getByTestId("artifact-markdown-scroll").style.padding).toBe("16px 20px");
    });

    it("the fullscreen modal and the standalone page get a centred, roomier column", async () => {
      await renderDoc();
      fireEvent.click(screen.getByTitle("Fullscreen"));
      const modalRoot = document.querySelectorAll<HTMLElement>(".artifact-markdown")[1];
      expect(modalRoot.classList.contains("artifact-markdown-wide")).toBe(true);
      cleanup();

      await renderDoc({ fill: true });
      expect(document.querySelector(".artifact-markdown")!.classList.contains("artifact-markdown-wide")).toBe(true);
      expect(screen.getByTestId("artifact-markdown-scroll").style.padding).toBe("24px 28px");
    });
  });

  it("honours a maxWidth override for the settings pane", () => {
    render(<ArtifactRenderer data={base} maxWidth="100%" bridgeApi={api()} />);
    expect(screen.getByTestId("artifact-renderer").style.maxWidth).toBe("100%");
  });
});

describe("ArtifactRenderer — the live grant and the port's lifetime", () => {
  it("unmounting closes the host's end of the port (after a tick)", async () => {
    const { container, unmount } = render(<ArtifactRenderer data={base} bridgeApi={api()} />);
    const port = hello(await frameOf(container));
    unmount();
    expect(port.close).not.toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 5));
    expect(port.close).toHaveBeenCalled();
    expect(port.onmessage).toBeNull();
  });

  it("StrictMode's effect re-run does not revoke the live mount", async () => {
    const storage = api();
    const { container } = render(
      <StrictMode>
        <ArtifactRenderer data={base} bridgeApi={storage} />
      </StrictMode>,
    );
    const frame = await frameOf(container);
    const token = tokenOf(frame);
    const port = hello(frame);
    fireEvent.load(frame);
    await new Promise((r) => setTimeout(r, 5));
    expect(port.close).not.toHaveBeenCalled();
    request(port, token, { id: "r1", op: "read", name: "deck.json" });
    await waitFor(() => expect(sent(port)).toHaveLength(2));
    expect(sent(port)[1]).toMatchObject({ id: "r1", ok: true });
  });

  it(`a write re-checks the artifact once the last check is ${ARTIFACT_BRIDGE_WRITE_RECHECK_MS} ms old: lowered to read since mount ⇒ refused, and the badge follows`, async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const storage = api();
    h.getArtifact.mockResolvedValue(artifact({ storageAccess: "readwrite" }));
    const { container } = render(<ArtifactRenderer data={{ ...base, storage_access: "readwrite" }} bridgeApi={storage} />);
    const frame = await frameOf(container);
    const token = tokenOf(frame);
    const port = hello(frame);
    fireEvent.load(frame);
    expect(screen.getByTestId("artifact-key-badge").textContent).toBe("birds · rw");
    h.getArtifact.mockClear();
    // Straight after mounting, the pre-mount judgement is the check: no request.
    request(port, token, { id: "w0", op: "write", name: "deck.json", data: "x" });
    await waitFor(() => expect(sent(port)).toHaveLength(2));
    expect(sent(port)[1]).toMatchObject({ id: "w0", ok: true });
    expect(h.getArtifact).not.toHaveBeenCalled();
    vi.setSystemTime(Date.now() + ARTIFACT_BRIDGE_WRITE_RECHECK_MS);
    h.getArtifact.mockResolvedValue(artifact({ storageAccess: "read" }));
    request(port, token, { id: "w1", op: "write", name: "deck.json", data: "x" });
    await waitFor(() => expect(sent(port)).toHaveLength(3));
    expect(h.getArtifact).toHaveBeenCalledWith("cramhouse");
    expect(sent(port)[2]).toMatchObject({ id: "w1", ok: false, error: expect.stringMatching(/read-only/) });
    expect(storage.write).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByTestId("artifact-key-badge").textContent).toBe("birds · read"));
    // Same frame — a lowered grant is never a remount.
    expect(container.querySelector("iframe")).toBe(frame);
  });

  it(`the page becoming visible re-checks — at most once per ${ARTIFACT_BRIDGE_READ_RECHECK_MS} ms for all bubbles of an artifact: deleted since ⇒ no access, no badge`, async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { container } = render(
      <>
        <ArtifactRenderer data={base} bridgeApi={api()} />
        <ArtifactRenderer data={{ ...base, caption: "again" }} bridgeApi={api()} />
      </>,
    );
    await waitFor(() => expect(container.querySelectorAll("iframe")).toHaveLength(2));
    for (const frame of container.querySelectorAll("iframe")) {
      hello(frame);
      fireEvent.load(frame);
    }
    const visible = () =>
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
    h.getArtifact.mockClear();
    // Inside the window of the pre-mount judgement: switching costs nothing.
    visible();
    visible();
    await new Promise((r) => setTimeout(r, 5));
    expect(h.getArtifact).not.toHaveBeenCalled();
    vi.setSystemTime(Date.now() + ARTIFACT_BRIDGE_READ_RECHECK_MS);
    h.getArtifact.mockRejectedValue(new Error("Artifact not found: cramhouse"));
    visible();
    visible();
    await waitFor(() => expect(screen.queryAllByTestId("artifact-key-badge")).toHaveLength(0));
    // Two bubbles, two switches: one request.
    expect(h.getArtifact).toHaveBeenCalledTimes(1);
  });
});

/**
 * A render in a chat runs on that chat's authority: before mounting and on
 * every re-check its grant is capped by the chat's live permissions
 * (artifactPolicyCeiling), so File Write denied — or lowered while it runs —
 * stops writes and deletes before they reach the storage API.
 */
describe("ArtifactRenderer — a render in a chat is held to that chat's live permissions", () => {
  const ALLOW_ALL: DefaultPermissions = {
    fileRead: "allow",
    fileWrite: "allow",
    codeExecution: "allow",
    webAccess: "allow",
    browserControl: "deny",
    computerControl: "deny",
    sandboxControl: "deny",
  };
  const READ_ONLY: DefaultPermissions = { ...ALLOW_ALL, fileWrite: "deny", codeExecution: "deny", webAccess: "deny" };
  const rw: RenderArtifactToolResult = { ...base, storage_access: "readwrite", storage_write_approved: true };
  const chat = { kind: "chat", chatId: "chat-1" } as const;

  async function mounted(owner: { kind: "chat"; chatId?: string }, data: RenderArtifactToolResult = rw) {
    const storage = api();
    const { container } = render(<ArtifactRenderer data={data} bridgeApi={storage} owner={owner} />);
    const frame = await frameOf(container);
    const token = tokenOf(frame);
    const port = hello(frame);
    fireEvent.load(frame);
    return { storage, port, token, frame, container };
  }

  it("File Write denied: mounted read-only — writes and deletes refused and never reach the API, reads still work", async () => {
    h.getChatPermissions.mockResolvedValue(READ_ONLY);
    const { storage, port, token } = await mounted(chat);
    expect(h.getChatPermissions).toHaveBeenCalledWith("chat-1");
    expect(sent(port)[0]).toMatchObject({ storageKey: "birds", access: "read" });
    request(port, token, { id: "w1", op: "write", name: "deck.json", data: "x" });
    request(port, token, { id: "d1", op: "delete", name: "deck.json" });
    request(port, token, { id: "r1", op: "read", name: "deck.json" });
    await waitFor(() => expect(sent(port)).toHaveLength(4));
    const replies = Object.fromEntries(
      sent(port)
        .slice(1)
        .map((m) => [m.id, m]),
    );
    expect(replies.w1).toMatchObject({ ok: false });
    expect(replies.d1).toMatchObject({ ok: false });
    expect(replies.r1).toMatchObject({ ok: true, result: "hello" });
    expect(storage.write).not.toHaveBeenCalled();
    expect(storage.remove).not.toHaveBeenCalled();
  });

  it("allow-all: writes and deletes go through as before", async () => {
    h.getChatPermissions.mockResolvedValue(ALLOW_ALL);
    const { storage, port, token } = await mounted(chat);
    expect(sent(port)[0]).toMatchObject({ access: "readwrite" });
    request(port, token, { id: "w1", op: "write", name: "deck.json", data: "x" });
    await waitFor(() => expect(sent(port)).toHaveLength(2));
    request(port, token, { id: "d1", op: "delete", name: "deck.json" });
    await waitFor(() => expect(sent(port)).toHaveLength(3));
    expect(sent(port).slice(1)).toEqual([expect.objectContaining({ id: "w1", ok: true }), expect.objectContaining({ id: "d1", ok: true })]);
    expect(storage.write).toHaveBeenCalledTimes(1);
    expect(storage.remove).toHaveBeenCalledTimes(1);
  });

  it(`File Write lowered to deny while it runs: the next write and delete after ${ARTIFACT_BRIDGE_WRITE_RECHECK_MS} ms are refused with no API call`, async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    h.getChatPermissions.mockResolvedValue(ALLOW_ALL);
    const { storage, port, token, frame, container } = await mounted(chat);
    request(port, token, { id: "w0", op: "write", name: "deck.json", data: "x" });
    await waitFor(() => expect(sent(port)).toHaveLength(2));
    expect(sent(port)[1]).toMatchObject({ id: "w0", ok: true });

    vi.setSystemTime(Date.now() + ARTIFACT_BRIDGE_WRITE_RECHECK_MS);
    h.getChatPermissions.mockResolvedValue(READ_ONLY);
    request(port, token, { id: "w1", op: "write", name: "deck.json", data: "x" });
    await waitFor(() => expect(sent(port)).toHaveLength(3));
    request(port, token, { id: "d1", op: "delete", name: "deck.json" });
    await waitFor(() => expect(sent(port)).toHaveLength(4));
    expect(sent(port)[2]).toMatchObject({ id: "w1", ok: false, error: expect.stringMatching(/read-only/) });
    expect(sent(port)[3]).toMatchObject({ id: "d1", ok: false });
    expect(storage.write).toHaveBeenCalledTimes(1);
    expect(storage.remove).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByTestId("artifact-key-badge").textContent).toBe("birds · read"));
    expect(container.querySelector("iframe")).toBe(frame);
  });

  it("File Write ask: a render from before the marker existed is read-only; one granted through File Write writes", async () => {
    h.getChatPermissions.mockResolvedValue({ ...ALLOW_ALL, fileWrite: "ask" });
    const legacy = await mounted(chat, { ...rw, storage_write_approved: undefined });
    expect(sent(legacy.port)[0]).toMatchObject({ access: "read" });
    cleanup();
    chatPolicyLookup.clear();
    const approved = await mounted(chat);
    expect(sent(approved.port)[0]).toMatchObject({ access: "readwrite" });
  });

  it("a chat render with no chat id gets no storage, and the policy is never fetched", async () => {
    const { port } = await mounted({ kind: "chat" });
    expect(sent(port)[0]).toMatchObject({ access: "none" });
    expect(h.getChatPermissions).not.toHaveBeenCalled();
  });

  it("a chat the API says does not exist gets no storage", async () => {
    h.getChatPermissions.mockRejectedValue(new Error("Chat not found"));
    const { port } = await mounted(chat);
    expect(sent(port)[0]).toMatchObject({ access: "none" });
  });

  it("failing to look at the chat's permissions refuses the mount (fail closed)", async () => {
    h.getChatPermissions.mockRejectedValue(new Error("Failed to get chat permissions"));
    const { container } = render(<ArtifactRenderer data={rw} bridgeApi={api()} owner={chat} />);
    await waitFor(() => expect(container.textContent).toMatch(/could not check this chat's permissions/));
    expect(container.querySelector("iframe")).toBeNull();
  });

  it("an unbound render in a chat needs no policy check", async () => {
    const { port } = await mounted(chat, { ...base, storage_key: undefined, storage_access: "none" });
    expect(sent(port)[0]).toMatchObject({ access: "none" });
    expect(h.getChatPermissions).not.toHaveBeenCalled();
  });

  it("the user's own viewer (default owner) is not capped by any chat", async () => {
    h.getChatPermissions.mockResolvedValue(READ_ONLY);
    const storage = api();
    const { container } = render(<ArtifactRenderer data={rw} bridgeApi={storage} />);
    const port = hello(await frameOf(container));
    expect(sent(port)[0]).toMatchObject({ access: "readwrite" });
    expect(h.getChatPermissions).not.toHaveBeenCalled();
  });
});

describe("ArtifactRenderer — the standalone page's link and fill layout", () => {
  const linkOf = async () => (await screen.findByTestId("artifact-standalone-link")) as HTMLAnchorElement;

  it("a bound chat render links to its key and pinned version, in a new tab, with no access in the href", async () => {
    render(<ArtifactRenderer data={{ ...base, storage_access: "readwrite" }} bridgeApi={api()} />);
    const link = await linkOf();
    expect(link.getAttribute("href")).toBe("/a/cramhouse?key=birds&v=3");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toMatch(/\bnoopener\b/);
    expect(link.getAttribute("href")).not.toMatch(/access|write|rw/i);
  });

  it("standaloneLatest leaves the version out, so the link follows the current version", async () => {
    render(<ArtifactRenderer data={base} bridgeApi={api()} standaloneLatest />);
    expect((await linkOf()).getAttribute("href")).toBe("/a/cramhouse?key=birds");
  });

  it("an unbound render of an artifact that can take a key links without one", async () => {
    render(<ArtifactRenderer data={{ ...base, storage_key: undefined, storage_access: "none" }} bridgeApi={api()} />);
    expect((await linkOf()).getAttribute("href")).toBe("/a/cramhouse?v=3");
  });

  it("no link for an artifact that takes no storage and is unbound, nor for a refused render", async () => {
    h.getArtifact.mockResolvedValue(artifact({ storageAccess: "none" }));
    const { container } = render(<ArtifactRenderer data={{ ...base, storage_key: undefined, storage_access: "none" }} bridgeApi={api()} />);
    await frameOf(container);
    expect(screen.queryByTestId("artifact-standalone-link")).toBeNull();
    cleanup();
    h.getArtifact.mockResolvedValue(artifact({ versions: [] }));
    render(<ArtifactRenderer data={base} bridgeApi={api()} />);
    await screen.findByRole("alert");
    expect(screen.queryByTestId("artifact-standalone-link")).toBeNull();
  });

  it("fill: no header, link or fullscreen button; the frame fills the box; a display_mode of fullscreen is ignored", async () => {
    const { container } = render(<ArtifactRenderer data={{ ...base, display_mode: "fullscreen" }} bridgeApi={api()} fill />);
    const frame = await frameOf(container);
    fireEvent.load(frame);
    expect(frame.style.width).toBe("100%");
    expect(frame.style.height).toBe("100%");
    expect(screen.queryByTestId("artifact-key-badge")).toBeNull();
    expect(screen.queryByTestId("artifact-standalone-link")).toBeNull();
    expect(screen.queryByTitle("Fullscreen")).toBeNull();
    expect(screen.queryByTestId("artifact-fullscreen-backdrop")).toBeNull();
  });

  it("reports the live access: none before mounting, the grant once mounted, and a live lowering", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const onAccessChange = vi.fn();
    const storage = api();
    const { container } = render(<ArtifactRenderer data={{ ...base, storage_access: "readwrite" }} bridgeApi={storage} fill onAccessChange={onAccessChange} />);
    expect(onAccessChange).toHaveBeenLastCalledWith("none");
    const frame = await frameOf(container);
    const token = tokenOf(frame);
    const port = hello(frame);
    expect(onAccessChange).toHaveBeenLastCalledWith("readwrite");
    vi.setSystemTime(Date.now() + ARTIFACT_BRIDGE_WRITE_RECHECK_MS);
    h.getArtifact.mockResolvedValue(artifact({ storageAccess: "read" }));
    request(port, token, { id: "w1", op: "write", name: "deck.json", data: "x" });
    await waitFor(() => expect(onAccessChange).toHaveBeenLastCalledWith("read"));
    expect(storage.write).not.toHaveBeenCalled();
  });
});
