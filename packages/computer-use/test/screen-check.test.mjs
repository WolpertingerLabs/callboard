// verifyScreen: an approved action runs only if the screen still matches the
// frame it was approved against (security finding CU-01). The decoder parses
// untrusted bytes, so its limits are pinned here too.
import { test } from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { ComputerUseService, FRAME_EXPIRED, createMcpServer } from "../dist/index.js";
import { decodePng, sameScreen, MAX_INFLATED_BYTES } from "../dist/pixels.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { SIGNATURE, chunk, ihdr, encodePng, screen } from "./png-fixtures.mjs";

// ---------------------------------------------------------------- decoder

test("decodes every colour type, bit depth and filter to the same pixels", () => {
  const rgb = (x, y) => [(x * 37) & 255, (y * 53) & 255, ((x + y) * 11) & 255];
  const reference = decodePng(encodePng(23, 11, rgb));
  assert.ok(reference);
  assert.equal(reference.width, 23);
  assert.equal(reference.height, 11);
  assert.deepEqual([...reference.rgb.subarray(0, 6)], [...rgb(0, 0), ...rgb(1, 0)]);
  assert.deepEqual(decodePng(encodePng(23, 11, rgb, { colour: 6 })).rgb, reference.rgb, "RGBA");
  assert.deepEqual(decodePng(encodePng(23, 11, rgb, { depth: 16 })).rgb, reference.rgb, "16-bit RGB");
  assert.deepEqual(decodePng(encodePng(23, 11, rgb, { colour: 6, depth: 16 })).rgb, reference.rgb, "16-bit RGBA");
  const grey = (x, y) => (x * 9 + y) & 255;
  const g8 = decodePng(encodePng(13, 7, grey, { colour: 0 }));
  assert.equal(g8.rgb[3 * 5], grey(5, 0));
  assert.deepEqual(decodePng(encodePng(13, 7, grey, { colour: 4 })).rgb, g8.rgb, "grey+alpha");
  const bit = decodePng(encodePng(13, 7, (x, y) => (x + y) % 2, { colour: 0, depth: 1 }));
  assert.deepEqual([...bit.rgb.subarray(0, 6)], [0, 0, 0, 255, 255, 255], "1-bit grey scales to 0/255");
  const palette = [
    [255, 0, 0],
    [0, 255, 0],
    [0, 0, 255],
  ];
  for (const depth of [2, 4, 8]) {
    const p = decodePng(encodePng(9, 5, (x) => x % 3, { colour: 3, depth, palette }));
    assert.deepEqual([...p.rgb.subarray(0, 9)], [255, 0, 0, 0, 255, 0, 0, 0, 255], `palette ${depth}-bit`);
  }
});

