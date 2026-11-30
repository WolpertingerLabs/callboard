import { execFile } from "node:child_process";
import { access, mkdir, lstat } from "node:fs/promises";
import { constants } from "node:fs";
import { tmpdir, platform, userInfo } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { ComputerUseError, type Driver, type Action, type Probe } from "../contracts.js";
import { actionSchema } from "../validation.js";
import { acquireNativeInputLock } from "./native-lock.js";

export interface NativeDesktopDriverOptions {
  /** Both explicit enable and a configured DISPLAY are required. Never selects ambient DISPLAY. */
  enabled?: boolean;
  display?: string;
  acknowledgeFullDesktopAccess?: boolean;
  /** X11 cannot enforce these restrictions through pixels; anything except all allow is incompatible. */
  permissions?: {
    webAccess: "allow" | "ask" | "deny";
    fileRead: "allow" | "ask" | "deny";
    fileWrite: "allow" | "ask" | "deny";
    codeExecution: "allow" | "ask" | "deny";
  };
  /** Replace with a qualified OS helper. It must enforce the same cancellation/input-release contract. */
  driver?: Driver;
}
const keys: Record<string, string> = {
  Control: "ctrl",
  Alt: "alt",
  Shift: "shift",
  Meta: "super",
  Enter: "Return",
  Escape: "Escape",
  Backspace: "BackSpace",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  PageUp: "Prior",
  PageDown: "Next",
  Space: "space",
};
/** Characters per xdotool exec when typing. */
const TYPE_CHUNK = 64;
/** Printable ASCII, newline and tab: present in every keymap, safe to chain with no delay. */
const TYPE_FAST = /^[\x20-\x7e\n\t]$/;
/** Per-key delay for characters typed through a remapped scratch keycode. */
const TYPE_SLOW_DELAY_MS = "10";
/** ~22ms each on Xvfb: past this, one action could not finish inside the 30s bound. */
const TYPE_MAX_SLOW = 1000;
/** Remapped characters per exec: ~22ms each, so a chunk settles within ~350ms of an abort. */
const TYPE_CHUNK_SLOW = 16;
/** Split typed text into exec-sized chunks: at most TYPE_CHUNK characters, of which at most TYPE_CHUNK_SLOW remapped. */
function typeChunks(characters: string[]): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let slow = 0;
  for (const c of characters) {
    const isSlow = !TYPE_FAST.test(c);
    if (current.length === TYPE_CHUNK || (isSlow && slow === TYPE_CHUNK_SLOW)) {
      chunks.push(current);
      current = [];
      slow = 0;
    }
    current.push(c);
    if (isSlow) slow++;
  }
  if (current.length) chunks.push(current);
  return chunks;
}
const keysymFor = (character: string) =>
  character === "\n" ? "Return" : character === "\t" ? "Tab" : `U${character.codePointAt(0)!.toString(16).padStart(4, "0")}`;
/**
 * Every visible top-level window with its geometry, in the order X stacks
 * them (bottom first): one exec, no pointer movement. Used to say which
 * window input at a point would reach.
 */
