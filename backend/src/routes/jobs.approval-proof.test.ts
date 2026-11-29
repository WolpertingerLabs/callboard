/**
 * M-05: a job's approval gate is decided only by the logged-in operator, in
 * the browser, for the gate instance they were shown.
 *
 * Over real HTTP against the jobs router and the real runner (step sessions
 * stubbed): a bearer key, a cross-origin or Origin-less request, a missing,
 * foreign, spent or expired token, and every tool caller are refused; an
 * operator session with a fresh token approves (the positive control) and
 * rejects. Also the token never lands in the run file, the logs or tool
 * output, gates pending from before this change can still be answered, and
 * an approval timeout only routes onward in a job the operator saved.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { Writable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import winston from "winston";
import type { JobRun } from "shared";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-job-approval-"));
process.env.CALLBOARD_DATA_DIR = tmpRoot;

const store = await import("../services/job-store.js");
const runner = await import("../services/job-runner.js");
const tokens = await import("../services/job-approval-token.js");
const { jobsRouter } = await import("./jobs.js");
const { buildJobManagementTools } = await import("../services/job-management-tools.js");
const getLogger = (await import("../utils/logger.js")).default;

/** Everything any module logs during the run. */
let logged = "";
getLogger().add(
  new winston.transports.Stream({
    stream: new Writable({
      write(chunk, _enc, cb) {
        logged += chunk.toString();
        cb();
      },
    }),
  }),
);

let sent: Array<Record<string, unknown>> = [];
let chatCounter = 0;
runner.setJobRunnerDeps({
  sendMessage: async (params) => {
    sent.push(params as never);
    const emitter = new EventEmitter();
    const chatId = `chat-${++chatCounter}`;
    setImmediate(() => emitter.emit("event", { type: "chat_created", chatId }));
    return emitter;
  },
  stopSession: () => true,
  getActiveSession: () => undefined,
});
runner.initJobRunner();

let server: Server;
let base: string;
let origin: string;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  // Stands in for requireAuth: the test says how the caller authenticated.
  app.use((req, res, next) => {
    res.locals.authMethod = req.get("x-test-auth") === "bearer" ? "bearer" : "session";
    next();
  });
  app.use("/api/jobs", jobsRouter);
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  base = `${origin}/api/jobs`;
});
afterAll(async () => {
  runner.shutdownJobRunner();
  await new Promise((resolve) => server.close(resolve));
  rmSync(tmpRoot, { recursive: true, force: true });
});
beforeEach(() => {
  sent = [];
});

type CallInit = { method?: string; body?: unknown; auth?: "bearer" | "session"; origin?: string | null; headers?: Record<string, string> };
const call = (path: string, init: CallInit = {}) =>
  fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
    headers: {
      "content-type": "application/json",
      "x-test-auth": init.auth ?? "session",
      ...(init.origin === null ? {} : { origin: init.origin ?? origin }),
      ...init.headers,
    },
  });

const fetchRun = async (runId: string, auth: "bearer" | "session" = "session") => (await (await call(`/runs/${runId}`, { auth })).json()).run as JobRun;
const decide = (runId: string, body: Record<string, unknown>, init: CallInit = {}) => call(`/runs/${runId}/approval`, { method: "POST", body, ...init });

let jobSeq = 0;
/** ask (approval) → work (agent) → end, with optional approval-step overrides. */
function approvalJob(approval: Record<string, unknown> = {}, opts?: Parameters<typeof store.createJob>[1]) {
  return store.createJob(
    {
      id: `j${++jobSeq}`,
      name: `j${jobSeq}`,
      steps: [
        { id: "ask", type: "approval", message: "Deploy?", notify: false, next: "work", ...approval },
        { id: "work", type: "agent", prompt: "Do it", folder: tmpRoot, next: "end" },
        { id: "other", type: "agent", prompt: "Other", folder: tmpRoot, next: "end" },
      ],
    } as never,
    opts,
  );
}
const spawnWaiting = (approval: Record<string, unknown> = {}) => {
  const run = runner.spawnJobRun(approvalJob(approval).id, {});
  expect(store.getRun(run.runId)?.status).toBe("waiting_approval");
  return run.runId;
};
const statusOf = (runId: string) => store.getRun(runId)!.status;
/** Step ids in the run's history (stub sessions end at once, so steps finish immediately). */
const stepsRun = (runId: string) => store.getRun(runId)!.history.map((h) => h.stepId);

