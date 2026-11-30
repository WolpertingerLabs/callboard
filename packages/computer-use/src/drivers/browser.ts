import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createHash, randomUUID } from "node:crypto";
import type { BrowserContext, CDPSession, Page } from "playwright";
import { ComputerUseError, type Driver, type DriverSession, type Action } from "../contracts.js";
import { actionSchema } from "../validation.js";

export interface BrowserDriverOptions {
  headless?: boolean;
  /** Operator-selected executable only; not accepted from tool arguments. Never downloaded. */
  executablePath?: string;
  viewport?: { width: number; height: number };
  /** Default offline. Unrestricted requires operator consent; browser routing is NOT an OS firewall. */
  network?: "offline" | "unrestricted" | "externally-confined";
  /** Optional additional request filter, not a DNS/egress security boundary. Errors deny. */
  allowRequest?: (url: string) => boolean | Promise<boolean>;
}
/**
 * Where the document and the visual viewport are scrolled. Runs in an
 * isolated world, so the page's own script cannot patch what it reads (each
 * world has its own DOM prototypes).
 */
const SCROLL_SCRIPT = `(() => {
  const se = document.scrollingElement;
  const vv = window.visualViewport;
  return JSON.stringify([window.scrollX, window.scrollY, se ? se.scrollLeft : 0, se ? se.scrollTop : 0, vv ? [vv.offsetLeft, vv.offsetTop, vv.scale] : null]);
})()`;
const ACTIVE_ELEMENT = "function () { return this.activeElement; }";
interface CdpFrame {
  id: string;
  loaderId: string;
  url: string;
}
interface CdpFrameTree {
  frame: CdpFrame;
  childFrames?: CdpFrameTree[];
}
interface CdpNode {
  backendNodeId: number;
  nodeName: string;
  frameId?: string;
  shadowRoots?: { backendNodeId: number; shadowRootType?: string }[];
}
/** The DOM snapshots of this many recent captures are kept, for hitTest (only the newest frame is actionable). */
const KEPT_CAPTURES = 2;
/**
 * What an element means, for the hit test: its own text and labelling
 * attributes, and the text of the row it belongs to — the nearest row-level
 * ancestor (itself included): a table row, a list item, an option, a tree
 * item, an ARIA row; never a cell, which in a table of actions holds only
 * "Delete". Failing a row within CONTAINER_DEPTH levels, the nearest ancestor
 * that adds anything to its own text, if that is at most CONTAINER_TEXT
 * characters. An index-keyed list or a recycled table row re-rendered in
 * place keeps the button's node and box but not this; nor does a button
 * relabelled in place. A row is recorded as its first ROW_PREFIX characters,
 * its length and a hash of its text up to ROW_TEXT characters, so a long row
 * still counts. Own text is cut at OWN_TEXT characters.
 */
const OWN_TEXT = 256;
const CONTAINER_TEXT = 1024;
const CONTAINER_DEPTH = 12;
const ROW_PREFIX = 512;
const ROW_TEXT = 65536;
const LABEL_ATTRIBUTES = ["role", "aria-label", "aria-labelledby", "title", "alt", "type", "name", "placeholder", "href"];
/**
 * State an element carries outside its text: `class`, `style` and every
 * `data-*` attribute, sorted, at most STATE_TEXT characters. A button turned
 * into a red "danger" one, or re-pointed at another record by a data
 * attribute, without a word of text changing.
 */