const WINDOW_STACK = ["search", "--onlyvisible", "--maxdepth", "1", "--name", ".*", "getwindowgeometry", "%@"];
interface StackedWindow {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}
function parseStack(out: string): StackedWindow[] {
  const windows: StackedWindow[] = [];
  for (const m of out.matchAll(/Window (\d+)\s+Position: (-?\d+),(-?\d+)[^\n]*\s+Geometry: (\d+)x(\d+)/g))
    windows.push({ id: m[1]!, x: Number(m[2]), y: Number(m[3]), width: Number(m[4]), height: Number(m[5]) });
  return windows;
}
/** The topmost window containing the point, as `id@x,y,w×h`; `root` when none does. */
function windowAt(stack: readonly StackedWindow[], x: number, y: number): string {
  for (let i = stack.length - 1; i >= 0; i--) {
    const w = stack[i]!;
    if (x >= w.x && y >= w.y && x < w.x + w.width && y < w.y + w.height) return `${w.id}@${w.x},${w.y},${w.width}x${w.height}`;
  }
  return "root";
}
/** Window stacks of this many recent captures are kept, for hitTest. */
const KEPT_CAPTURES = 2;
/** At most this many client windows are read from the window manager's list (the topmost). */
const MAX_CLIENTS = 64;
/** Fixed executables and argument vectors; no shell, eval, app launcher, clipboard or file transfer. */
export function createNativeDesktopDriver(options: NativeDesktopDriverOptions = {}): Driver {
  const config = { ...options, permissions: options.permissions ? { ...options.permissions } : undefined };
  const display = config.display;
  const compatible = () =>
    config.enabled === true &&
    config.acknowledgeFullDesktopAccess === true &&
    config.permissions &&
    ["webAccess", "fileRead", "fileWrite", "codeExecution"].every((k) => config.permissions![k as keyof NonNullable<typeof config.permissions>] === "allow");
  if (config.driver && (config.driver.kind !== "native-desktop" || !config.driver.lockDomain))
    throw new ComputerUseError("invalid_request", "Native helpers require native kind and shared input lockDomain");
  const delegate = config.driver;
  const domain = delegate?.lockDomain ?? `native-x11:${userInfo().uid}:${display?.replace(/\.\d+$/, "") ?? "unconfigured"}`;
  const env = { ...process.env, DISPLAY: display ?? "" };
  const run = (
    binary: "/usr/bin/xdotool" | "/usr/bin/import" | "/usr/bin/xprop" | "/usr/bin/xwininfo",
    args: string[],
    signal?: AbortSignal,
  ): Promise<Buffer> =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new ComputerUseError("cancelled"));
        return;
      }
      execFile(binary, args, { env, encoding: "buffer", timeout: 5000, maxBuffer: 9 * 1024 * 1024, signal, killSignal: "SIGKILL" }, (error, stdout) => {
        if (error) reject(new ComputerUseError(signal?.aborted ? "cancelled" : "driver_error", "X11 command failed"));
        else resolve(stdout);
      });
    });
  const probe = async (): Promise<Probe> => {
    const no = (readiness: Probe["readiness"], reason: string): Probe => ({ available: false, kind: "native-desktop", readiness, reason, capabilities: [] });
    if (!compatible())
      return no(
        config.permissions && Object.values(config.permissions).some((level) => level !== "allow") ? "permission-blocked" : "setup-required",
        "Native target needs explicit enable, full-desktop acknowledgement, and all file/network/code permissions allowed; X11 cannot confine applications",
      );
    if (delegate) {
      try {
        return await delegate.probe();
      } catch {
        return no("unknown", "Configured native helper unavailable");
      }
    }
    if (platform() !== "linux") return no("unsupported", "No native driver installed for this OS; supply a qualified native-desktop driver");
    if (process.env.WAYLAND_DISPLAY) return no("unsupported", "Wayland/XWayland full desktop capture is not qualified; supply a Wayland driver");
    if (!display) return no("setup-required", "No configured local X11 DISPLAY on the service host");
    if (!/^:[0-9]+(?:\.[0-9]+)?$/.test(display)) return no("setup-required", "Only explicitly configured local X11 DISPLAY values are supported");
    try {
      await access("/usr/bin/xdotool", constants.X_OK);
      await access("/usr/bin/import", constants.X_OK);
      await run("/usr/bin/xdotool", ["getdisplaygeometry"]);
    } catch {
      return no(
        "setup-required",
        "Requires reachable local X11, /usr/bin/xdotool (libxdo/XTEST), and ImageMagick /usr/bin/import; nothing is installed automatically",
      );
    }
    return {
      available: true,
      kind: "native-desktop",
      capabilities: ["screenshot", "pointer", "keyboard"],
      reason: "X11 prerequisites detected; live app workflows remain operator-qualified",
    };
  };
  return {
    kind: "native-desktop",
    lockDomain: domain,
    probe,
    async open(context) {
      context.signal.throwIfAborted();
      const capability = await probe();
      if (!capability.available) throw new ComputerUseError("unsupported", capability.reason);
      context.signal.throwIfAborted();
      if (delegate) return delegate.open(context);
      // Cross-process lock. A dead holder is reclaimed; a quarantined lock (its
      // input release failed) and a live holder fail closed, naming the path.
      const root = join(tmpdir(), `computer-use-x11-${userInfo().uid}`);
      await mkdir(root, { mode: 0o700, recursive: true });
      const st = await lstat(root);
      if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== userInfo().uid || (st.mode & 0o077) !== 0)
        throw new ComputerUseError("denied", "Unsafe native lock directory");
      const lock = await acquireNativeInputLock(join(root, createHash("sha256").update(domain).digest("hex")));
      let closed = false;
      const heldButtons = new Set<string>(),
        heldKeys = new Set<string>();
      const captures = new Map<string, StackedWindow[]>();
      /**
       * The window stack. Under a window manager, its own list of client
       * windows in stacking order (`_NET_CLIENT_LIST_STACKING`, bottom first),
       * each with its absolute geometry and only if viewable: a reparenting
       * window manager puts every client inside a frame, so the root's own
       * children are frames, not the windows input reaches. Needs xprop and
       * xwininfo (optional: not checked by the probe). Without a window
       * manager, or without them, the root's visible children as xdotool
       * lists them. At most MAX_CLIENTS windows.
       */
      const stack = async (sig: AbortSignal): Promise<StackedWindow[]> => {
        const clients = await clientStack(sig).catch((error) => {
          if (sig.aborted) throw error;
          return undefined;
        });
        return clients ?? parseStack((await run("/usr/bin/xdotool", WINDOW_STACK, sig)).toString("utf8"));
      };
      let clientTools: Promise<boolean> | undefined;
      const clientStack = async (sig: AbortSignal): Promise<StackedWindow[] | undefined> => {
        clientTools ??= Promise.all([access("/usr/bin/xprop", constants.X_OK), access("/usr/bin/xwininfo", constants.X_OK)]).then(
          () => true,
          () => false,
        );
        if (!(await clientTools)) return undefined;
        const list = /window id # ([0-9a-fx, ]+)/i.exec((await run("/usr/bin/xprop", ["-root", "_NET_CLIENT_LIST_STACKING"], sig)).toString("utf8"));
        if (!list) return undefined;
        const ids = list[1]!
          .split(",")
          .map((id) => id.trim())
          .filter((id) => /^0x[0-9a-f]+$/i.test(id))
          .slice(-MAX_CLIENTS);
        const windows: StackedWindow[] = [];
        for (const id of ids) {
          const info = (await run("/usr/bin/xwininfo", ["-id", id], sig)).toString("utf8");
          if (!/Map State:\s+IsViewable/.test(info)) continue;
          const field = (name: string) => Number(new RegExp(`${name}:\\s+(-?\\d+)`).exec(info)?.[1]);
          const w = {
            id: String(parseInt(id, 16)),
            x: field("Absolute upper-left X"),
            y: field("Absolute upper-left Y"),
            width: field("Width"),
            height: field("Height"),
          };
          if ([w.x, w.y, w.width, w.height].every(Number.isFinite)) windows.push(w);
        }
        return windows;
      };
      const input = (args: string[], sig?: AbortSignal) => {
        if (closed) throw new ComputerUseError("stopped");
        return run("/usr/bin/xdotool", args, sig);
      };
      const releaseInput = async () => {
        for (const b of [...heldButtons]) {
          await input(["mouseup", b]);
          heldButtons.delete(b);
        }
        for (const k of [...heldKeys].reverse()) {
          await input(["keyup", k]);
          heldKeys.delete(k);
        }
      };
      return {
        releaseInput,
        async close() {
          if (closed) return;
          try {
            await releaseInput();
          } catch (error) {
            // Keep the lock, but say why, instead of orphaning it silently.
            closed = true;
            await lock.quarantine("input release failed at close").catch(() => {});
            throw error;
          }
          closed = true;
          await lock.release();
        },
        async observe(sig, options) {
          sig.throwIfAborted();
          if (closed) throw new ComputerUseError("stopped");
          if (!options?.identity) {
            // Not to be verified: just the pixels.
            const png = await run("/usr/bin/import", ["-silent", "-window", "root", "-strip", "png:-"], sig);
            sig.throwIfAborted();
            if (png.length < 24 || png.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") throw new ComputerUseError("driver_error", "Invalid PNG capture");
            return { data: png.toString("base64"), mimeType: "image/png", width: png.readUInt32BE(16), height: png.readUInt32BE(20), capturedAt: Date.now() };
          }
          // The focused window and its geometry, read before and after the
          // capture (see Frame.fingerprint). Not its title: clocks and unread
          // counts change titles constantly. Unreadable both times (no focus
          // support on this display) leaves pixels alone to compare; readable
          // once, or changed across the capture, is a fingerprint nothing matches.
          const focus = () =>
            run("/usr/bin/xdotool", ["getwindowfocus", "getwindowgeometry"], sig).then(
              (out) => createHash("sha256").update(out).digest("hex"),
              () => undefined,
            );
          const before = await focus();
          sig.throwIfAborted();
          const png = await run("/usr/bin/import", ["-silent", "-window", "root", "-strip", "png:-"], sig);
          sig.throwIfAborted();
          if (png.length < 24 || png.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") throw new ComputerUseError("driver_error", "Invalid PNG capture");
          const after = await focus();
          sig.throwIfAborted();
          const fingerprint = before === after ? before : `unstable:${randomUUID()}`;
          // The window stack paired with this capture; unreadable leaves no
          // captureId, so a hitTest against it fails closed.
          let captureId: string | undefined;
          if (!options.transient)
            try {
              const windows = await stack(sig);
              captureId = randomUUID();
              captures.set(captureId, windows);
              while (captures.size > KEPT_CAPTURES) captures.delete(captures.keys().next().value!);
            } catch {
              sig.throwIfAborted();
            }
          return {
            ...(captureId ? { captureId } : {}),
            data: png.toString("base64"),
            mimeType: "image/png",
            width: png.readUInt32BE(16),
            height: png.readUInt32BE(20),
            capturedAt: Date.now(),
            ...(fingerprint ? { fingerprint } : {}),
          };
        },
        async hitTest(points, captureId, sig) {
          sig.throwIfAborted();
          if (closed) throw new ComputerUseError("stopped");
          const now = await stack(sig);
          const then = captureId ? captures.get(captureId) : undefined;
          const ids = points.map(({ x, y }) => windowAt(now, x, y));
          if (!captureId) return { ids };
          return { ids, placed: points.map(({ x, y }, i) => then !== undefined && windowAt(then, x, y) === ids[i]) };
        },
        async act(raw: Action, sig) {
          const a = actionSchema.parse(raw);
          sig.throwIfAborted();
          try {
            switch (a.type) {
              case "move":
                await input(["mousemove", String(a.x), String(a.y)], sig);
                break;
              case "click":
                await input(["mousemove", String(a.x), String(a.y)], sig);
                sig.throwIfAborted();
                {
                  const b = String({ left: 1, middle: 2, right: 3 }[a.button ?? "left"]);
                  heldButtons.add(b);
                  await input(["mousedown", b], sig);
                  sig.throwIfAborted();
                  await input(["mouseup", b], sig);
                  heldButtons.delete(b);
                }
                break;
              case "drag":
                await input(["mousemove", String(a.x), String(a.y)], sig);
                sig.throwIfAborted();
                heldButtons.add("1");
                await input(["mousedown", "1"], sig);
                for (let i = 1; i <= 10; i++) {
                  await delay((a.durationMs ?? 200) / 10, undefined, { signal: sig });
                  await input(["mousemove", String(Math.round(a.x + ((a.toX - a.x) * i) / 10)), String(Math.round(a.y + ((a.toY - a.y) * i) / 10))], sig);
                }
                await input(["mouseup", "1"], sig);
                heldButtons.delete("1");
                break;
              case "scroll":
                for (const [delta, negative, positive] of [
                  [a.deltaY, "4", "5"],
                  [a.deltaX, "6", "7"],
                ] as const) {
                  for (let i = 0; i < Math.ceil(Math.abs(delta) / 100); i++) {
                    sig.throwIfAborted();
                    await input(["click", delta < 0 ? negative : positive], sig);
                  }
                }
                break;
              case "type": {
                // Qualified live on Xvfb (see README): one xdotool exec per key
                // cost ~30ms a character, so the 4096-character maximum could
                // never finish inside the 30s operation bound. Keys are now
                // chained, TYPE_CHUNK characters per exec. Printable ASCII is in
                // every keymap and is exact with no inter-key delay; anything
                // else is typed through a scratch keycode that xdotool remaps
                // per key, and with no delay the client reads the keycode after
                // the mapping has moved on and drops the character. Hence the
                // per-key delay for those only.
                //
                // A chunk is never killed part-way: abort is honoured between
                // chunks, which are kept short enough (TYPE_CHUNK_SLOW) to settle
                // promptly. Killing xdotool between a keydown and its keyup left
                // the key held, and for a remapped character no later keyup by
                // keysym reliably reaches the same scratch keycode, so the only
                // safe release is the one in the same exec. If an exec still
                // fails (its 5s timeout), the keys go through releaseInput as
                // before and the session fails.
                const characters = [...a.text];
                if (characters.filter((c) => !TYPE_FAST.test(c)).length > TYPE_MAX_SLOW)
                  throw new ComputerUseError("invalid_request", `Type at most ${TYPE_MAX_SLOW} non-ASCII characters per action; split the text`);
                for (const part of typeChunks(characters)) {
                  sig.throwIfAborted();
                  const chunk = part.map((c) => ({ key: keysymFor(c), delay: TYPE_FAST.test(c) ? "0" : TYPE_SLOW_DELAY_MS }));
                  for (const { key } of chunk) heldKeys.add(key);
                  // No signal: see above.
                  await input(chunk.flatMap(({ key, delay }) => ["keydown", "--delay", delay, key, "keyup", "--delay", delay, key]));
                  for (const { key } of chunk) heldKeys.delete(key);
                }
                sig.throwIfAborted();
                break;
              }
              case "key":
                for (const key of a.key.split("+")) {
                  const k = keys[key] ?? key;
                  sig.throwIfAborted();
                  heldKeys.add(k);
                  await input(["keydown", k], sig);
                }
                break;
              case "wait":
                await delay(a.durationMs, undefined, { signal: sig });
                break;
              case "navigate":
                throw new ComputerUseError("unsupported", "Navigation belongs to browser targets, not native desktop");
            }
          } finally {
            await releaseInput();
          }
        },
      };
    },
  };
}