/** The text of a prompt handed to sendMessage (a string or an async iterable of messages). */
async function promptText(prompt: unknown): Promise<string> {
  if (typeof prompt === "string") return prompt;
  let out = "";
  for await (const m of prompt as AsyncIterable<unknown>) out += JSON.stringify(m);
  return out;
}

const ALLOW_ALL = { fileRead: "allow", fileWrite: "allow", codeExecution: "allow", webAccess: "allow" } as never;
function tools(principal?: { agentAlias?: string }) {
  const built = buildJobManagementTools({
    getCreatedBy: () => ({ kind: "chat", ref: "c" }),
    getPrincipal: () => principal,
    via: "agent",
    getPermissions: () => ALLOW_ALL,
  });
  return async (name: string, args: Record<string, unknown>) => {
    const found = built.find((t) => t.name === name)!;
    const result = await found.handler(args as never);
    return (result.content as Array<{ text: string }>).map((c) => c.text).join("");
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor: condition not met");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("the operator session (positive control)", () => {
  it("approves with the token from its own GET, and the run moves on", async () => {
    const runId = spawnWaiting();
    const run = await fetchRun(runId);
    expect(run.approvalToken).toMatch(/^\d+\./);
    const res = await decide(runId, { decision: "approve", approvalToken: run.approvalToken });
    expect(res.status).toBe(200);
    await waitFor(() => sent.length > 0);
    const after = store.getRun(runId)!;
    expect(after.history[0]).toMatchObject({ stepId: "ask", result: "approved", outputs: { decision: "approve", via: "ui" } });
    expect(after.history.map((h) => h.stepId)).toContain("work");
  });

  it("rejects, which follows the step's onReject route", async () => {
    const runId = spawnWaiting({ onReject: "other" });
    const res = await decide(runId, { decision: "reject", approvalToken: (await fetchRun(runId)).approvalToken });
    expect(res.status).toBe(200);
    await waitFor(() => sent.length > 0);
    await waitFor(() => stepsRun(runId).includes("other"));
    expect(stepsRun(runId)).not.toContain("work");
  });

  it("rejects to failure where there is no route", async () => {
    const runId = spawnWaiting();
    expect((await decide(runId, { decision: "reject", approvalToken: (await fetchRun(runId)).approvalToken })).status).toBe(200);
    expect(statusOf(runId)).toBe("failed");
  });
});

describe("refused callers", () => {
  it.each(["approve", "reject"])("a bearer API key cannot %s, even holding a valid token", async (decision) => {
    const runId = spawnWaiting();
    const token = (await fetchRun(runId)).approvalToken;
    const res = await decide(runId, { decision, approvalToken: token }, { auth: "bearer" });
    expect(res.status).toBe(403);
    expect(statusOf(runId)).toBe("waiting_approval");
  });

  it("a bearer API key is never given a token", async () => {
    const runId = spawnWaiting();
    const run = await fetchRun(runId, "bearer");
    expect(run.approvalToken).toBeUndefined();
    expect(run.activeStep?.approvalGate?.gateId).toBeTruthy();
  });

  it.each([
    ["a cross-origin request", { origin: "http://attacker.example" }],
    ["a request with no Origin", { origin: null }],
    ["a cross-site fetch", { headers: { "sec-fetch-site": "cross-site" } }],
  ] as const)("%s is refused", async (_label, init) => {
    const runId = spawnWaiting();
    const token = (await fetchRun(runId)).approvalToken;
    const res = await decide(runId, { decision: "approve", approvalToken: token }, init as CallInit);
    expect(res.status).toBe(403);
    expect(statusOf(runId)).toBe("waiting_approval");
  });

  it.each([
    ["allow-all operator chat", undefined],
    ["the run's own agent", { agentAlias: "writer" }],
  ])("the respond_job_approval tool cannot approve, from an %s", async (_label, principal) => {
    const job = approvalJob({}, principal && { principal });
    const run = runner.spawnJobRun(job.id, {});
    const text = await tools(principal)("respond_job_approval", { runId: run.runId, decision: "approve" });
    expect(text).toMatch(/can only be approved by the user/);
    expect(statusOf(run.runId)).toBe("waiting_approval");
    expect(sent).toHaveLength(0);
  });

  it("the tool may reject where that fails the run, and not where it routes onward", async () => {
    const failing = spawnWaiting();
    expect(await tools()("respond_job_approval", { runId: failing, decision: "reject" })).not.toMatch(/error/i);
    expect(statusOf(failing)).toBe("failed");

    const routed = spawnWaiting({ onReject: "other" });
    expect(await tools()("respond_job_approval", { runId: routed, decision: "reject" })).toMatch(/only the user can reject/);
    expect(statusOf(routed)).toBe("waiting_approval");
    expect(sent).toHaveLength(0);
  });

  it("the approval notifier is told to leave the decision to the user", async () => {
    runner.spawnJobRun(approvalJob({ notify: true }).id, {});
    await waitFor(() => sent.length > 0);
    const prompt = await promptText(sent[0].prompt);
    expect(prompt).toMatch(/only the user can approve it/);
    expect(prompt).not.toMatch(/telling any Callboard agent/);
  });
});