test("refuses malformed, unsupported and oversized PNGs before inflating", () => {
  const idat = chunk("IDAT", deflateSync(Buffer.alloc(3 * 4 + 1)));
  const png = (...chunks) => Buffer.concat([SIGNATURE, ...chunks]);
  const ok = png(chunk("IHDR", ihdr(4, 1)), idat, chunk("IEND"));
  assert.ok(decodePng(ok), "the control case decodes");
  const cases = {
    "not a PNG": Buffer.from("\xff\xd8\xff\xe0 a JPEG", "latin1"),
    empty: Buffer.alloc(0),
    "truncated IHDR": png(chunk("IHDR", ihdr(4, 1).subarray(0, 12)), idat, chunk("IEND")),
    "IHDR longer than 13": png(chunk("IHDR", Buffer.concat([ihdr(4, 1), Buffer.alloc(1)])), idat, chunk("IEND")),
    "oversized width": png(chunk("IHDR", ihdr(8193, 1)), idat, chunk("IEND")),
    "oversized height": png(chunk("IHDR", ihdr(1, 100000)), idat, chunk("IEND")),
    "zero width": png(chunk("IHDR", ihdr(0, 1)), idat, chunk("IEND")),
    "bad bit depth": png(chunk("IHDR", ihdr(4, 1, 4, 2)), idat, chunk("IEND")),
    interlaced: png(chunk("IHDR", ihdr(4, 1, 8, 2, 1)), idat, chunk("IEND")),
    "bad CRC": png(chunk("IHDR", ihdr(4, 1), { badCrc: true }), idat, chunk("IEND")),
    "no IEND": png(chunk("IHDR", ihdr(4, 1)), idat),
    "data after IEND": Buffer.concat([ok, Buffer.from("trailing")]),
    "chunk length past the end": Buffer.concat([ok.subarray(0, ok.length - 6)]),
    "IDAT before IHDR": png(idat, chunk("IHDR", ihdr(4, 1)), chunk("IEND")),
    "unknown critical chunk": png(chunk("IHDR", ihdr(4, 1)), chunk("ZZZZ", Buffer.from("x")), idat, chunk("IEND")),
    "split IDAT run": png(chunk("IHDR", ihdr(4, 1)), chunk("IDAT", Buffer.alloc(0)), chunk("tEXt", Buffer.from("a\0b")), idat, chunk("IEND")),
    "palette type without PLTE": png(chunk("IHDR", ihdr(4, 1, 8, 3)), chunk("IDAT", deflateSync(Buffer.alloc(5))), chunk("IEND")),
    "palette index out of range": png(
      chunk("IHDR", ihdr(4, 1, 8, 3)),
      chunk("PLTE", Buffer.from([1, 2, 3])),
      chunk("IDAT", deflateSync(Buffer.from([0, 0, 0, 5, 0]))),
      chunk("IEND"),
    ),
    "unknown filter type": png(chunk("IHDR", ihdr(4, 1)), chunk("IDAT", deflateSync(Buffer.from([9, ...Buffer.alloc(12)]))), chunk("IEND")),
    "too little image data": png(chunk("IHDR", ihdr(4, 2)), idat, chunk("IEND")),
    "not zlib": png(chunk("IHDR", ihdr(4, 1)), chunk("IDAT", Buffer.from("not deflate")), chunk("IEND")),
  };
  for (const [name, bytes] of Object.entries(cases)) assert.equal(decodePng(bytes), undefined, name);
  // An ancillary chunk is skipped, not refused.
  assert.ok(decodePng(png(chunk("IHDR", ihdr(4, 1)), chunk("tEXt", Buffer.from("k\0v")), idat, chunk("IEND"))));
});

test("a decompression bomb stops at the size its dimensions declare", () => {
  // 64×64 RGB needs 64·(1+192) bytes; this stream inflates to 64 MiB of zeros.
  const bomb = deflateSync(Buffer.alloc(64 * 1024 * 1024), { level: 9 });
  assert.ok(bomb.length < 128 * 1024, "the bomb is small on the wire");
  const png = Buffer.concat([SIGNATURE, chunk("IHDR", ihdr(64, 64)), chunk("IDAT", bomb), chunk("IEND")]);
  const started = process.memoryUsage().arrayBuffers;
  assert.equal(decodePng(png), undefined);
  assert.ok(process.memoryUsage().arrayBuffers - started < 32 * 1024 * 1024, "never inflated the whole stream");
  // Declared dimensions whose scanlines exceed the inflate cap are refused unopened.
  const huge = Buffer.concat([SIGNATURE, chunk("IHDR", ihdr(8192, 8192, 8, 6)), chunk("IDAT", bomb), chunk("IEND")]);
  assert.ok(8192 * (1 + 8192 * 4) > MAX_INFLATED_BYTES);
  assert.equal(decodePng(huge), undefined);
});

// ------------------------------------------------------------- comparison

const decoded = (bytes) => decodePng(bytes);
const at = [{ x: 60, y: 50 }];

test("tolerates a blinking caret and far-away animation, not a changed target or layout", () => {
  const base = decoded(screen());
  assert.equal(sameScreen(base, decoded(screen()), at), true, "identical");
  const caret = decoded(screen(200, 120, (x, y) => (x === 70 && y >= 42 && y < 58 ? [0, 0, 0] : undefined)));
  assert.equal(sameScreen(base, caret, at), true, "a 1×16 caret next to the target");
  const spinner = decoded(screen(200, 120, (x, y) => (x >= 180 && y < 12 ? [x * 3, y * 9, 0] : undefined)));
  assert.equal(sameScreen(base, spinner, at), true, "a small spinner in a far corner");
  const noise = decoded(screen(200, 120, (x, y, rgb) => rgb.map((c) => Math.max(0, c - ((x + y) % 7)))));
  assert.equal(sameScreen(base, noise, at), true, "compression-level noise");

  const swapped = decoded(screen(200, 120, (x, y) => (x >= 40 && x < 80 && y >= 40 && y < 60 ? [200, 30, 30] : undefined)));
  assert.equal(sameScreen(base, swapped, at), false, "the control under the point changed colour");
  const moved = decoded(
    screen(200, 120, (x, y) =>
      x >= 40 && x < 80 && y >= 40 && y < 60 ? [240, 240, 240] : x >= 100 && x < 140 && y >= 40 && y < 60 ? [30, 90, 200] : undefined,
    ),
  );
  assert.equal(sameScreen(base, moved, at), false, "the control moved away from the point");
  const scrolled = decoded(encodePng(200, 120, (x, y) => (x >= 40 && x < 80 && y >= 30 && y < 50 ? [30, 90, 200] : [240, 240, 240])));
  assert.equal(sameScreen(base, scrolled, at), false, "scrolled by 10px");
  const dialog = decoded(screen(200, 120, (x, y) => (x >= 110 && x < 190 && y >= 60 && y < 115 ? [20, 20, 20] : undefined)));
  assert.equal(sameScreen(base, dialog, at), false, "a dialog appeared away from the point");
  assert.equal(sameScreen(base, dialog, []), false, "keyboard actions compare the whole screen");
  assert.equal(sameScreen(base, decoded(screen(201, 120)), at), false, "a size change");
  assert.equal(sameScreen(base, base, [{ x: 500, y: 1 }]), false, "a point off the screen");
});

