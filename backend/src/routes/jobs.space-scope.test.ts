/**
 * An API key can't file a job's runs into a space that leaves out an app
 * plugin (and so its hooks): POST /api/jobs, /import and PUT /:id refuse a
 * new such `defaults.spaceId` unless the request is a logged-in session, as
 * the spaces routes do (routes/spaces.ts). A space the job already has, or
 * one that keeps every plugin, is fine.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import express from "express";
import type { Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-jobs-space-scope-"));
process.env.CALLBOARD_DATA_DIR = tmpRoot;

const { jobsRouter } = await import("./jobs.js");
const { createSpace } = await import("../services/space-store.js");
const { getJob } = await import("../services/job-store.js");

const narrow = createSpace({ name: "Narrow", agentScope: { plugins: ["only"] } });
const wide = createSpace({ name: "Wide" });

let server: Server;
let base = "";
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    res.locals.authMethod = req.get("x-test-auth") === "bearer" ? "bearer" : "session";
    next();
  });
  app.use("/api/jobs", jobsRouter);
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => {
  server.close();
  rmSync(tmpRoot, { recursive: true, force: true });
});

const call = (method: string, path: string, auth: "bearer" | "session", body: unknown) =>
  fetch(`${base}/api/jobs${path}`, { method, headers: { "content-type": "application/json", "x-test-auth": auth }, body: JSON.stringify(body) });
let k = 0;
const def = (spaceId?: string, name = `rest-job-${++k}`) => ({
  name,
  description: "d",
  steps: [{ id: "s", type: "agent", prompt: "p" }],
  ...(spaceId && { defaults: { spaceId } }),
});

describe("job spaces that drop a plugin are a session's to set", () => {
  it("an API key can't create or import a job filed into a narrower space; a session can, and a wide space is fine", async () => {
    expect((await call("POST", "/", "bearer", def(narrow.id))).status).toBe(403);
    expect((await call("POST", "/import", "bearer", { job: def(narrow.id) })).status).toBe(403);
    expect((await call("POST", "/", "bearer", def(wide.id))).status).toBe(201);
    expect((await call("POST", "/", "session", def(narrow.id))).status).toBe(201);
  });

  it("an API key can't move a job into a narrower space, but may keep the one it has", async () => {
    const plain = def();
    const created = await call("POST", "/", "bearer", plain);
    expect(created.status).toBe(201);
    const plainId = (await created.json()).job.id as string;
    const id = (await (await call("POST", "/", "session", def(narrow.id, "operator-job"))).json()).job.id as string;
    expect((await call("PUT", `/${plainId}`, "bearer", def(narrow.id, plain.name))).status).toBe(403);
    expect(getJob(plainId)?.defaults?.spaceId).toBeUndefined();
    expect((await call("PUT", `/${id}`, "bearer", def(narrow.id, "operator-job"))).status).toBe(200);
  });
});