describe("token binding", () => {
  it("refuses a missing token", async () => {
    const runId = spawnWaiting();
    const res = await decide(runId, { decision: "approve" });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("approval_token_stale");
    expect(statusOf(runId)).toBe("waiting_approval");
  });

  it("refuses a token minted for another run", async () => {
    const a = spawnWaiting();
    const b = spawnWaiting();
    const tokenA = (await fetchRun(a)).approvalToken;
    expect((await decide(b, { decision: "approve", approvalToken: tokenA })).status).toBe(409);
    expect(statusOf(b)).toBe("waiting_approval");
  });

  it("refuses a token for an earlier instance of the same gate", async () => {
    const runId = spawnWaiting();
    const old = (await fetchRun(runId)).approvalToken;
    // Re-entering the step (a loop, a retry) mints a new gate instance.
    const run = store.getRun(runId)!;
    store.saveRun({ ...run, activeStep: { ...run.activeStep!, approvalGate: { gateId: "re-entered", openedAt: new Date().toISOString() } } });
    expect((await decide(runId, { decision: "approve", approvalToken: old })).status).toBe(409);
    expect(statusOf(runId)).toBe("waiting_approval");
  });

  it("refuses a replayed token, including at the run's next gate", async () => {
    const job = store.createJob({
      id: `two-gates-${++jobSeq}`,
      name: "two gates",
      steps: [
        { id: "first", type: "approval", message: "1?", notify: false, next: "second" },
        { id: "second", type: "approval", message: "2?", notify: false, next: "end" },
      ],
    } as never);
    const { runId } = runner.spawnJobRun(job.id, {});
    const token = (await fetchRun(runId)).approvalToken;
    expect((await decide(runId, { decision: "approve", approvalToken: token })).status).toBe(200);
    expect(store.getRun(runId)!.currentStepId).toBe("second");
    expect((await decide(runId, { decision: "approve", approvalToken: token })).status).toBe(409);
    expect(store.getRun(runId)!.currentStepId).toBe("second");
    expect(statusOf(runId)).toBe("waiting_approval");
  });

  it("refuses a tampered token", async () => {
    const runId = spawnWaiting();
    const token = (await fetchRun(runId)).approvalToken!;
    const [issued, mac] = token.split(".");
    const flipped = `${issued}.${mac[0] === "A" ? "B" : "A"}${mac.slice(1)}`;
    expect((await decide(runId, { decision: "approve", approvalToken: flipped })).status).toBe(409);
    expect((await decide(runId, { decision: "approve", approvalToken: `${Number(issued) + 1}.${mac}` })).status).toBe(409);
  });

  it("expires a day after issue, and on restart (a new key)", async () => {
    const runId = spawnWaiting();
    const run = store.getRun(runId)!;
    const issuedAt = Date.now();
    const token = tokens.issueApprovalToken(run, issuedAt)!;
    expect(tokens.verifyApprovalToken(run, token, issuedAt + 1000)).toEqual({ ok: true });
    expect(tokens.verifyApprovalToken(run, token, issuedAt + tokens.APPROVAL_TOKEN_TTL_MS + 1)).toEqual({ ok: false, reason: "expired" });

    const live = (await fetchRun(runId)).approvalToken;
    tokens.rotateApprovalTokenKeyForTesting();
    expect((await decide(runId, { decision: "approve", approvalToken: live })).status).toBe(409);
    // After the "restart" the browser fetches the run again, and that works.
    expect((await decide(runId, { decision: "approve", approvalToken: (await fetchRun(runId)).approvalToken })).status).toBe(200);
  });
});

