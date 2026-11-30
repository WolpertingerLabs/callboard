// Live Chromium regression tests from the second review of the screen check
// (PR #678): changes that keep the node and its box but change what it means
// — a list re-rendered in place, a button relabelled in place — and the
// checks that must still let ordinary motion through. Opt-in like the other
// live tests (COMPUTER_USE_TEST_CHROMIUM, COMPUTER_USE_TEST_UNSANDBOXED=1).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { access } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { ComputerUseService, createBrowserDriver } from "../dist/index.js";

const agent = { ownerId: "screen-check-rerender", actorId: "agent", role: "agent" };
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

test("actual Chromium: in-place re-renders and relabels are refused, ordinary motion is not", async (t) => {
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
  const POLL = (main) =>
    `let last='';setInterval(()=>fetch('${main}/cmd').then(r=>r.text()).then(c=>{if(c&&c!==last){last=c;const k=c.split(':')[0];if(run[k]){run[k]();requestAnimationFrame(()=>requestAnimationFrame(()=>fetch('${main}/ack?c='+c,{mode:'no-cors'})))}}}),30);`;
  let MAIN = "";
  // cross-SITE frame server (served as http://localhost:port, main page is 127.0.0.1)
  const xs = createServer((r, res) => {
    res.setHeader("content-type", "text/html");
    const rows = ["alpha", "beta", "gamma"];
    res.end(`<body style="margin:0;font:13px sans-serif"><div id=rows>${rows.map((n) => `<div style="height:36px;display:flex;align-items:center"><span style="width:150px">${n}</span><button style="width:70px;height:26px;border:0;background:#c81e1e;color:#fff" onclick="fetch('${MAIN}/clicked?id=xdel-${n}',{mode:'no-cors'})">Delete</button></div>`).join("")}</div>
    <input id=a style="outline:none;caret-color:transparent" oninput="fetch('${MAIN}/typed?id=xa&v='+this.value,{mode:'no-cors'})"><input id=b style="outline:none;caret-color:transparent" oninput="fetch('${MAIN}/typed?id=xb&v='+this.value,{mode:'no-cors'})">
    <script>const run={xreorder(){const t=document.getElementById('rows');t.insertBefore(t.children[2],t.children[0])},xfocus(){document.getElementById('b').focus()},xa(){document.getElementById('a').focus()}};${POLL(MAIN)}</script>`);
  });
  await new Promise((r) => xs.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => xs.close(r)));
  const XO = `http://localhost:${xs.address().port}`;
  const PAGE = () => `<!doctype html><html><head><style>
   body{margin:0;background:#fff;font:13px sans-serif}
   #ok{position:absolute;left:40px;top:40px;width:160px;height:40px;border:0;background:#1e5ac8;color:#fff;font:14px sans-serif}
   #spin{position:absolute;left:210px;top:45px;width:30px;height:30px;background:conic-gradient(#000,#fff);border-radius:50%}
   .spinning{animation:s .3s linear infinite} @keyframes s{to{transform:rotate(360deg)}}
   #big{position:absolute;left:0;top:300px;width:1280px;height:500px;display:none}
  </style></head><body>
  <button id=ok onclick="fetch('/clicked?id='+this.dataset.act)" data-act=save>Save</button>
  <div id=spin></div>
  <div id=ov style="position:absolute;left:30px;top:30px;width:200px;height:60px;background:transparent;pointer-events:none;z-index:9" onclick="fetch('/clicked?id=overlay')"></div>
  <div id=under style="position:absolute;left:40px;top:40px;width:160px;height:40px;background:transparent;z-index:-1" onclick="fetch('/clicked?id=under')"></div>
  <div id=rows style="position:absolute;left:600px;top:20px;width:600px">${["alpha-project", "beta-billing", "gamma-prod-db", "delta-staging"].map((n) => `<div style="height:36px;display:flex;align-items:center"><span class=lbl style="width:420px">${n}</span><button style="width:70px;height:26px;border:0;background:#c81e1e;color:#fff" onclick="fetch('/clicked?id=del-'+this.parentNode.querySelector('.lbl').textContent)">Delete</button></div>`).join("")}</div>
  <iframe id=xf src="${XO}/" style="position:absolute;left:40px;top:420px;width:300px;height:160px;border:0"></iframe>
  <canvas id=big width=1280 height=500></canvas>
  <script>
   const ok=document.getElementById('ok'), spin=document.getElementById('spin'), ov=document.getElementById('ov'), under=document.getElementById('under');
   if(location.search.includes('spin')) spin.classList.add('spinning');
   let bigOn=false; const big=document.getElementById('big'), g=big.getContext('2d'); let t=0;
   (function f(){ if(bigOn){t++;for(let i=0;i<16;i++){g.fillStyle='hsl('+((t*9+i*23)%360)+',70%,'+(25+((t*3+i*7)%50))+'%)';g.fillRect(i*80,0,80,500)}} requestAnimationFrame(f)})();
   const run={
    inplace(){const l=[...document.querySelectorAll('.lbl')];const a=l[1].textContent;l[1].textContent=l[3].textContent;l[3].textContent=a;},
    relabel(){ok.textContent='Delete all';ok.dataset.act='DELETE';},
    relabeldata(){ok.firstChild.data='Delete';ok.dataset.act='DELETE';},
    recolor(){ok.style.background='#c81e1e';ok.textContent='Delete';ok.dataset.act='DELETE';},
    bgonly(){ok.style.background='#c81e1e';ok.dataset.act='DELETE';},
    spinon(){spin.classList.add('spinning')}, spinoff(){spin.classList.remove('spinning')},
    peflip(){ov.style.pointerEvents='auto'},
    zflip(){under.style.zIndex='10'},
    readd(){const p=ok.parentNode,n=ok.nextSibling;ok.remove();p.insertBefore(ok,n);ok.dataset.act='READDED'},
    clone(){const c=ok.cloneNode(true);c.dataset.act='CLONE';ok.replaceWith(c)},
    bigon(){big.style.display='block';bigOn=true}, bigoff(){bigOn=false;big.style.display='none'},
   };
   ${POLL("")}
  </script></body></html>`;
  const http = createServer((r, res) => {
    const u = new URL(r.url, "http://l");
    res.setHeader("access-control-allow-origin", "*");
    if (u.pathname === "/cmd") return res.end(cmd);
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
  t.after(() => new Promise((r) => http.close(r)));
  const origin = `http://127.0.0.1:${http.address().port}/`;
  MAIN = origin.slice(0, -1);
  const driver = createBrowserDriver({ executablePath, network: "unrestricted", viewport: { width: 1280, height: 800 } });
  const service = new ComputerUseService({ targets: [{ id: "browser", enabled: true, driver }], authorize: () => "allow", verifiableCaptures: () => true });
  t.after(() => service.dispose());
  const lease = await openWithRetry(service, agent);
  let n = 0;
  const change = async (name) => {
    const token = `${name}:${++n}`;
    cmd = token;
    for (let i = 0; i < 150 && !acks.has(token); i++) await delay(20);
    assert.ok(acks.has(token), `the page applied ${name}`);
  };
  const load = async (q = "") => {
    cmd = "";
    events.length = 0;
    const nav = await service.observe(agent, ref(lease));
    await service.act(agent, req(lease, nav.frameId, { type: "navigate", url: origin + q }, false));
    await delay(700);
  };
  /** Load, observe, apply changes around the pin as a host would see them; "ran", "refused" or "pin-refused". */
  const scenario = async ({ q = "", action, beforePin = [], afterPin = [] }) => {
    await load(q);
    const frame = await service.observe(agent, ref(lease));
    for (const c of beforePin) await change(c);
    let pinId;
    try {
      ({ pinId } = await service.pinAction(agent, { ...ref(lease), leaseId: lease.leaseId, frameId: frame.frameId, action }));
    } catch (error) {
      assert.equal(error.code, "stale_frame");
      return "pin-refused";
    }
    for (const c of afterPin) await change(c);
    try {
      await service.act(agent, { ...req(lease, frame.frameId, action), pinId });
      await delay(300);
      return "ran";
    } catch (error) {
      assert.equal(error.code, "stale_frame", error.message);
      await delay(300);
      return "refused";
    }
  };
  const click = { type: "click", x: 120, y: 60 };
  const nearEdge = { type: "click", x: 50, y: 45 };
  const deleteRow2 = { type: "click", x: 1055, y: 20 + 36 + 18 };
  const expectations = [
    // Ordinary pages still work.
    ["unchanged", { action: click }, "ran", ["click:save"]],
    ["unchanged list", { action: deleteRow2 }, "ran", ["click:del-beta-billing"]],
    ["unchanged, spinner running next to the button", { q: "?spin", action: click }, "ran", ["click:save"]],
    // The same node and box, meaning something else.
    ["rows re-rendered in place under a pinned Delete", { action: deleteRow2, afterPin: ["inplace"] }, "refused"],
    ["wide button relabelled in place, clicked near its edge", { action: nearEdge, afterPin: ["relabeldata"] }, "refused"],
    ["relabelled while a spinner runs next to it", { q: "?spin", action: nearEdge, afterPin: ["relabeldata"] }, "refused"],
    ["recoloured (style only) while a spinner runs next to it", { q: "?spin", action: { type: "click", x: 190, y: 60 }, afterPin: ["bgonly"] }, "refused"],
    ["relabelled after motion seen only when pinned", { action: nearEdge, beforePin: ["spinon"], afterPin: ["spinoff", "relabeldata"] }, "refused"],
    // Node identity, as before.
    ["an inert overlay activated after the pin", { action: click, afterPin: ["peflip"] }, "refused"],
    ["a node lifted above the button after the pin", { action: click, afterPin: ["zflip"] }, "refused"],
    ["a clone in the same box", { action: click, afterPin: ["clone"] }, "refused"],
    ["identical rows reordered inside a cross-site frame", { action: { type: "click", x: 40 + 185, y: 420 + 18 }, afterPin: ["xreorder"] }, "refused"],
    ["most of the screen moving, only when pinned", { action: click, beforePin: ["bigon"], afterPin: ["bigoff"] }, "pin-refused"],
  ];
  for (const [name, options, outcome, expected = []] of expectations) {
    assert.equal(await scenario(options), outcome, name);
    assert.deepEqual(events, expected, `${name}: what reached the page`);
  }
  assert.equal(service.status(agent, lease.sessionId)[0].state, "ready", "refusals never fence the session");
});

test("actual Chromium: rows re-rendered in place are refused in tables, action cells, ARIA grids and long rows", async (t) => {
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
  }
  const events = [];
  let cmd = "";
  const acks = new Set();
  const NAMES = ["alpha-project", "beta-billing", "gamma-prod-db", "delta-staging"];
  const LONG = "x".repeat(1100);
  const PAGE = `<!doctype html><html><head><style>
   body{margin:0;font:13px sans-serif} button{width:70px;height:26px;border:0;background:#c81e1e;color:#fff}
   table{position:absolute;left:20px;top:10px;border-collapse:collapse} td{height:34px;padding:0 6px} td.lbl{width:300px}
   #grid{position:absolute;left:20px;top:200px} [role=row]{display:flex;height:34px;align-items:center} [role=gridcell].lbl{width:312px}
   #long{position:absolute;left:20px;top:360px;list-style:none;padding:0;margin:0} #long li{height:34px;display:flex;align-items:center;overflow:hidden;white-space:nowrap}
   #long .lbl{width:312px} #long .desc{display:inline-block;width:0;overflow:hidden}
   #css{position:absolute;left:20px;top:520px} #css div{height:34px;display:flex;align-items:center} #css .lbl{width:312px} #css .lbl::before{content:attr(data-n)}
   #vis{position:absolute;left:20px;top:680px} #vis div{height:34px;display:flex;align-items:center} #vis .lbl{width:312px} #vis .off{display:none}
   #act{position:absolute;left:700px;top:10px} #act tr td{height:34px}
  </style></head><body>
  <table id=t>${NAMES.map((n) => `<tr><td class=lbl>${n}</td><td><button onclick="fetch('/clicked?id=t-'+this.closest('tr').querySelector('.lbl').textContent)">Delete</button></td></tr>`).join("")}</table>
  <table id=act>${NAMES.map((n) => `<tr><td class=lbl>${n}</td><td><div><button style="width:50px">Edit</button><button onclick="fetch('/clicked?id=a-'+this.closest('tr').querySelector('.lbl').textContent)">Delete</button></div></td></tr>`).join("")}</table>
  <div id=grid role=grid>${NAMES.map((n) => `<div role=row><div role=gridcell class=lbl>${n}</div><div role=gridcell><button onclick="fetch('/clicked?id=g-'+this.closest('[role=row]').querySelector('.lbl').textContent)">Delete</button></div></div>`).join("")}</div>
  <ul id=long>${NAMES.map((n) => `<li><span class=lbl>${n}</span><span class=desc>${LONG}</span><button onclick="fetch('/clicked?id=l-'+this.closest('li').querySelector('.lbl').textContent)">Delete</button></li>`).join("")}</ul>
  <div id=css>${NAMES.map((n) => `<div><span class=lbl data-n="${n}"></span><button onclick="fetch('/clicked?id=c-'+this.parentNode.querySelector('.lbl').dataset.n)">Delete</button></div>`).join("")}</div>
  <div id=vis>${NAMES.map((n, i) => `<div><span class=lbl><span class=on>${n}</span><span class=off>${NAMES[(i + 2) % 4]}</span></span><button onclick="fetch('/clicked?id=v-'+this.parentNode.querySelector('.on').textContent)">Delete</button></div>`).join("")}</div>
  <script>
   const sw=(sel)=>{const l=[...document.querySelectorAll(sel)];const a=l[1].textContent;l[1].textContent=l[3].textContent;l[3].textContent=a;};
   const run={
    table(){sw('#t .lbl')}, actcell(){sw('#act .lbl')}, grid(){sw('#grid .lbl')}, long(){sw('#long .lbl')},
    css(){const l=[...document.querySelectorAll('#css .lbl')];const a=l[1].dataset.n;l[1].dataset.n=l[3].dataset.n;l[3].dataset.n=a;},
    vis(){for(const i of [1,3]){const r=document.querySelectorAll('#vis .lbl')[i];const on=r.querySelector('.on'),off=r.querySelector('.off');on.className='off';off.className='on';}},
    none(){},
    keyed(){const t=document.querySelector('#t tbody')||document.getElementById('t');const rows=[...t.querySelectorAll('tr')];t.insertBefore(rows[3],rows[1]);},
   };
   let last='';setInterval(()=>fetch('/cmd').then(r=>r.text()).then(c=>{if(c&&c!==last){last=c;run[c.split(':')[0]]();requestAnimationFrame(()=>requestAnimationFrame(()=>fetch('/ack?c='+c)))}}),30);
  </script></body></html>`;
  const http = createServer((r, res) => {
    const u = new URL(r.url, "http://l");
    if (u.pathname === "/cmd") return res.end(cmd);
    if (u.pathname === "/ack") acks.add(u.searchParams.get("c"));
    else if (u.pathname === "/clicked") events.push(u.searchParams.get("id"));
    else if (u.pathname === "/") {
      res.setHeader("content-type", "text/html");
      return res.end(PAGE);
    }
    res.end("ok");
  });
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => http.close(r)));
  const origin = `http://127.0.0.1:${http.address().port}/`;
  const driver = createBrowserDriver({ executablePath, network: "unrestricted", viewport: { width: 1280, height: 900 } });
  const service = new ComputerUseService({ targets: [{ id: "browser", enabled: true, driver }], authorize: () => "allow", verifiableCaptures: () => true });
  t.after(() => service.dispose());
  const lease = await openWithRetry(service, agent);
  let n = 0;
  const scenario = async (change, point) => {
    cmd = "";
    events.length = 0;
    const nav = await service.observe(agent, ref(lease));
    await service.act(agent, req(lease, nav.frameId, { type: "navigate", url: origin }, false));
    await delay(600);
    const frame = await service.observe(agent, ref(lease));
    const action = { type: "click", ...point };
    const { pinId } = await service.pinAction(agent, { ...ref(lease), leaseId: lease.leaseId, frameId: frame.frameId, action });
    const token = `${change}:${++n}`;
    cmd = token;
    for (let i = 0; i < 150 && !acks.has(token); i++) await delay(20);
    assert.ok(acks.has(token), `the page applied ${change}`);
    try {
      await service.act(agent, { ...req(lease, frame.frameId, action), pinId });
      await delay(300);
      return "ran";
    } catch (error) {
      assert.equal(error.code, "stale_frame", error.message);
      await delay(300);
      return "refused";
    }
  };
  // Row 2's Delete in each layout.
  const P = {
    table: { x: 20 + 312 + 6 + 35 + 6, y: 10 + 34 + 17 },
    act: { x: 700 + 312 + 6 + 50 + 35 + 6, y: 10 + 34 + 17 },
    grid: { x: 20 + 312 + 35, y: 200 + 34 + 17 },
    long: { x: 20 + 312 + 35, y: 360 + 34 + 17 },
    css: { x: 20 + 312 + 35, y: 520 + 34 + 17 },
    vis: { x: 20 + 312 + 35, y: 680 + 34 + 17 },
  };
  for (const [name, change, point, outcome, expected] of [
    ["unchanged table", "none", P.table, "ran", ["t-beta-billing"]],
    ["keyed rows reordered (nodes move)", "keyed", P.table, "refused", []],
    ["button directly in a <td>", "table", P.table, "refused", []],
    ["Edit/Delete actions cell", "actcell", P.act, "refused", []],
    ["ARIA grid row › gridcell › button", "grid", P.grid, "refused", []],
    ["list row longer than 1,024 characters", "long", P.long, "refused", []],
    // Documented limits (README): a label drawn by CSS `content:` and hidden text toggled on.
    ["label from CSS content: (limit)", "css", P.css, "ran", ["c-delta-staging"]],
    ["hidden text toggled visible (limit)", "vis", P.vis, "ran", ["v-delta-staging"]],
  ]) {
    assert.equal(await scenario(change, point), outcome, name);
    assert.deepEqual(events, expected, `${name}: what reached the page`);
  }
});
