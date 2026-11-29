/**
 * `/api/instance-name` — the friendly name shown in the sidebar header.
 *
 * Reading it is open to any authenticated caller. Changing it is not: the name
 * is stored in the data directory's `.env`, which the daemon reads at startup,
 * so a write is a startup-configuration change and is held to the same rule as
 * the other operator-only settings — a logged-in session (never a `cbk_` API
 * key or an agent) making a same-origin browser request.
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import { controlOriginError, requireSessionAuth } from "../auth.js";
import { generateInstanceName, getInstanceName, INSTANCE_NAME_MAX_LENGTH, isValidInstanceName, saveInstanceName } from "../utils/paths.js";

export const instanceNameRouter = Router();

function requireSameOrigin(req: Request, res: Response, next: NextFunction): void {
  if (controlOriginError(req)) {
    res.status(403).json({ error: "Changing the instance name requires a same-origin browser session." });
    return;
  }
  next();
}

const writeGuards = [requireSessionAuth, requireSameOrigin];

instanceNameRouter.get("/", (_req, res) => {
  res.json({ name: getInstanceName() });
});

instanceNameRouter.put("/", ...writeGuards, (req, res) => {
  const raw = (req.body as { name?: unknown } | undefined)?.name;
  if (typeof raw !== "string" || !raw.trim()) {
    res.status(400).json({ error: "Name is required" });
    return;
  }
  const name = raw.trim();
  if (!isValidInstanceName(name)) {
    res.status(400).json({
      error: `Instance name must be at most ${INSTANCE_NAME_MAX_LENGTH} characters of letters, numbers, punctuation, symbols and spaces — no control characters or line breaks.`,
    });
    return;
  }
  saveInstanceName(name);
  res.json({ name });
});

instanceNameRouter.post("/randomize", ...writeGuards, (_req, res) => {
  const name = generateInstanceName();
  saveInstanceName(name);
  res.json({ name });
});
