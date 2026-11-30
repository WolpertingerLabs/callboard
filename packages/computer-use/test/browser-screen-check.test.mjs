// Live sandboxed Chromium: an approved (verifyScreen) action is refused when
// the page changed in place after the frame was captured — the changes the
// browser driver's navigation callbacks never see — and still runs through a
// blinking caret and an animation elsewhere on the page.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { access } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { ComputerUseService, createBrowserDriver } from "../dist/index.js";

const agent = { ownerId: "screen-check", actorId: "agent", role: "agent" };
const ref = (l) => ({ sessionId: l.sessionId, generation: l.generation });
let ids = 0;
/** Chromium sometimes fails its first launch on a loaded host: one retry, in the test harness only. */
async function openWithRetry(service, principal) {
  try {
    return await service.open(principal, "browser");
  } catch (error) {
    if (!["driver_error", "unsupported", "timeout"].includes(error?.code)) throw error;
    await delay(1000);
    return service.open(principal, "browser");
  }
}

const request = (l, frameId, action, verifyScreen = true) => ({ ...ref(l), leaseId: l.leaseId, frameId, actionId: `a${++ids}`, action, verifyScreen });

// The page polls /cmd and applies the change it names, then acknowledges it.
// Polling and acknowledging are network-only: they change nothing on screen.
const PAGE = `<!doctype html><html><head><style>
  body { margin: 0; background: #fff; height: 3000px; font: 16px sans-serif; }
  button { position: absolute; left: 40px; top: 40px; width: 160px; height: 40px; border: 0; background: #1e5ac8; color: #fff; }
  button.danger { background: #c81e1e; }
  input { position: absolute; left: 40px; width: 200px; height: 30px; outline: none; caret-color: transparent; border: 1px solid #888; }
  #a { top: 120px; } #b { top: 170px; }
  #spin { position: absolute; right: 8px; top: 8px; width: 12px; height: 12px; background: #888; animation: s 0.4s linear infinite; }
  @keyframes s { from { transform: rotate(0) } to { transform: rotate(360deg) } }
</style></head><body>
  <button id="ok" onclick="fetch('/clicked?id=ok')">Save</button>
  <input id="a" oninput="fetch('/typed?id=a&v='+encodeURIComponent(this.value))">
  <input id="b" oninput="fetch('/typed?id=b&v='+encodeURIComponent(this.value))">
  <div id="spin"></div>
<script>
  document.getElementById('a').focus();
  let last = '';
  const run = {
    swap() { const b = document.getElementById('ok'); const d = document.createElement('button'); d.className = 'danger'; d.textContent = 'Delete'; d.onclick = () => fetch('/clicked?id=danger'); b.replaceWith(d); },
    focus() { document.getElementById('b').focus(); },
    scroll() { window.scrollTo(0, 25); },
    route() { history.pushState({}, '', '/elsewhere'); },
    caret() { document.getElementById('a').style.caretColor = '#000'; },
  };
  setInterval(() => fetch('/cmd').then((r) => r.text()).then((c) => {
    if (c && c !== last) { last = c; run[c.split(':')[0]](); requestAnimationFrame(() => requestAnimationFrame(() => fetch('/ack?c=' + c))); }
  }), 50);
</script></body></html>`;