describe("a gate re-opened by a run action can be answered with the next click", () => {
  const post = async (runId: string, action: string, auth: "bearer" | "session" = "session") =>
    (await (await call(`/runs/${runId}/${action}`, { method: "POST", body: {}, auth })).json()).run as JobRun;

  it("resume after a pause returns the gate's token, and it approves", async () => {
    const runId = spawnWaiting();
    expect((await post(runId, "pause")).approvalToken).toBeUndefined();
    const resumed = await post(runId, "resume");
    expect(resumed.status).toBe("waiting_approval");
    expect((await decide(runId, { decision: "approve", approvalToken: resumed.approvalToken })).status).toBe(200);
  });

  it("retry re-opens the gate with a new instance, and its response carries that gate's token", async () => {
    const runId = spawnWaiting();
    const oldToken = (await fetchRun(runId)).approvalToken;
    const oldGate = store.getRun(runId)!.activeStep!.approvalGate!.gateId;
    store.saveRun({ ...store.getRun(runId)!, status: "failed" });
    const retried = await post(runId, "retry-step");
    expect(retried.status).toBe("waiting_approval");
    expect(store.getRun(runId)!.activeStep!.approvalGate!.gateId).not.toBe(oldGate);
    expect((await decide(runId, { decision: "approve", approvalToken: oldToken })).status).toBe(409);
    expect((await decide(runId, { decision: "approve", approvalToken: retried.approvalToken })).status).toBe(200);
  });

  it("a bearer key's action responses never carry a token", async () => {
    const runId = spawnWaiting();
    await post(runId, "pause", "bearer");
    expect((await post(runId, "resume", "bearer")).approvalToken).toBeUndefined();
  });
});

describe("gates pending from before gate instances existed", () => {
  it("get an instance when read, and the operator can still answer them", async () => {
    const runId = spawnWaiting();
    const run = store.getRun(runId)!;
    const { approvalGate: _gone, ...legacyStep } = run.activeStep!;
    store.saveRun({ ...run, activeStep: legacyStep });
    expect(store.getRun(runId)!.activeStep?.approvalGate).toBeUndefined();

    const token = (await fetchRun(runId)).approvalToken;
    expect(token).toBeTruthy();
    expect(store.getRun(runId)!.activeStep?.approvalGate?.gateId).toBeTruthy();
    expect((await decide(runId, { decision: "approve", approvalToken: token })).status).toBe(200);
  });
});

describe("the token stays out of storage, logs and tool output", () => {
  it("never appears in the run file, the logs or get_job_run", async () => {
    const runId = spawnWaiting();
    const seen: string[] = [];
    for (let i = 0; i < 3; i++) seen.push((await fetchRun(runId)).approvalToken!);
    // Refused presentations log the refusal, never the token.
    await decide(runId, { decision: "approve", approvalToken: seen[0] }, { auth: "bearer" });
    await decide(runId, { decision: "approve", approvalToken: seen[1] }, { origin: "http://attacker.example" });
    await decide(spawnWaiting(), { decision: "approve", approvalToken: seen[2] });
    const toolText = (await tools()("get_job_run", { runId })) + (await tools()("list_job_runs", {}));

    const runFiles = readdirSync(join(tmpRoot, "jobs", "runs"))
      .map((f) => readFileSync(join(tmpRoot, "jobs", "runs", f), "utf8"))
      .join("\n");
    for (const token of seen) {
      const mac = token.split(".")[1];
      expect(runFiles).not.toContain(mac);
      expect(logged).not.toContain(mac);
      expect(toolText).not.toContain(mac);
    }
    expect(logged).toMatch(/Refused a bearer attempt to approve/);
  });
});

