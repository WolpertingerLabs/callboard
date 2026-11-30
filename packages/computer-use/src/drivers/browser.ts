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
/** The layouts of this many recent captures are kept, for hitTest. */
const KEPT_CAPTURES = 4;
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
         * Every laid-out node's box, keyed by frame and backend node id, from a
         * DOM snapshot. Kept per capture so hitTest can ask: was what is under
         * this point now already there, in the same place, when the frame was
         * captured? A keyed reorder of identical rows moves the boxes; an
         * overlay added later was not there at all.
         */
        const layout = async (cdp: CDPSession): Promise<Map<string, string>> => {
          const snapshot = (await cdp.send("DOMSnapshot.captureSnapshot", { computedStyles: [] })) as {
            documents: { frameId: number; nodes: { backendNodeId?: number[] }; layout: { nodeIndex: number[]; bounds: number[][] } }[];
            strings: string[];
          };
          const boxes = new Map<string, string>();
          for (const doc of snapshot.documents) {
            const frame = snapshot.strings[doc.frameId] ?? "";
            const ids = doc.nodes.backendNodeId ?? [];
            doc.layout.nodeIndex.forEach((index, i) => {
              const key = `${frame}:${ids[index]}`;
              if (!boxes.has(key)) boxes.set(key, (doc.layout.bounds[i] ?? []).map((v) => Math.round(v)).join(","));
            });
          }
          return boxes;
        };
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
        const captures = new Map<string, Map<string, string>>();
        const keep = (boxes: Map<string, string>): string => {
          const id = randomUUID();
          captures.set(id, boxes);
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
          observe: (sig) =>
            run(sig, async () => {
              const p = page();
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
                  captureId = keep(await layout(cdp));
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
            try {
              const { frameTree } = (await cdp.send("Page.getFrameTree")) as { frameTree: CdpFrameTree };
              const frames = framesOf(frameTree);
              const then = captureId ? captures.get(captureId) : undefined;
              // The layout is needed only to check placement against a capture.
              const now = captureId ? await layout(cdp) : undefined;
              const ids: string[] = [];
              const placed: boolean[] = [];
              for (const { x, y } of points) {
                sig.throwIfAborted();
                // The element a click there would reach: author shadow roots (closed
                // too) are pierced, and pointer-events: none is honoured as input is.
                const hit = await cdp.send("DOM.getNodeForLocation", { x, y, includeUserAgentShadowDOM: false, ignorePointerEventsNone: false });
                const { node } = (await cdp.send("DOM.describeNode", { backendNodeId: hit.backendNodeId })) as { node: CdpNode };
                const key = `${hit.frameId}:${hit.backendNodeId}`;
                // A frame under the point: which document it holds, reachable or not.
                let content = "";
                if ((node.nodeName === "IFRAME" || node.nodeName === "FRAME") && node.frameId) {
                  content = frames.get(node.frameId) ?? "";
                  if (!content) {
                    const child = await frameSession(p, node.frameId);
                    if (child) {
                      try {
                        const tree = (await child.send("Page.getFrameTree")) as { frameTree: CdpFrameTree };
                        content = `${tree.frameTree.frame.loaderId}|${tree.frameTree.frame.url}`;
                      } finally {
                        await child.detach().catch(() => {});
                      }
                    }
                  }
                  content = `${node.frameId}:${content || "unreachable"}`;
                }
                ids.push(
                  createHash("sha256")
                    .update(JSON.stringify([pageId(p), key, node.nodeName, frames.get(hit.frameId ?? "") ?? "", content]))
                    .digest("hex"),
                );
                if (now) {
                  const box = now.get(key);
                  placed.push(box !== undefined && then?.get(key) === box);
                }
              }
              return now ? { ids, placed } : { ids };
            } catch (error) {
              // A session that broke (the page went away) is not reused.
              if (hitSessions.get(p) !== undefined) hitSessions.delete(p);
              await cdp.detach().catch(() => {});
              throw error;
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