// ---------------------------------------------------------------- service

const agent = Object.freeze({ ownerId: "owner", actorId: "agent", role: "agent" });
const ref = (l) => ({ sessionId: l.sessionId, generation: l.generation });
const SECRET_FINGERPRINT = "f".repeat(64);
function fixture(t, { options = {}, image = screen(), fingerprint } = {}) {
  const state = { image, fingerprint, acts: 0, observes: 0, changed: undefined };
  const service = new ComputerUseService({
    authorize: () => "allow",
    targets: [
      {
        id: "browser",
        enabled: true,
        driver: {
          kind: "browser",
          probe: async () => ({ kind: "browser", available: true, capabilities: [] }),
          open: async (context) => {
            state.changed = context.onTargetChanged;
            return {
              observe: async () => {
                state.observes++;
                return {
                  data: state.image.toString("base64"),
                  mimeType: "image/png",
                  width: 200,
                  height: 120,
                  capturedAt: Date.now(),
                  ...(state.fingerprint !== undefined ? { fingerprint: state.fingerprint } : {}),
                };
              },
              act: async () => {
                state.acts++;
              },
              releaseInput: async () => {},
              close: async () => {},
            };
          },
        },
      },
    ],
    ...options,
  });
  t.after(() => service.dispose());
  return { service, state };
}
async function observed(service) {
  const lease = await service.open(agent, "browser");
  const observation = await service.observe(agent, ref(lease));
  return { lease, observation };
}
let ids = 0;
const act = (lease, observation, action = { type: "click", x: 60, y: 50 }, verifyScreen = true) => ({
  ...ref(lease),
  leaseId: lease.leaseId,
  frameId: observation.frameId,
  actionId: `a${++ids}`,
  action,
  ...(verifyScreen ? { verifyScreen } : {}),
});
const stale = (message) => (e) => e.code === "stale_frame" && (message === undefined || e.message === message);

test("an unchanged screen dispatches the approved action", async (t) => {
  const { service, state } = fixture(t, { fingerprint: SECRET_FINGERPRINT });
  const { lease, observation } = await observed(service);
  await service.act(agent, act(lease, observation));
  assert.equal(state.acts, 1);
  assert.equal(state.observes, 2, "one fresh capture before dispatch");
});

test("an in-place change with no driver callback is refused, nothing is dispatched, the session stays usable", async (t) => {
  const { service, state } = fixture(t);
  const { lease, observation } = await observed(service);
  state.image = screen(200, 120, (x, y) => (x >= 40 && x < 80 && y >= 40 && y < 60 ? [200, 30, 30] : undefined));
  // Metadata alone still says the frame is current: this is the finding.
  service.assertFrame(agent, { ...ref(lease), frameId: observation.frameId }, { verifyScreen: true });
  await assert.rejects(service.act(agent, act(lease, observation)), stale());
  assert.equal(state.acts, 0);
  assert.equal(service.status(agent, lease.sessionId)[0].state, "ready");
  // The frame is consumed: it is known stale.
  await assert.rejects(service.act(agent, act(lease, observation)), stale());
  // Observing again gives a frame that runs.
  const fresh = await service.observe(agent, ref(lease));
  await service.act(agent, act(lease, fresh));
  assert.equal(state.acts, 1);
});

