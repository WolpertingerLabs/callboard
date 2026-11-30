// The X11 driver's hit test: which top-level window input at a point would
// reach, read from the window stack without moving the pointer, and checked
// against the stack kept with the capture the action was aimed at.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import fs from "node:fs/promises";
import cp from "node:child_process";
import { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { createNativeDesktopDriver } from "../dist/index.js";

const geometry = (id, x, y, w, h) => `Window ${id}\n  Position: ${x},${y} (screen: 0)\n  Geometry: ${w}x${h}\n`;

test("native hitTest names the topmost window under each point and checks it against the capture", async () => {
  const root = await fs.mkdtemp(join(os.tmpdir(), "computer-use-native-hit-"));
  const wayland = process.env.WAYLAND_DISPLAY;
  delete process.env.WAYLAND_DISPLAY;
  // Bottom first, as X stacks them: a full-screen browser, a dialog over part of it.
  let stack = geometry(10, 0, 0, 800, 600) + geometry(20, 100, 100, 200, 100);
  let focused = geometry(20, 100, 100, 200, 100);
  const commands = [];
  mock.method(os, "platform", () => "linux");
  mock.method(os, "tmpdir", () => root);
  mock.method(fs, "access", async () => {});
  mock.method(cp, "execFile", (binary, args, _options, done) => {
    commands.push([binary, ...args]);
    if (binary === "/usr/bin/import") {
      const png = Buffer.alloc(25);
      Buffer.from("89504e470d0a1a0a", "hex").copy(png);
      png.writeUInt32BE(800, 16);
      png.writeUInt32BE(600, 20);
      return done(null, png);
    }
    if (args[0] === "search") return done(null, Buffer.from(stack));
    if (args[0] === "getwindowfocus") return done(null, Buffer.from(focused));
    done(null, Buffer.from(""));
  });
  syncBuiltinESMExports();
  let session;
  try {
    const driver = createNativeDesktopDriver({
      enabled: true,
      display: ":99",
      acknowledgeFullDesktopAccess: true,
      permissions: { webAccess: "allow", fileRead: "allow", fileWrite: "allow", codeExecution: "allow" },
    });
    const signal = new AbortController().signal;
    session = await driver.open({ sessionId: "hit", signal, onTargetChanged: () => {} });
    const frame = await session.observe(signal, { identity: true });
    // Without identity: just pixels, no xdotool at all.
    const before = commands.length;
    const plain = await session.observe(signal);
    assert.equal(plain.captureId, undefined);
    assert.equal(plain.fingerprint, undefined);
    assert.deepEqual(
      commands.slice(before).map(([binary]) => binary),
      ["/usr/bin/import"],
    );
    assert.match(frame.captureId, /^[0-9a-f-]{36}$/);
    assert.match(frame.fingerprint, /^[0-9a-f]{64}$/);
    const points = [
      { x: 150, y: 150 }, // the dialog
      { x: 500, y: 400 }, // the browser
      { x: 900, y: 700 }, // nothing: the root window
    ];
    const same = await session.hitTest(points, frame.captureId, signal);
    assert.deepEqual(same.ids, ["20@100,100,200x100", "10@0,0,800x600", "root"]);
    assert.deepEqual(same.placed, [true, true, true]);
    // Without a capture to check against, only identities.
    assert.deepEqual(await session.hitTest(points, undefined, signal), { ids: same.ids });
    // An unknown capture fails placement.
    assert.deepEqual((await session.hitTest(points, "gone", signal)).placed, [false, false, false]);
    // A window raised over the browser after the capture: the browser point now reaches it.
    stack += geometry(30, 400, 300, 300, 200);
    const raised = await session.hitTest(points, frame.captureId, signal);
    assert.deepEqual(raised.ids[1], "30@400,300,300x200");
    assert.deepEqual(raised.placed, [true, false, true]);
    // Moved, not raised: a different geometry is a different target.
    stack = geometry(10, 0, 0, 800, 600) + geometry(20, 120, 100, 200, 100);
    assert.deepEqual((await session.hitTest(points, frame.captureId, signal)).placed, [false, true, true]);
    // No pointer movement or input was sent to find any of this.
    assert.equal(
      commands.some(([, command]) => ["mousemove", "mousedown", "mouseup", "click", "keydown", "keyup"].includes(command)),
      false,
    );
    // Focus moving to another window changes the fingerprint.
    focused = geometry(10, 0, 0, 800, 600);
    assert.notEqual((await session.observe(signal, { identity: true })).fingerprint, frame.fingerprint);
  } finally {
    try {
      await session?.close();
    } finally {
      if (wayland === undefined) delete process.env.WAYLAND_DISPLAY;
      else process.env.WAYLAND_DISPLAY = wayland;
      mock.restoreAll();
      syncBuiltinESMExports();
      await fs.rm(root, { recursive: true, force: true });
    }
  }
});

test("under a window manager the hit test uses its client list, not the frames it reparents into", async () => {
  const root = await fs.mkdtemp(join(os.tmpdir(), "computer-use-native-wm-"));
  const wayland = process.env.WAYLAND_DISPLAY;
  delete process.env.WAYLAND_DISPLAY;
  // Client windows, bottom first; the WM's frames (root children) would say otherwise.
  const clients = {
    "0x1a00003": { x: 0, y: 30, w: 800, h: 570, viewable: true }, // browser, under its title bar
    "0x1c00007": { x: 100, y: 130, w: 200, h: 100, viewable: true }, // dialog
    "0x1e00002": { x: 0, y: 0, w: 800, h: 600, viewable: false }, // minimised: never a target
  };
  let order = ["0x1e00002", "0x1a00003", "0x1c00007"];
  mock.method(os, "platform", () => "linux");
  mock.method(os, "tmpdir", () => root);
  mock.method(fs, "access", async () => {});
  mock.method(cp, "execFile", (binary, args, _options, done) => {
    if (binary === "/usr/bin/import") {
      const png = Buffer.alloc(25);
      Buffer.from("89504e470d0a1a0a", "hex").copy(png);
      png.writeUInt32BE(800, 16);
      png.writeUInt32BE(600, 20);
      return done(null, png);
    }
    if (binary === "/usr/bin/xprop") return done(null, Buffer.from(`_NET_CLIENT_LIST_STACKING(WINDOW): window id # ${order.join(", ")}\n`));
    if (binary === "/usr/bin/xwininfo") {
      const c = clients[args[1]];
      return done(
        null,
        Buffer.from(
          `xwininfo: Window id: ${args[1]} "x"\n  Absolute upper-left X:  ${c.x}\n  Absolute upper-left Y:  ${c.y}\n  Relative upper-left X:  0\n  Width: ${c.w}\n  Height: ${c.h}\n  Map State: ${c.viewable ? "IsViewable" : "IsUnMapped"}\n`,
        ),
      );
    }
    if (args[0] === "search") return done(new Error("must not fall back"));
    done(null, Buffer.from(geometry(1, 0, 0, 1, 1)));
  });
  syncBuiltinESMExports();
  let session;
  try {
    const driver = createNativeDesktopDriver({
      enabled: true,
      display: ":99",
      acknowledgeFullDesktopAccess: true,
      permissions: { webAccess: "allow", fileRead: "allow", fileWrite: "allow", codeExecution: "allow" },
    });
    const signal = new AbortController().signal;
    session = await driver.open({ sessionId: "wm", signal, onTargetChanged: () => {} });
    const frame = await session.observe(signal, { identity: true });
    const points = [
      { x: 150, y: 150 }, // the dialog
      { x: 500, y: 400 }, // the browser
      { x: 500, y: 10 }, // the browser's title bar: no client window there
    ];
    const hit = await session.hitTest(points, frame.captureId, signal);
    assert.deepEqual(hit.ids, [`${0x1c00007}@100,130,200x100`, `${0x1a00003}@0,30,800x570`, "root"]);
    assert.deepEqual(hit.placed, [true, true, true]);
    // The browser raised over the dialog.
    order = ["0x1e00002", "0x1c00007", "0x1a00003"];
    assert.deepEqual((await session.hitTest(points, frame.captureId, signal)).placed, [false, true, true]);
  } finally {
    try {
      await session?.close();
    } finally {
      if (wayland === undefined) delete process.env.WAYLAND_DISPLAY;
      else process.env.WAYLAND_DISPLAY = wayland;
      mock.restoreAll();
      syncBuiltinESMExports();
      await fs.rm(root, { recursive: true, force: true });
    }
  }
});
