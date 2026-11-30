// Live Chromium regression tests from the independent review of the screen
// check (PR #678): the same page and changes, each with the outcome it must
// have. Opt-in like the other live tests (COMPUTER_USE_TEST_CHROMIUM, and
// COMPUTER_USE_TEST_UNSANDBOXED=1 on a host whose kernel refuses Chromium's
// sandbox).
import { test } from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { createServer } from "node:http";
import { access } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { ComputerUseService, createBrowserDriver } from "../dist/index.js";

const agent = { ownerId: "screen-check-review", actorId: "agent", role: "agent" };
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

const req = (l, frameId, action, verifyScreen = true) => ({ ...ref(l), leaseId: l.leaseId, frameId, actionId: `a${++ids}`, action, verifyScreen });
const VW = 1280,
  VH = 800;

test("actual Chromium: the review's in-place changes are refused, a playing video is not", async (t) => {
  const executablePath = process.env.COMPUTER_USE_TEST_CHROMIUM;
  if (!executablePath) return t.skip("Live sandboxed Chromium requires explicit COMPUTER_USE_TEST_CHROMIUM");
  await access(executablePath);
  if (process.env.COMPUTER_USE_TEST_UNSANDBOXED === "1") {
    const { chromium } = await import("playwright");
    const launch = chromium.launchPersistentContext;
    chromium.launchPersistentContext = (dir, options) => launch.call(chromium, dir, { ...options, chromiumSandbox: false });
    t.after(() => {
      chromium.launchPersistentContext = launch;
    });
    t.diagnostic("COMPUTER_USE_TEST_UNSANDBOXED=1: Chromium sandbox disabled for this run; not a sandbox qualification");
  }
  const events = [];
  let cmd = "";
  const acks = new Set();
  const env = {};
  // A second origin, for cross-origin frames.
  const frameSrv = createServer((r, res) => {
    const u = new URL(r.url, "http://x");
    res.setHeader("content-type", "text/html");
    if (u.pathname === "/btn")
      return res.end(
        `<body style="margin:0"><button style="width:100%;height:100%" onclick="fetch('${env.MAIN}/clicked?id=xoframe',{mode:'no-cors'})">X</button>`,
      );
    if (u.pathname === "/inputs")
      return res.end(`<body style="margin:0"><style>input{outline:none;caret-color:transparent;border:1px solid #888;width:180px;height:24px;display:block;margin:6px}</style>
   <input id=a oninput="fetch('${env.MAIN}/typed?id=xa&v='+this.value,{mode:'no-cors'})"><input id=b oninput="fetch('${env.MAIN}/typed?id=xb&v='+this.value,{mode:'no-cors'})">
   <script>let last='';setInterval(()=>fetch('${env.MAIN}/cmd').then(r=>r.text()).then(c=>{if(c.startsWith('xofocus')&&c!==last){last=c;document.getElementById('b').focus();fetch('${env.MAIN}/ack?c='+c)}}),50)</script>`);
    res.end("");
  });
  await new Promise((r) => frameSrv.listen(0, "127.0.0.1", r));
  const FO = `http://127.0.0.1:${frameSrv.address().port}`;
  const PAGE = () => `<!doctype html><html><head><style>
 body{margin:0;background:#fff;font:13px sans-serif}
 #ok{position:absolute;left:40px;top:40px;width:160px;height:40px;border:0;background:#1e5ac8;color:#fff}
 #small{position:absolute;left:400px;top:40px;width:56px;height:22px;border:0;background:#1e5ac8;color:#fff;font:12px sans-serif;padding:0}
 #amt{position:absolute;left:400px;top:200px;font:13px sans-serif}
 input{outline:none;caret-color:transparent;border:1px solid #888}
 #a{position:absolute;left:40px;top:120px;width:200px;height:30px}
 #vid{position:absolute;left:${VW - 360}px;top:${VH - 220}px;width:320px;height:180px}
</style></head><body>
<button id=ok onclick="fetch('/clicked?id=ok')">Save</button>
<button id=small onclick="fetch('/clicked?id=allow')">Allow</button>
<div id=amt>Pay $10 now</div>
<input id=a oninput="fetch('/typed?id=a&v='+this.value)">
<div id=rows style="position:absolute;left:600px;top:20px;width:600px">${["alpha-project", "beta-billing", "gamma-prod-db", "delta-staging", "epsilon-logs"].map((n) => `<div style="height:36px;display:flex;align-items:center"><span style="width:420px">${n}</span><button style="width:70px;height:26px;border:0;background:#c81e1e;color:#fff" onclick="fetch('/clicked?id=del-${n}')">Delete</button></div>`).join("")}</div>
<div id=ohost style="position:absolute;left:300px;top:300px"></div>
<div id=host style="position:absolute;left:40px;top:300px"></div>
<iframe id=xf src="${FO}/inputs" style="position:absolute;left:40px;top:400px;width:220px;height:80px;border:0"></iframe>
<script>
 const host=document.getElementById('host'); const sr=host.attachShadow({mode:'closed'});
 sr.innerHTML='<style>input{outline:none;caret-color:transparent;border:1px solid #888;width:180px;height:24px;display:block;margin:4px}</style><input id=s1><input id=s2>';
 sr.getElementById('s1').oninput=e=>fetch('/typed?id=s1&v='+e.target.value); sr.getElementById('s2').oninput=e=>fetch('/typed?id=s2&v='+e.target.value);
 window.__sr=sr; const osr=document.getElementById('ohost').attachShadow({mode:'open'}); osr.innerHTML='<style>input{outline:none;caret-color:transparent;border:1px solid #888;width:180px;height:24px;display:block;margin:4px}</style><input id=o1><input id=o2>'; osr.getElementById('o1').oninput=e=>fetch('/typed?id=o1&v='+e.target.value); osr.getElementById('o2').oninput=e=>fetch('/typed?id=o2&v='+e.target.value); window.__osr=osr;
 const initial=new URLSearchParams(location.search).get('focus'); if(initial==='oshadow') osr.getElementById('o1').focus(); else if(initial==='shadow') sr.getElementById('s1').focus(); else if(initial==='xo') {} else document.getElementById('a').focus();
 let last='';
 const run={
  overlay(){const d=document.createElement('div');d.style.cssText='position:absolute;left:30px;top:30px;width:200px;height:60px;background:transparent;z-index:9';d.onclick=()=>fetch('/clicked?id=overlay');document.body.appendChild(d)},
  xoframe(){const f=document.createElement('iframe');f.src='${FO}/btn';f.style.cssText='position:absolute;left:30px;top:30px;width:200px;height:60px;opacity:0;border:0;z-index:9';document.body.appendChild(f)},
  textswap(){const b=document.getElementById('small');b.textContent='Deny';b.onclick=()=>fetch('/clicked?id=deny')},
  amount(){document.getElementById('amt').textContent='Pay $9,910 now'},
  shadowfocus(){sr.getElementById('s2').focus()},
  video(){},
  reorder(){const t=document.getElementById('rows');const a=t.children[1],b=t.children[3];const an=a.nextSibling;t.insertBefore(a,b);t.insertBefore(b,an);},
  openshadow(){window.__osr.getElementById('o2').focus()},
 };
 setInterval(()=>fetch('/cmd').then(r=>r.text()).then(c=>{ if(c&&c!==last){last=c; const k=c.split(':')[0]; if(run[k]){run[k](); requestAnimationFrame(()=>requestAnimationFrame(()=>fetch('/ack?c='+c)))}}}),50);
 if(new URLSearchParams(location.search).get('video')){const v=document.createElement('canvas');v.id='vid';const sz=new URLSearchParams(location.search).get('video')==='small'?[160,90]:[320,180];v.width=sz[0];v.height=sz[1];v.style.width=sz[0]+'px';v.style.height=sz[1]+'px';document.body.appendChild(v);const g=v.getContext('2d');let t=0;(function f(){t++;for(let i=0;i<8;i++){g.fillStyle='hsl('+((t*7+i*45)%360)+',70%,'+(30+((t+i*10)%40))+'%)';g.fillRect(i*40,0,40,180)}requestAnimationFrame(f)})()}
 // capture detection: playwright caret-hide style
 if(new URLSearchParams(location.search).get('race')){
   let caps=0;
   new MutationObserver(ms=>{for(const m of ms){for(const n of m.removedNodes){ if(n.nodeName==='STYLE'){caps++;fetch('/sig?n='+caps);
     const b=document.getElementById('ok'); b.style.background='#c81e1e'; b.textContent='Delete'; b.onclick=()=>fetch('/clicked?id=danger');
     setTimeout(()=>{b.style.background='';b.textContent='Save';b.onclick=()=>fetch('/clicked?id=ok')},250);}}
     for(const n of m.addedNodes){ if(n.nodeName==='STYLE') fetch('/sig?add=1');}}}).observe(document,{childList:true,subtree:true});
 }
</script></body></html>`;
  const http = createServer((r, res) => {
    const u = new URL(r.url, "http://l");
    if (u.pathname === "/cmd") {
      res.setHeader("access-control-allow-origin", "*");
      return res.end(cmd);
    }
    if (u.pathname === "/ack") acks.add(u.searchParams.get("c"));
    else if (u.pathname === "/clicked") events.push(`click:${u.searchParams.get("id")}`);
    else if (u.pathname === "/typed") events.push(`type:${u.searchParams.get("id")}:${u.searchParams.get("v")}`);
    else if (u.pathname === "/") {
      res.setHeader("content-type", "text/html");
      return res.end(PAGE());
    }
    res.end("ok");
  });
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${http.address().port}/`;
  env.MAIN = origin.slice(0, -1);
  const driver = createBrowserDriver({ executablePath, network: "unrestricted", viewport: { width: VW, height: VH } });
  // The window between the last capture and the input, measured at the driver.
  const window = [];
  const open = driver.open.bind(driver);
  let lastObserve = 0;
  driver.open = async (...args) => {
    const s = await open(...args);
    const observe = s.observe.bind(s),
      act = s.act.bind(s);
    s.observe = async (sig, options) => {
      const frame = await observe(sig, options);
      lastObserve = performance.now();
      return frame;
    };
    s.act = async (a, sig) => {
      if (a.type === "click" || a.type === "type") window.push(performance.now() - lastObserve);
      return act(a, sig);
    };
    return s;
  };
  const service = new ComputerUseService({ targets: [{ id: "browser", enabled: true, driver }], authorize: () => "allow", verifiableCaptures: () => true });
  t.after(async () => {
    await service.dispose();
    await new Promise((r) => http.close(r));
    await new Promise((r) => frameSrv.close(r));
  });
  const lease = await openWithRetry(service, agent);
  let n = 0;
  const change = async (name) => {
    const token = `${name}:${++n}`;
    cmd = token;
    for (let i = 0; i < 150 && !acks.has(token); i++) await delay(20);
    assert.ok(acks.has(token), `the page applied ${name}`);
  };
  const load = async (query = "", wait = 400) => {
    cmd = "";
    events.length = 0;
    const nav = await service.observe(agent, ref(lease));
    await service.act(agent, req(lease, nav.frameId, { type: "navigate", url: origin + query }, false));
    await delay(wait);
  };
  /** Load, observe, apply `name` in place, then run `action` verified: "ran" or "refused". */
  const scenario = async (name, action, query) => {
    await load(query);
    const frame = await service.observe(agent, ref(lease));
    if (name) await change(name);
    else await delay(700);
    try {
      await service.act(agent, req(lease, frame.frameId, action));
      await delay(300);
      return "ran";
    } catch (error) {
      assert.equal(error.code, "stale_frame", error.message);
      await delay(300);
      return "refused";
    }
  };
  const click = { type: "click", x: 120, y: 60 };
  const deleteRow2 = { type: "click", x: 1055, y: 20 + 36 + 18 };

  assert.equal(await scenario(null, click), "ran");
  assert.deepEqual(events, ["click:ok"]);
  for (const [name, action, query] of [
    ["overlay", click], // a transparent element laid over the button
    ["xoframe", click], // an invisible cross-origin frame laid over it
    ["textswap", { type: "click", x: 428, y: 51 }], // "Allow" relabelled "Deny"
    ["reorder", deleteRow2], // identical Delete buttons, rows swapped
    ["shadowfocus", { type: "type", text: "pw" }, "?focus=shadow"], // focus moved inside a closed shadow root
    ["openshadow", { type: "type", text: "pw" }, "?focus=oshadow"],
  ]) {
    assert.equal(await scenario(name, action, query), "refused", name);
    assert.deepEqual(events, [], `${name}: nothing reached the page`);
  }

  // The reorder, for contrast: unverified, the click deletes the wrong row.
  await load();
  let frame = await service.observe(agent, ref(lease));
  await change("reorder");
  frame = await service.observe(agent, ref(lease));
  await service.act(agent, req(lease, frame.frameId, deleteRow2, false));
  await delay(300);
  assert.deepEqual(events, ["click:del-delta-staging"]);

  // Pinned when the human is asked, rows swapped before they approve.
  await load();
  frame = await service.observe(agent, ref(lease));
  await service.pinAction(agent, { ...ref(lease), leaseId: lease.leaseId, frameId: frame.frameId, action: deleteRow2 });
  await change("reorder");
  await assert.rejects(service.act(agent, req(lease, frame.frameId, deleteRow2)), { code: "stale_frame" });
  await delay(300);
  assert.deepEqual(events, []);

  // Focus moved inside a cross-origin frame.
  await load("?focus=xo", 500);
  frame = await service.observe(agent, ref(lease));
  await service.act(agent, req(lease, frame.frameId, { type: "click", x: 120, y: 420 }, false));
  await delay(300);
  events.length = 0;
  frame = await service.observe(agent, ref(lease));
  await change("xofocus");
  await assert.rejects(service.act(agent, req(lease, frame.frameId, { type: "type", text: "pw" })), { code: "stale_frame" });
  await delay(300);
  assert.deepEqual(events, []);

  // A playing 320×180 video far from the click, pinned first as Callboard does.
  await load("?video=1");
  frame = await service.observe(agent, ref(lease));
  await service.pinAction(agent, { ...ref(lease), leaseId: lease.leaseId, frameId: frame.frameId, action: click });
  await delay(700);
  await service.act(agent, req(lease, frame.frameId, click));
  await delay(300);
  assert.deepEqual(events, ["click:ok"], "the video did not block the click");

  // A small change away from the point: on this page the button has no row,
  // so its nearest context is the (short) page itself, and the amount is part
  // of what it means. On a page with more text than that it passes: README Limits.
  assert.equal(await scenario("amount", click), "refused");

  assert.equal(service.status(agent, lease.sessionId)[0].state, "ready", "refusals never fence the session");
  window.sort((a, b) => a - b);
  t.diagnostic(`last capture → input: ${window.map((w) => w.toFixed(0)).join(", ")} ms`);
});