test("actual Chromium: in-place page changes refuse an approved action; benign motion does not", async (t) => {
  const executablePath = process.env.COMPUTER_USE_TEST_CHROMIUM;
  if (!executablePath) return t.skip("Live sandboxed Chromium requires explicit COMPUTER_USE_TEST_CHROMIUM");
  await access(executablePath);
  if (process.env.COMPUTER_USE_TEST_UNSANDBOXED === "1") {
    // Test-only, explicit opt-in, for a host whose kernel refuses Chromium's
    // sandbox (Ubuntu's AppArmor user-namespace restriction): everything in
    // the driver runs as shipped except the launch flag. The page is local.
    // This qualifies the screen check, never the sandbox.
    const { chromium } = await import("playwright");
    const launch = chromium.launchPersistentContext;
    chromium.launchPersistentContext = (dir, options) => launch.call(chromium, dir, { ...options, chromiumSandbox: false });
    t.after(() => {
      chromium.launchPersistentContext = launch;
    });
    t.diagnostic("COMPUTER_USE_TEST_UNSANDBOXED=1: Chromium sandbox disabled for this run; not a sandbox qualification");
  }
  let cmd = "";
  const acks = new Set();
  const events = [];
  const http = createServer((req, res) => {
    const url = new URL(req.url, "http://local");
    if (url.pathname === "/cmd") return res.end(cmd);
    if (url.pathname === "/ack") acks.add(url.searchParams.get("c"));
    else if (url.pathname === "/clicked") events.push(`click:${url.searchParams.get("id")}`);
    else if (url.pathname === "/typed") events.push(`type:${url.searchParams.get("id")}:${url.searchParams.get("v")}`);
    else if (url.pathname === "/") {
      res.setHeader("Content-Type", "text/html");
      return res.end(PAGE);
    }
    res.end("ok");
  });
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${http.address().port}/`;
  const driver = createBrowserDriver({ executablePath, network: "unrestricted", viewport: { width: 640, height: 480 } });
  const service = new ComputerUseService({ targets: [{ id: "browser", enabled: true, driver }], authorize: () => "allow", verifiableCaptures: () => true });
  t.after(async () => {
    await service.dispose();
    if (http.listening) await new Promise((r) => http.close(r));
  });
  const lease = await openWithRetry(service, agent);
  let n = 0;
  /** A fresh page, settled, observed; then `change` applied in place and acknowledged by the page. */
  async function scenario(change) {
    cmd = "";
    const nav = await service.observe(agent, ref(lease));
    await service.act(agent, request(lease, nav.frameId, { type: "navigate", url: origin }, false));
    await delay(300);
    const observation = await service.observe(agent, ref(lease));
    if (change) {
      const token = `${change}:${++n}`;
      cmd = token;
      for (let i = 0; i < 100 && !acks.has(token); i++) await delay(20);
      assert.ok(acks.has(token), `the page applied ${change}`);
    } else {
      await delay(600);
    }
    return observation;
  }
  const stale = (e) => e.code === "stale_frame";
  const click = { type: "click", x: 120, y: 60 };

  // Benign: a spinner animating in a corner, time passing.
  events.length = 0;
  let frame = await scenario();
  await service.act(agent, request(lease, frame.frameId, click));
  await delay(200);
  assert.deepEqual(events, ["click:ok"], "the approved click ran");

  // A caret appearing in the focused input (a blink, as far as pixels go).
  events.length = 0;
  frame = await scenario("caret");
  await service.act(agent, request(lease, frame.frameId, { type: "type", text: "x" }));
  await delay(200);
  assert.deepEqual(events, ["type:a:x"], "typing ran through a caret change");

  // The control under the point is swapped for another in place.
  events.length = 0;
  frame = await scenario("swap");
  await assert.rejects(service.act(agent, request(lease, frame.frameId, click)), stale);
  // The pre-fix behaviour, for contrast: an unverified action lands on the new control.
  frame = await service.observe(agent, ref(lease));
  await service.act(agent, request(lease, frame.frameId, click, false));
  await delay(200);
  assert.deepEqual(events, ["click:danger"], "only the unverified click reached the page");

  // Focus moves to another field with no visible change: the fingerprint catches it.
  events.length = 0;
  frame = await scenario("focus");
  await assert.rejects(service.act(agent, request(lease, frame.frameId, { type: "type", text: "secret" })), stale);
  await delay(200);
  assert.deepEqual(events, [], "nothing was typed");

  // Script scrolls the page.
  frame = await scenario("scroll");
  await assert.rejects(service.act(agent, request(lease, frame.frameId, click)), stale);

  // A same-document route change, no repaint.
  frame = await scenario("route");
  await assert.rejects(service.act(agent, request(lease, frame.frameId, { type: "key", key: "Enter" })), stale);
  await delay(200);
  assert.deepEqual(events, []);
  assert.equal(service.status(agent, lease.sessionId)[0].state, "ready", "refusals never fence the session");
});