describe("approval timeouts only route onward in a job the operator saved", () => {
  const TIMEOUT = { timeoutHours: 0.00002, onTimeout: "other" }; // ~72ms

  it("a job saved by the operator's session follows onTimeout", async () => {
    const res = await call("", {
      method: "POST",
      body: {
        name: `op-saved-${++jobSeq}`,
        steps: [
          { id: "ask", type: "approval", message: "?", notify: false, next: "work", ...TIMEOUT },
          { id: "work", type: "agent", prompt: "w", folder: tmpRoot, next: "end" },
          { id: "other", type: "agent", prompt: "o", folder: tmpRoot, next: "end" },
        ],
      },
    });
    expect(res.status).toBe(201);
    const job = (await res.json()).job;
    expect(job.gateRoutesByOperator).toBe(true);
    const { runId } = runner.spawnJobRun(job.id, {});
    await waitFor(() => stepsRun(runId).includes("other"));
    expect(store.getRun(runId)!.history[0]).toMatchObject({ stepId: "ask", result: "timeout" });
  });

  it("a job saved with an API key, or rewritten by a tool, fails on timeout instead, and says so once", async () => {
    const created = await call("", {
      method: "POST",
      auth: "bearer",
      body: {
        name: `key-saved-${++jobSeq}`,
        steps: [
          { id: "ask", type: "approval", message: "?", notify: false, next: "work", ...TIMEOUT },
          { id: "work", type: "agent", prompt: "w", folder: tmpRoot, next: "end" },
          { id: "other", type: "agent", prompt: "o", folder: tmpRoot, next: "end" },
        ],
      },
    });
    const job = (await created.json()).job;
    expect(job.gateRoutesByOperator).toBe(false);
    const before = (logged.match(/If the route is intended/g) ?? []).length;
    const r1 = runner.spawnJobRun(job.id, {}).runId;
    const r2 = runner.spawnJobRun(job.id, {}).runId;
    await waitFor(() => statusOf(r1) === "failed" && statusOf(r2) === "failed");
    expect(store.getRun(r1)!.error).toMatch(/not last saved by the user/);
    expect(sent).toHaveLength(0);
    expect((logged.match(/If the route is intended/g) ?? []).length - before).toBe(1);
    expect(logged).toMatch(
      /created through the API before this check existed, counts as not saved\)\. If the route is intended, open the job in Settings → Jobs and save it/,
    );
  });

  it("the tools refuse to write an approval timeout route at all", async () => {
    const definition = JSON.stringify({
      name: `tool-${++jobSeq}`,
      steps: [
        { id: "ask", type: "approval", message: "?", notify: false, next: "work", ...TIMEOUT },
        { id: "work", type: "agent", prompt: "w", folder: tmpRoot, next: "end" },
        { id: "other", type: "agent", prompt: "o", folder: tmpRoot, next: "end" },
      ],
    });
    expect(await tools()("create_job", { definition_json: definition })).toMatch(/must fail on timeout/);
    const operatorJob = approvalJob({ timeoutHours: 1 }, { gateRoutesByOperator: true });
    expect(await tools()("update_job", { jobId: operatorJob.id, definition_json: definition })).toMatch(/must fail on timeout/);
    // A permitted rewrite still strips the operator's marker.
    const plain = JSON.stringify({ name: operatorJob.name, steps: operatorJob.steps });
    expect(await tools()("update_job", { jobId: operatorJob.id, definition_json: plain })).toMatch(/"updated":true/);
    expect(store.getJob(operatorJob.id)!.gateRoutesByOperator).toBe(false);
  });

  it("an operator's save through the API sets the marker again", async () => {
    const job = approvalJob({}, { gateRoutesByOperator: false });
    const res = await call(`/${job.id}`, { method: "PUT", body: { name: job.name, steps: job.steps } });
    expect(res.status).toBe(200);
    expect((await res.json()).job.gateRoutesByOperator).toBe(true);
    const viaKey = await call(`/${job.id}`, { method: "PUT", auth: "bearer", body: { name: job.name, steps: job.steps } });
    expect((await viaKey.json()).job.gateRoutesByOperator).toBe(false);
  });

  it.each([
    [{ createdBy: { kind: "ui" } }, true],
    // An API import may have used a bearer key: not trusted until re-saved.
    [{ createdBy: { kind: "api" } }, false],
    [{ createdBy: { kind: "chat" } }, false],
    [{ createdBy: { kind: "agent" } }, false],
    [{ createdBy: { kind: "ui" }, principal: { agentAlias: "writer" } }, false],
    [{}, false],
    [{ createdBy: { kind: "chat" }, gateRoutesByOperator: true }, true],
    [{ createdBy: { kind: "ui" }, gateRoutesByOperator: false }, false],
  ] as const)("legacy fallback: %j → %s", (def, expected) => {
    expect(store.definitionHasOperatorGateRoutes(def as never)).toBe(expected);
  });
});