const STATE_TEXT = 512;
const ROW_TAGS = ["TR", "LI", "OPTION", "DT", "DD"];
const ROW_ROLES = ["row", "listitem", "option", "treeitem", "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "article"];
/** FNV-1a over UTF-16 code units. Also injected (by its source) into the page's isolated world, so both sides hash alike. */
function fnv(t: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < t.length; i++) {
    h ^= t.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16);
}
const SKIP_TEXT = ["STYLE", "SCRIPT", "TEMPLATE", "NOSCRIPT"];
/** The same reading, run on the live node in an isolated world. Compared only with itself. */
const MEANING_FUNCTION = `function () {
  const OWN = ${OWN_TEXT}, CONTAINER = ${CONTAINER_TEXT}, DEPTH = ${CONTAINER_DEPTH};
  const LABELS = ${JSON.stringify(LABEL_ATTRIBUTES)}, ROW_TAGS = ${JSON.stringify(ROW_TAGS)}, ROW_ROLES = ${JSON.stringify(ROW_ROLES)}, SKIP = ${JSON.stringify(SKIP_TEXT)};
  const text = (node, max) => {
    let out = "";
    const walk = (n) => {
      if (out.length > max * 4) return;
      if (n.nodeType === 3) { out += n.nodeValue; return; }
      if (n.nodeType === 1 && SKIP.includes(n.nodeName)) return;
      for (let c = n.firstChild; c; c = c.nextSibling) walk(c);
    };
    walk(node);
    return out.replace(/\\s+/g, " ").trim();
  };
  const parent = (n) => n.parentElement || (n.parentNode && n.parentNode.host) || null;
  const el = this.nodeType === 1 ? this : parent(this);
  if (!el) return "";
  const own = text(el, OWN).slice(0, OWN);
  const labels = LABELS.map((a) => el.getAttribute(a) || "");
  const state = Array.from(el.attributes, (a) => a.name)
    .filter((n) => n === "class" || n === "style" || n.startsWith("data-"))
    .sort()
    .map((n) => n + "=" + el.getAttribute(n))
    .join("\\n")
    .slice(0, ${STATE_TEXT});
  const fnv = ${fnv.toString()};
  let container = null;
  for (let n = el, d = 0; n && d <= DEPTH; d++, n = parent(n)) {
    if (n.nodeType === 1 && (ROW_TAGS.includes(n.nodeName) || ROW_ROLES.includes(n.getAttribute("role") || ""))) {
      const t = text(n, ${ROW_TEXT / 4}).slice(0, ${ROW_TEXT});
      container = ["row", n.nodeName, t.slice(0, ${ROW_PREFIX}), t.length, fnv(t)];
      break;
    }
  }
  if (!container)
    for (let n = parent(el), d = 0; n && d < DEPTH; d++, n = parent(n)) {
      const t = text(n, CONTAINER);
      if (t.length > CONTAINER) break;
      if (t !== own) { container = [n.nodeName, t]; break; }
    }
  return JSON.stringify([el.nodeName, labels, state, own, container]);
}`;
/** A DOM snapshot, kept per capture: each document's nodes, with their boxes. */
interface SnapshotDocument {
  nodes: { parentIndex?: number[]; nodeType?: number[]; nodeName?: number[]; nodeValue?: number[]; backendNodeId?: number[]; attributes?: number[][] };
  layout: { nodeIndex: number[]; bounds: number[][] };
  frameId: number;
}
interface Snapshot {
  strings: string[];
  documents: SnapshotDocument[];
  /** `frame:backendNodeId` → [document, node index, box]. */
  index: Map<string, [number, number, string]>;
  children: Map<number, number[][]>;
}
function indexSnapshot(raw: { documents: SnapshotDocument[]; strings: string[] }): Snapshot {
  const index = new Map<string, [number, number, string]>();
  raw.documents.forEach((doc, d) => {
    const frame = raw.strings[doc.frameId] ?? "";
    const ids = doc.nodes.backendNodeId ?? [];
    doc.layout.nodeIndex.forEach((node, i) => {
      const key = `${frame}:${ids[node]}`;
      if (!index.has(key)) index.set(key, [d, node, (doc.layout.bounds[i] ?? []).map((v) => Math.round(v)).join(",")]);
    });
  });
  return { strings: raw.strings, documents: raw.documents, index, children: new Map() };
}
/** {@link MEANING_FUNCTION}'s reading of a node, from a snapshot instead of the live DOM. */
function snapshotMeaning(snap: Snapshot, d: number, node: number): string {
  const doc = snap.documents[d]!;
  const str = (i: number | undefined) => (i === undefined || i < 0 ? "" : (snap.strings[i] ?? ""));
  const type = (i: number) => doc.nodes.nodeType?.[i];
  const name = (i: number) => str(doc.nodes.nodeName?.[i]).toUpperCase();
  const parentOf = (i: number) => doc.nodes.parentIndex?.[i] ?? -1;
  let children = snap.children.get(d);
  if (!children) {
    children = [];
    (doc.nodes.parentIndex ?? []).forEach((p, i) => {
      if (p >= 0) (children![p] ??= []).push(i);
    });
    snap.children.set(d, children);
  }
  const text = (i: number, max: number) => {
    let out = "";
    const walk = (n: number) => {
      if (out.length > max * 4) return;
      if (type(n) === 3) {
        out += str(doc.nodes.nodeValue?.[n]);
        return;
      }
      if (type(n) === 1 && SKIP_TEXT.includes(name(n))) return;
      for (const c of children![n] ?? []) walk(c);
    };
    walk(i);
    return out.replace(/\s+/g, " ").trim();
  };
  const attribute = (i: number, wanted: string) => {
    const pairs = doc.nodes.attributes?.[i] ?? [];
    for (let k = 0; k + 1 < pairs.length; k += 2) if (str(pairs[k]) === wanted) return str(pairs[k + 1]);
    return "";
  };
  const el = type(node) === 1 ? node : parentOf(node);
  if (el < 0) return "";
  const own = text(el, OWN_TEXT).slice(0, OWN_TEXT);
  const labels = LABEL_ATTRIBUTES.map((a) => attribute(el, a));
  const pairs = doc.nodes.attributes?.[el] ?? [];
  const names: string[] = [];
  for (let k = 0; k + 1 < pairs.length; k += 2) {
    const n = str(pairs[k]);
    if (n === "class" || n === "style" || n.startsWith("data-")) names.push(n);
  }
  const state = names
    .sort()
    .map((n) => `${n}=${attribute(el, n)}`)
    .join("\n")
    .slice(0, STATE_TEXT);
  let container: unknown[] | null = null;
  for (let n = el, depth = 0; n >= 0 && depth <= CONTAINER_DEPTH; depth++, n = parentOf(n)) {
    if (type(n) === 1 && (ROW_TAGS.includes(name(n)) || ROW_ROLES.includes(attribute(n, "role")))) {
      const t = text(n, ROW_TEXT / 4).slice(0, ROW_TEXT);
      container = ["row", name(n), t.slice(0, ROW_PREFIX), t.length, fnv(t)];
      break;
    }
  }
  let n = parentOf(el);
  for (let depth = 0; !container && n >= 0 && depth < CONTAINER_DEPTH; depth++, n = parentOf(n)) {
    if (type(n) !== 1) continue;
    const t = text(n, CONTAINER_TEXT);
    if (t.length > CONTAINER_TEXT) break;
    if (t !== own) {
      container = [name(n), t];
      break;
    }
  }
  return JSON.stringify([name(el), labels, state, own, container]);
}
/** Frame id → document identity (loader id and URL), every in-process frame of a frame tree. */
function framesOf(tree: CdpFrameTree, into = new Map<string, string>()): Map<string, string> {
  into.set(tree.frame.id, `${tree.frame.loaderId}|${tree.frame.url}`);
  for (const child of tree.childFrames ?? []) framesOf(child, into);
  return into;
}
export function createBrowserDriver(options: BrowserDriverOptions = {}): Driver {
  const config = { ...options, viewport: { ...(options.viewport ?? { width: 1280, height: 800 }) } };
  if (
    !Number.isInteger(config.viewport.width) ||
    !Number.isInteger(config.viewport.height) ||
    config.viewport.width < 1 ||
    config.viewport.height < 1 ||
    config.viewport.width > 4096 ||
    config.viewport.height > 4096
  )
    throw new ComputerUseError("invalid_request");
  const network = config.network ?? "offline";
  if (!["offline", "unrestricted", "externally-confined"].includes(network)) throw new ComputerUseError("invalid_request");
  const probe: Driver["probe"] = async () => {
    if (!["linux", "darwin", "win32"].includes(process.platform) || !["x64", "arm64"].includes(process.arch)) {
      return {
        available: false,
        kind: "browser",
        capabilities: [],
        reason: `Unsupported Chromium platform ${process.platform}/${process.arch}; configure a qualified external driver`,
      };
    }
    const playwright = await import("playwright").catch(() => undefined);
    if (!playwright) {
      return {
        available: false,
        kind: "browser",
        capabilities: [],
        reason: "Optional playwright dependency is not installed or resolvable; install it on the service host to enable browser control",
      };
    }
    // `||`, not `??`: an operator's empty CALLBOARD_BROWSER_EXECUTABLE must resolve
    // playwright's own path rather than reporting access("") as a resolution failure.
    let executablePath = config.executablePath || undefined;
    try {
      executablePath ??= playwright.chromium.executablePath();
      await access(executablePath);
    } catch {
      return {
        available: false,
        kind: "browser",
        capabilities: [],
        reason: `Chromium executable ${executablePath ? "not found" : "path could not be resolved by playwright"}; run "npx playwright install chromium" or configure an explicit executablePath (no automatic downloads)`,
        // A version-pinned miss (playwright's pin moving to a build the host has
        // not provisioned) is indistinguishable from a missing dependency without
        // the path, but the path is host layout: operator surfaces only.
        ...(executablePath ? { operatorDetail: `Checked ${executablePath}` } : {}),
      };
    }
    return {
      available: true,
      kind: "browser",
      capabilities: ["screenshot", "pointer", "keyboard", "navigation", "persistent-session"],
      reason: "Executable found; sandbox support and launch/runtime qualification occur on open",
    };
  };
  return {
    kind: "browser",
    probe,
    async open({ signal, onTargetChanged }) {
      signal.throwIfAborted();
      const { chromium } = await import("playwright");
      const profile = await mkdtemp(join(tmpdir(), "computer-use-browser-"));
      let context: BrowserContext | undefined;
      let closed = false;
      let active: Page;
      const buttons = new Set<"left" | "middle" | "right">();
      const keys = new Set<string>();
      const close = async () => {
        if (closed) return;
        closed = true;
        try {
          await context?.close();
        } finally {
          await rm(profile, { recursive: true, force: true });
        }
      };
      const abortOpen = () => {
        void close().catch(() => {});
      };
      signal.addEventListener("abort", abortOpen, { once: true });
      try {
        context = await chromium
          .launchPersistentContext(profile, {
            // Playwright otherwise defaults to --no-sandbox. Never weaken this on failure.
            chromiumSandbox: true,
            headless: config.headless ?? true,
            executablePath: config.executablePath,
            viewport: config.viewport,
            deviceScaleFactor: 1,
            acceptDownloads: false,
            serviceWorkers: "block",
            permissions: [],
            timeout: 25000,
            args: ["--disable-background-networking", "--disable-component-update", "--disable-extensions"],
          })
          .catch(() => {
            if (signal.aborted) throw new ComputerUseError("cancelled");
            // Do not expose raw browser diagnostics (paths, environment, or page data).
            throw new ComputerUseError(
              "unsupported",
              "Sandboxed Chromium launch failed. Provision a supported browser and its OS libraries; on Linux use a non-root user and permit Chromium's sandbox (user namespaces/seccomp or a supported sandbox helper). No unsandboxed fallback is permitted.",
            );
          });
        // Abort while launching may precede context creation; always close the late context.
        if (signal.aborted || closed) {
          await context.close();
          await rm(profile, { recursive: true, force: true });
          throw new ComputerUseError("cancelled");
        }
        context.setDefaultTimeout(10000);
        context.setDefaultNavigationTimeout(20000);
        await context.setOffline(network === "offline");
        await context.route("**/*", async (route) => {
          let permitted = false;
          try {
            const url = new URL(route.request().url());
            permitted =
              !closed && network !== "offline" && ["http:", "https:"].includes(url.protocol) && (!config.allowRequest || (await config.allowRequest(url.href)));
          } catch {
            /* Deny unknown protocols and failed policy. */
          }
          try {
            if (permitted && !closed) await route.continue();
            else await route.abort();
          } catch {
            /* Context may be closing. */
          }
        });
        await context.routeWebSocket("**/*", (ws) => ws.close());
        active = context.pages()[0] ?? (await context.newPage());
        const configure = (page: Page) => {
          // Playwright fires this for every iframe too; only a top-level
          // navigation moves the pixels an observed frame was captured from.
          // Invalidating on ad/embed iframes made observe → act permanently stale.
          page.on("framenavigated", (frame) => {
            if (frame === page.mainFrame()) onTargetChanged?.();
          });
          page.on("close", () => onTargetChanged?.());
          page.on("dialog", (dialog) => {
            void dialog.dismiss().catch(() => {});
          });
          page.on("download", (download) => {
            void download.cancel().catch(() => {});
          });
        };
        configure(active);
        context.on("page", (page) => {
          onTargetChanged?.();
          configure(page);
          active = page;
        });
        // A page's identity for the fingerprint: a page swapped for another is a different screen even at the same URL.
        const pageIds = new WeakMap<Page, string>();
        const pageId = (p: Page) => {
          let id = pageIds.get(p);
          if (!id) pageIds.set(p, (id = randomUUID()));
          return id;
        };
        /**
         * A CDP session on a cross-origin (out-of-process) frame of `p`, by
         * frame id, for what the page's own session cannot see into. Playwright
         * gives a session only to such frames, and its frame objects don't
         * carry CDP ids, so each candidate is asked for its own id.
         */
        const frameSession = async (p: Page, frameId: string): Promise<CDPSession | undefined> => {
          for (const frame of p.frames()) {
            if (frame === p.mainFrame()) continue;
            let session: CDPSession | undefined;
            try {
              session = await context!.newCDPSession(frame);
              const { frameTree } = (await session.send("Page.getFrameTree")) as { frameTree: CdpFrameTree };
              if (frameTree.frame.id === frameId) return session;
            } catch {
              /* Not an out-of-process frame. */
            }
            await session?.detach().catch(() => {});
          }
          return undefined;
        };
        /**
         * The element with focus, followed down through shadow roots (open and
         * closed alike: CDP is not bound by "closed"), same-origin frames and
         * cross-origin frames, as the chain of backend node ids — an identity
         * the page cannot forge, and which a keyed re-render or a structurally
         * identical twin does not share.
         */
        const focusChain = async (p: Page, root: CDPSession, frames: Map<string, string>): Promise<string[]> => {
          const chain: string[] = [];
          const opened: CDPSession[] = [];
          try {
            let session = root;
            let frameId = [...frames.keys()][0]!;
            let { executionContextId } = await session.send("Page.createIsolatedWorld", { frameId, worldName: "computer-use-identity" });
            let current = (await session.send("Runtime.evaluate", { expression: "document.activeElement", contextId: executionContextId })).result;
            for (let depth = 0; current?.objectId && depth < 16; depth++) {
              const { node } = (await session.send("DOM.describeNode", { objectId: current.objectId, pierce: true, depth: 1 })) as { node: CdpNode };
              chain.push(`${frameId}:${node.backendNodeId}:${node.nodeName}`);
              const shadow = node.shadowRoots?.find((r) => r.shadowRootType !== "user-agent");
              if (shadow) {
                const resolved = await session.send("DOM.resolveNode", { backendNodeId: shadow.backendNodeId, executionContextId });
                const inner = resolved.object.objectId
                  ? (await session.send("Runtime.callFunctionOn", { objectId: resolved.object.objectId, functionDeclaration: ACTIVE_ELEMENT })).result
                  : undefined;
                if (inner?.objectId) {
                  current = inner;
                  continue;
                }
              }
              if ((node.nodeName === "IFRAME" || node.nodeName === "FRAME") && node.frameId) {
                frameId = node.frameId;
                chain.push(`frame:${frameId}:${frames.get(frameId) ?? ""}`);
                try {
                  // In-process: an isolated world in the child frame, on the same session.
                  ({ executionContextId } = await session.send("Page.createIsolatedWorld", { frameId, worldName: "computer-use-identity" }));
                } catch {
                  const child = await frameSession(p, frameId);
                  if (!child) {
                    chain.push("unreachable");
                    break;
                  }
                  opened.push(child);
                  session = child;
                  const { frameTree } = (await session.send("Page.getFrameTree")) as { frameTree: CdpFrameTree };
                  chain.push(`document:${frameTree.frame.loaderId}|${frameTree.frame.url}`);
                  ({ executionContextId } = await session.send("Page.createIsolatedWorld", { frameId, worldName: "computer-use-identity" }));
                }
                current = (await session.send("Runtime.evaluate", { expression: "document.activeElement", contextId: executionContextId })).result;
                continue;
              }
              break;
            }
          } finally {
            for (const session of opened) await session.detach().catch(() => {});
          }
          return chain;
        };
        /**
         * The document identity a frame is paired with (see Frame.fingerprint):
         * the page, the main frame's document (its loader id changes on every
         * new document, which page script cannot forge, unlike a marker it
         * could read and copy), its URL (a same-document route change counts),
         * focus and scroll. Other child frames are left out on purpose: ad and
         * embed iframes reload on their own, and their pixels are compared
         * anyway — and what is under an input point is checked by hitTest.
         */
        const state = async (p: Page, cdp: CDPSession): Promise<string> => {
          const { frameTree } = (await cdp.send("Page.getFrameTree")) as { frameTree: CdpFrameTree };
          const frames = framesOf(frameTree);
          const { executionContextId } = await cdp.send("Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: "computer-use-identity" });
          const scroll = await cdp.send("Runtime.evaluate", { expression: SCROLL_SCRIPT, contextId: executionContextId, returnByValue: true });
          if (scroll.exceptionDetails || typeof scroll.result.value !== "string") throw new Error("state unavailable");
          const focus = await focusChain(p, cdp, frames);
          return createHash("sha256")
            .update(JSON.stringify([pageId(p), frameTree.frame.id, frameTree.frame.loaderId, frameTree.frame.url, scroll.result.value, focus]))
            .digest("hex");
        };
        /**
         * A DOM snapshot: every laid-out node's box, and the tree with its
         * text, keyed by frame and backend node id. Kept per capture so
         * hitTest can ask: was what is under this point now already there, in
         * the same place and meaning the same, when the frame was captured? A
         * keyed reorder of identical rows moves the boxes; an overlay added
         * later was not there at all; a row re-rendered in place changes what
         * its button means. About a second on a page of ~150k nodes, so it is
         * taken only for a verifiable capture.
         */
        const snapshot = async (cdp: CDPSession): Promise<Snapshot> =>
          indexSnapshot((await cdp.send("DOMSnapshot.captureSnapshot", { computedStyles: [] })) as { documents: SnapshotDocument[]; strings: string[] });
        /**
         * One CDP session per page for hit tests, kept open (with the DOM
         * domain enabled) so the last hit test before an input costs a couple
         * of round trips rather than a new session.
         */
        const hitSessions = new WeakMap<Page, Promise<CDPSession>>();
        const hitSession = (p: Page): Promise<CDPSession> => {
          let session = hitSessions.get(p);
          if (!session) {
            session = context!.newCDPSession(p).then(async (s) => {
              await s.send("DOM.enable");
              return s;
            });
            session.catch(() => hitSessions.delete(p));
            hitSessions.set(p, session);
          }
          return session;
        };
        const captures = new Map<string, Snapshot>();
        const keep = (snap: Snapshot): string => {
          const id = randomUUID();
          captures.set(id, snap);
          while (captures.size > KEPT_CAPTURES) captures.delete(captures.keys().next().value!);
          return id;
        };
        const page = () => {
          if (closed) throw new ComputerUseError("stopped");
          if (active.isClosed()) {
            const next = context!.pages().find((p) => !p.isClosed());
            if (!next) throw new ComputerUseError("stopped");
            active = next;
          }
          return active;
        };
        const releaseInput = async () => {
          if (!context || closed) return;
          // Release on every page: a popup can change active while a drag is in progress.
          for (const p of context.pages()) {
            for (const b of buttons) await p.mouse.up({ button: b }).catch(() => {});
            for (const k of keys) await p.keyboard.up(k).catch(() => {});
          }
          buttons.clear();
          keys.clear();
        };
        const run = async <T>(sig: AbortSignal, fn: () => Promise<T>): Promise<T> => {
          sig.throwIfAborted();
          const abort = () => {
            void releaseInput().catch(() => {});
          };
          sig.addEventListener("abort", abort, { once: true });
          try {
            const result = await fn();
            sig.throwIfAborted();
            return result;
          } finally {
            sig.removeEventListener("abort", abort);
            await releaseInput();
          }
        };
        const session: DriverSession = {
          releaseInput,
          close,
          observe: (sig, options) =>
            run(sig, async () => {
              const p = page();
              if (!options?.identity) {
                // Not to be verified: just the pixels, as before any of this.
                const png = await p.screenshot({ type: "png", timeout: 10000 });
                return {
                  data: png.toString("base64"),
                  mimeType: "image/png",
                  width: config.viewport.width,
                  height: config.viewport.height,
                  capturedAt: Date.now(),
                  url: p.url(),
                };
              }
              // Read before and after the capture: if they differ, the pixels
              // are paired with neither, so the fingerprint is one nothing will
              // ever match. A failure to read it fails closed the same way; the
              // observation itself still succeeds.
              let fingerprint = `unavailable:${randomUUID()}`;
              let cdp: CDPSession | undefined;
              let before: string | undefined;
              try {
                cdp = await context!.newCDPSession(p);
                await cdp.send("DOM.enable");
                before = await state(p, cdp);
              } catch {
                /* Fails closed below. */
              }
              const png = await p.screenshot({ type: "png", timeout: 10000 });
              let captureId: string | undefined;
              try {
                if (cdp && before) {
                  const after = await state(p, cdp);
                  if (!options.transient) captureId = keep(await snapshot(cdp));
                  if (after === before) fingerprint = before;
                }
              } catch {
                /* Stays unavailable; no layout kept, so a hitTest against this capture fails closed. */
              } finally {
                await cdp?.detach().catch(() => {});
              }
              return {
                fingerprint,
                ...(captureId ? { captureId } : {}),
                data: png.toString("base64"),
                mimeType: "image/png",
                width: config.viewport.width,
                height: config.viewport.height,
                capturedAt: Date.now(),
                url: p.url(),
              };
            }),
          hitTest: async (points, captureId, sig) => {
            sig.throwIfAborted();
            const p = page();
            const cdp = await hitSession(p);
            const opened: CDPSession[] = [];
            try {
              const { frameTree } = (await cdp.send("Page.getFrameTree")) as { frameTree: CdpFrameTree };
              const frames = framesOf(frameTree);
              const then = captureId ? captures.get(captureId) : undefined;
              // The snapshot is needed only to check placement against a capture.
              const now = captureId ? await snapshot(cdp) : undefined;
              /** The live reading of a node's meaning, in an isolated world of its frame on `session`. */
              const meaning = async (session: CDPSession, frameId: string, backendNodeId: number): Promise<string> => {
                const { executionContextId } = await session.send("Page.createIsolatedWorld", { frameId, worldName: "computer-use-identity" });
                const { object } = await session.send("DOM.resolveNode", { backendNodeId, executionContextId });
                if (!object.objectId) return "";
                const read = await session.send("Runtime.callFunctionOn", {
                  objectId: object.objectId,
                  functionDeclaration: MEANING_FUNCTION,
                  returnByValue: true,
                });
                if (read.exceptionDetails || typeof read.result.value !== "string") throw new Error("meaning unavailable");
                return read.result.value;
              };
              const ids: string[] = [];
              const placed: boolean[] = [];
              for (const { x, y } of points) {
                sig.throwIfAborted();
                // The element a click there would reach: author shadow roots (closed
                // too) are pierced, and pointer-events: none is honoured as input is.
                const hit = await cdp.send("DOM.getNodeForLocation", { x, y, includeUserAgentShadowDOM: false, ignorePointerEventsNone: false });
                const { node } = (await cdp.send("DOM.describeNode", { backendNodeId: hit.backendNodeId })) as { node: CdpNode };
                const key = `${hit.frameId}:${hit.backendNodeId}`;
                const parts: unknown[] = [
                  pageId(p),
                  key,
                  node.nodeName,
                  frames.get(hit.frameId ?? "") ?? "",
                  await meaning(cdp, hit.frameId!, hit.backendNodeId),
                ];
                // A cross-origin frame under the point: its document, and the element
                // inside it at the same point, read through the frame's own session.
                if ((node.nodeName === "IFRAME" || node.nodeName === "FRAME") && node.frameId && !frames.has(node.frameId)) {
                  const child = await frameSession(p, node.frameId);
                  if (!child) parts.push(`${node.frameId}:unreachable`);
                  else {
                    opened.push(child);
                    const tree = (await child.send("Page.getFrameTree")) as { frameTree: CdpFrameTree };
                    const box = await cdp.send("DOM.getBoxModel", { backendNodeId: hit.backendNodeId });
                    const [cx, cy] = box.model.content;
                    await child.send("DOM.enable");
                    const inner = await child.send("DOM.getNodeForLocation", {
                      x: Math.round(x - cx!),
                      y: Math.round(y - cy!),
                      includeUserAgentShadowDOM: false,
                      ignorePointerEventsNone: false,
                    });
                    parts.push(
                      `${node.frameId}:${tree.frameTree.frame.loaderId}|${tree.frameTree.frame.url}`,
                      `${inner.frameId}:${inner.backendNodeId}`,
                      await meaning(child, inner.frameId!, inner.backendNodeId),
                    );
                  }
                }
                ids.push(createHash("sha256").update(JSON.stringify(parts)).digest("hex"));
                if (now) {
                  // Placed: the same node, in the same box and meaning the same thing, in the capture.
                  const was = then?.index.get(key);
                  const is = now.index.get(key);
                  placed.push(!!was && !!is && was[2] === is[2] && snapshotMeaning(then!, was[0], was[1]) === snapshotMeaning(now, is[0], is[1]));
                }
              }
              return now ? { ids, placed } : { ids };
            } catch (error) {
              // A session that broke (the page went away) is not reused.
              if (hitSessions.get(p) !== undefined) hitSessions.delete(p);
              await cdp.detach().catch(() => {});
              throw error;
            } finally {
              for (const child of opened) await child.detach().catch(() => {});
            }
          },
          act: (raw: Action, sig) =>
            run(sig, async () => {
              const action = actionSchema.parse(raw),
                p = page();
              switch (action.type) {
                case "click":
                  await p.mouse.move(action.x, action.y);
                  sig.throwIfAborted();
                  buttons.add(action.button ?? "left");
                  await p.mouse.down({ button: action.button ?? "left" });
                  sig.throwIfAborted();
                  await p.mouse.up({ button: action.button ?? "left" });
                  break;
                case "move":
                  await p.mouse.move(action.x, action.y);
                  break;
                case "drag":
                  await p.mouse.move(action.x, action.y);
                  sig.throwIfAborted();
                  buttons.add("left");
                  await p.mouse.down();
                  for (let i = 1; i <= 10; i++) {
                    sig.throwIfAborted();
                    await p.mouse.move(action.x + ((action.toX - action.x) * i) / 10, action.y + ((action.toY - action.y) * i) / 10);
                    await delay((action.durationMs ?? 200) / 10, undefined, { signal: sig });
                  }
                  await p.mouse.up();
                  break;
                case "scroll":
                  await p.mouse.wheel(action.deltaX, action.deltaY);
                  break;
                case "type":
                  await p.keyboard.insertText(action.text);
                  break;
                case "key":
                  for (const key of action.key.split("+")) {
                    sig.throwIfAborted();
                    keys.add(key);
                    await p.keyboard.down(key);
                  }
                  for (const key of [...keys].reverse()) await p.keyboard.up(key);
                  break;
                case "navigate":
                  if (network === "offline") throw new ComputerUseError("denied");
                  await p.goto(action.url, { waitUntil: "domcontentloaded" });
                  break;
                case "wait":
                  await delay(action.durationMs, undefined, { signal: sig });
                  break;
              }
            }),
        };
        return session;
      } catch (error) {
        await close();
        throw error;
      } finally {
        signal.removeEventListener("abort", abortOpen);
      }
    },
  };
}
