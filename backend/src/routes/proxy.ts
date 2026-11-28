/**
 * Proxy dashboard routes (read-only).
 *
 * Exposes read-only data from the drawlatch daemon to the frontend dashboard.
 * All connection/secret/listener *management* lives in drawlatch's own
 * password-gated dashboard now — callboard only reads:
 *
 *   GET /api/proxy/routes?alias=X     — available routes (connections/services)
 *   GET /api/proxy/ingestors?alias=X  — ingestor status (event sources)
 *   GET /api/proxy/events             — all stored events (newest first)
 *   GET /api/proxy/events/:source     — events for a specific connection
 */
import { Router } from "express";
import type { Request, Response } from "express";
import { getProxy, isProxyConfigured, fetchProxyRoutes } from "../services/proxy-singleton.js";
import { getAllEvents, getEvents, listEventSources } from "../services/event-log.js";
import { createLogger } from "../utils/logger.js";
import { parseIntParam } from "../utils/query-params.js";
import { isSafePathSegment, isValidCallerAlias } from "../services/caller-paths.js";

const log = createLogger("proxy-routes");

export const proxyRouter = Router();

/** GET /api/proxy/routes?alias=X — list available proxy routes (connections) */
proxyRouter.get("/routes", async (req: Request, res: Response): Promise<void> => {
  const alias = req.query.alias as string | undefined;
  // A caller alias names a key directory; refuse a malformed one outright.
  if (alias !== undefined && alias !== "" && !isValidCallerAlias(alias)) {
    res.status(400).json({ error: "Invalid caller alias" });
    return;
  }

  if (!alias || !isProxyConfigured()) {
    res.json({ routes: [], configured: !alias ? false : isProxyConfigured() });
    return;
  }

  // Shares the short-TTL cache used to build the agent system prompt, so
  // dashboard polling doesn't add load to the daemon's rate limiter.
  const { routes, configured, stale, error } = await fetchProxyRoutes(alias);

  if (!configured) {
    res.json({ routes: [], configured: false });
    return;
  }

  if (error && routes.length === 0) {
    log.warn(`Failed to fetch proxy routes for alias "${alias}": ${error}`);
    res.status(502).json({ error: "Failed to reach drawlatch daemon", routes: [], configured: true });
    return;
  }

  res.json({ routes, configured: true, ...(stale && { stale: true }) });
});

/** GET /api/proxy/ingestors?alias=X — list ingestor statuses (event sources) */
proxyRouter.get("/ingestors", async (req: Request, res: Response): Promise<void> => {
  const alias = req.query.alias as string | undefined;
  // A caller alias names a key directory; refuse a malformed one outright.
  if (alias !== undefined && alias !== "" && !isValidCallerAlias(alias)) {
    res.status(400).json({ error: "Invalid caller alias" });
    return;
  }

  if (!alias || !isProxyConfigured()) {
    res.json({ ingestors: [], configured: !alias ? false : isProxyConfigured() });
    return;
  }

  const client = getProxy(alias);
  if (!client) {
    res.json({ ingestors: [], configured: false });
    return;
  }

  try {
    const result = await client.callTool("ingestor_status");
    const ingestors = Array.isArray(result) ? result : [];
    res.json({ ingestors, configured: true });
  } catch (err: any) {
    log.warn(`Failed to fetch ingestor status for alias "${alias}": ${err.message}`);
    res.status(502).json({ error: "Failed to reach drawlatch daemon", ingestors: [], configured: true });
  }
});

/** GET /api/proxy/events — all stored events for a caller, newest first */
proxyRouter.get("/events", (req: Request, res: Response): void => {
  const caller = req.query.caller as string | undefined;
  if (!caller) {
    res.status(400).json({ error: "Missing required query parameter: caller" });
    return;
  }
  if (!isValidCallerAlias(caller)) {
    res.status(400).json({ error: "Invalid caller alias" });
    return;
  }
  const limit = parseIntParam(req.query.limit, { default: 100, min: 0 });
  const offset = parseIntParam(req.query.offset, { default: 0, min: 0 });

  const events = getAllEvents(caller, { limit, offset });
  const sources = listEventSources(caller);
  res.json({ events, sources });
});

/** GET /api/proxy/events/:source — events for a specific caller + connection alias */
proxyRouter.get("/events/:source", (req: Request, res: Response): void => {
  const caller = req.query.caller as string | undefined;
  if (!caller) {
    res.status(400).json({ error: "Missing required query parameter: caller" });
    return;
  }
  if (!isValidCallerAlias(caller)) {
    res.status(400).json({ error: "Invalid caller alias" });
    return;
  }
  const source = req.params.source as string;
  if (!isSafePathSegment(source)) {
    res.status(400).json({ error: "Invalid connection alias" });
    return;
  }
  const limit = parseIntParam(req.query.limit, { default: 100, min: 0 });
  const offset = parseIntParam(req.query.offset, { default: 0, min: 0 });
  const instanceId = req.query.instance_id as string | undefined;

  const events = getEvents(caller, source, { limit, offset, instanceId });
  res.json({ events });
});