test("without verifyScreen the action runs as before (Allow mode)", async (t) => {
  const { service, state } = fixture(t);
  const { lease, observation } = await observed(service);
  state.image = screen(200, 120, (x, y) => (x >= 40 && x < 80 && y >= 40 && y < 60 ? [200, 30, 30] : undefined));
  await service.act(agent, act(lease, observation, undefined, false));
  assert.equal(state.acts, 1);
  assert.equal(state.observes, 1, "no extra capture");
});

test("a changed or missing fingerprint is refused, whatever the pixels say", async (t) => {
  for (const [before, after] of [
    [SECRET_FINGERPRINT, "e".repeat(64)],
    [SECRET_FINGERPRINT, undefined],
    [undefined, SECRET_FINGERPRINT],
  ]) {
    const { service, state } = fixture(t, { fingerprint: before });
    const { lease, observation } = await observed(service);
    state.fingerprint = after;
    await assert.rejects(service.act(agent, act(lease, observation, { type: "type", text: "hunter2" })), stale(), `${before} → ${after}`);
    assert.equal(state.acts, 0);
  }
});

test("a capture that cannot be decoded fails closed", async (t) => {
  const { service, state } = fixture(t, { image: Buffer.from("AA==", "base64") });
  const { lease, observation } = await observed(service);
  await assert.rejects(service.act(agent, act(lease, observation)), stale());
  assert.equal(state.acts, 0);
  // Not a driver fault: the session is not fenced.
  assert.equal(service.status(agent, lease.sessionId)[0].state, "ready");
});

test("a target change reported during the re-capture is refused", async (t) => {
  const { service, state } = fixture(t);
  const { lease, observation } = await observed(service);
  const image = state.image;
  Object.defineProperty(state, "image", {
    configurable: true,
    get() {
      state.changed();
      return image;
    },
  });
  await assert.rejects(service.act(agent, act(lease, observation)), stale());
  assert.equal(state.acts, 0);
});

test("wait and navigate put no input on a control and are not compared", async (t) => {
  const { service, state } = fixture(t);
  const { lease, observation } = await observed(service);
  state.image = screen(200, 120, () => [0, 0, 0]);
  await service.act(agent, act(lease, observation, { type: "wait", durationMs: 0 }));
  assert.equal(state.acts, 1);
  assert.equal(state.observes, 1);
});

test("a verified action's frame expires after verifiedFrameMaxAgeMs", async (t) => {
  assert.throws(() => new ComputerUseService({ verifiedFrameMaxAgeMs: 999 }));
  assert.throws(() => new ComputerUseService({ verifiedFrameMaxAgeMs: 3600001 }));
  const { service, state } = fixture(t, { options: { verifiedFrameMaxAgeMs: 1000 } });
  const { lease, observation } = await observed(service);
  const now = Date.now;
  t.after(() => {
    Date.now = now;
  });
  const start = now();
  Date.now = () => start + 1000;
  const frame = { ...ref(lease), frameId: observation.frameId };
  assert.throws(() => service.assertFrame(agent, frame, { verifyScreen: true }), stale(FRAME_EXPIRED));
  service.assertFrame(agent, frame);
  await assert.rejects(service.act(agent, act(lease, observation)), stale(FRAME_EXPIRED));
  assert.equal(state.acts, 0);
  // The age bound is for approved actions only.
  await service.act(agent, act(lease, observation, undefined, false));
  assert.equal(state.acts, 1);
});

test("the fingerprint never leaves the service: observation, events, MCP results", async (t) => {
  const { service } = fixture(t, { fingerprint: SECRET_FINGERPRINT });
  const events = [];
  service.subscribe(agent, (e) => events.push(e));
  const { lease, observation } = await observed(service);
  await service.act(agent, act(lease, observation));
  assert.equal(JSON.stringify(observation).includes(SECRET_FINGERPRINT), false);
  assert.equal(JSON.stringify(events).includes(SECRET_FINGERPRINT), false);
  assert.equal(JSON.stringify(service.status(agent)).includes(SECRET_FINGERPRINT), false);

  const server = createMcpServer(service, agent),
    client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(() => client.close());
  const fresh = await client.callTool({ name: "computer_observe", arguments: ref(lease) });
  assert.equal(fresh.isError, undefined);
  assert.equal(JSON.stringify(fresh).includes(SECRET_FINGERPRINT), false);
  // The MCP transport cannot ask for verifyScreen; it is the host's to set.
  const rejected = await client.callTool({
    name: "computer_act",
    arguments: { ...act(lease, { frameId: JSON.parse(fresh.content[0].text).frameId }) },
  });
  assert.equal(rejected.isError, true);
  assert.equal(JSON.stringify(rejected).includes(SECRET_FINGERPRINT), false);
});
