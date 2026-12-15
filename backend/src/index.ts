import { computerUseRouter } from "./routes/computer-use.js";
import { setChatArchivedCheck, shutdownComputerUse } from "./services/computer-use.js";
import { closeComputerUseConnections } from "./services/computer-use-tools.js";
import { sandboxDesktopRouter } from "./routes/sandbox-desktop.js";
import { beginSandboxShutdown, sandboxAfterReaperPass, sandboxDrainHook, shutdownSandboxDesktop, startSandboxReaper } from "./services/sandbox-desktop.js";
import { spawn } from "child_process";
import { existsSync, readFileSync } from "fs";
import express from "express";
import path from "path";
import { fileURLToPath } from "url";

// Package root — resolved from backend/dist/index.js (or backend/src/index.ts via tsx).
// Works both in local dev (monorepo root) and global npm install (package root).
const __pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// Load .env: ~/.callboard/.env is the base config, then the project-root .env
// overrides it. This lets local dev runs use a local .env to override
// the global ~/.callboard config (e.g. different ports, passwords, log levels).
import { ENV_FILE, ensureDataDir, ensureEnvFile, ensureInstanceName, isValidIgnoredPrefix } from "./utils/paths.js";
import { loadCheckedEnvFile } from "./utils/env-loader.js";
import { operatorChildEnv } from "./utils/operator-env.js";
ensureDataDir();
const __isFirstRun = ensureEnvFile();
migrateDrawlatchDirs();
// Before anything reads drawlatch keys — see migrateDrawlatchKeyLayouts.
migrateDrawlatchKeyLayouts();
// Once, before any router, watcher or session reads an agent's caller.
migrateCallerBindings();
// Before the .env is read: tighten any credential file or directory left
// group- or world-readable (logged by path). See services/secret-inventory.ts.
repairDataDirSecretModes(createLogger("secret-modes"));
// Started by `callboard start` with stdout on its log file: keep that log
// bounded while we run (a no-op unless stdout really is that file). Not passed
// on to anything this process spawns.
{
  const logFile = process.env.CALLBOARD_LOG_FILE;
  delete process.env.CALLBOARD_LOG_FILE;
  if (logFile) startLogSizeWatch(logFile);
}
// Each file is checked before it is applied (`loadCheckedEnvFile`): an
// INSTANCE_NAME that fails validation is ignored, and auth keys assigned more
// than once with disagreeing values are dropped from that file — the shape an
// injected assignment leaves behind. See `utils/env-loader.ts`.
loadCheckedEnvFile(ENV_FILE);
{
  const rootEnv = path.join(__pkgRoot, ".env");
  // override: true — project-root .env takes priority over ~/.callboard/.env
  const parsed = loadCheckedEnvFile(rootEnv);
  if (parsed && Object.keys(parsed).length > 0 && __isFirstRun) {
    console.warn(`[callboard] Loaded .env from project root (overrides ${ENV_FILE}).`);
  }
}
// Ensure instance name exists in .env (generates one on first run)
ensureInstanceName();

import { warnIfControlPathsUnprotected } from "./services/protected-paths.js";
import { reportTrustedOrigins } from "./utils/same-origin.js";
import { recordProtectedRoots } from "./services/protected-root-identity.js";
import { parseCookies } from "./utils/cookies.js";
import rateLimit from "express-rate-limit";
import { CLIENT_KEY_LIMITER_VALIDATE, getClientKey } from "./utils/client-ip.js";
import { applyHttpHardening } from "./utils/security-headers.js";
import { apiBody, applyServerTimeouts, closeUnreadBodies, loginJsonBody, refuseUnmatched } from "./utils/body-admission.js";
import { limitConnectionsPerClient } from "./utils/connection-limit.js";
import { serveSpa } from "./utils/spa.js";
import { chatsRouter } from "./routes/chats.js";
import { streamRouter } from "./routes/stream.js";
import { imagesRouter } from "./routes/images.js";
import { queueRouter } from "./routes/queue.js";
import { heldRouter } from "./routes/held.js";
import { backgroundTasksRouter } from "./routes/background-tasks.js";
import { initHeldMessageDispatcher } from "./services/held-message-dispatcher.js";
import { isChatArchived } from "./services/chat-archived.js";
import { sweepInterruptedRuns, runStartupRecovery } from "./services/interrupted-runs.js";
import { startDaemonHeartbeat, writeHeartbeat } from "./services/daemon-heartbeat.js";
import { freezeRunMarkers } from "./services/run-markers.js";
import { foldersRouter } from "./routes/folders.js";
import { instanceNameRouter } from "./routes/instance-name.js";
import { gitRouter } from "./routes/git.js";
import { appPluginsRouter } from "./routes/app-plugins.js";
import { agentsRouter } from "./routes/agents.js";
import { agentSettingsRouter } from "./routes/agent-settings.js";
import { proxyRouter } from "./routes/proxy.js";
import { sessionsRouter } from "./routes/sessions.js";
import { themesRouter } from "./routes/themes.js";
import { customSkillsRouter } from "./routes/custom-skills.js";
import { keywordsRouter } from "./routes/keywords.js";
import { filesRouter } from "./routes/files.js";
import { canvasRouter } from "./routes/canvas.js";
import { storageRouter } from "./routes/storage.js";
import { artifactsRouter } from "./routes/artifacts.js";
import { mcpToolsRouter } from "./routes/mcp-tools.js";
import { openRouterRouter } from "./routes/openrouter.js";
import { voiceRouter } from "./routes/voice.js";
import { codexRouter } from "./routes/codex.js";
import { piRouter } from "./routes/pi.js";
import { modelsRouter } from "./routes/models.js";
import { enginesRouter } from "./routes/engines.js";
import { jobsRouter } from "./routes/jobs.js";
import { cardsRouter } from "./routes/cards.js";
import { spacesRouter } from "./routes/spaces.js";
import { apiKeysRouter } from "./routes/api-keys.js";
import { loginHandler, logoutHandler, checkAuthHandler, requireAllowedIp, requireAuth, requireSessionAuth, changePasswordHandler } from "./auth.js";
import { createLogger, describeLogLevel } from "./utils/logger.js";
import { installProcessGuards } from "./utils/process-guards.js";
import { sweepTrash } from "./utils/worktree-trash.js";
import { startUploadRetention } from "./services/upload-retention.js";
import { sweepClaudeSettingsFiles } from "./services/claude-settings-file.js";
import { initScheduler, shutdownScheduler } from "./services/cron-scheduler.js";
import { initJobRunner, shutdownJobRunner } from "./services/job-runner.js";
import { migrateCardsToMetadata, repairStrandedCardFields } from "./services/card-migration.js";
import { initEventWatchers, shutdownEventWatchers } from "./services/event-watcher.js";
import { shutdownAuditLog } from "./services/audit-log.js";
import { shutdownDebounce } from "./services/trigger-debounce.js";
import { initCliWatcher, shutdownCliWatcher } from "./services/cli-watcher.js";
import { repairDataDirSecretModes } from "./services/secret-inventory.js";
import { startLogSizeWatch } from "@wolpertingerlabs/drawlatch/shared/daemon-files";
import { getAgentSettings, migrateCallerBindings, migrateDrawlatchDirs, migrateDrawlatchKeyLayouts } from "./services/agent-settings.js";
import { ensureCallerEnrolled } from "./services/proxy-singleton.js";
import { startLocalDaemon, stopLocalDaemon } from "./services/local-daemon.js";
import { initSdkInfoCache } from "./services/sdk-info.js";
import { getClaudeAuthStatus } from "./services/claude-auth-status.js";
import { initOpenRouterModelsCache, stopOpenRouterModelsRefresh } from "./services/openrouter-models.js";
import { initCodexModelsCache } from "./services/codex-models.js";
import { buildSystemInfo } from "./services/system-info.js";

const log = createLogger("server");

// Process-level guards: survive stray unhandled rejections (e.g. from
// provider SDKs), log-and-exit on uncaught exceptions. Must be installed
// before any async subsystem starts.
installProcessGuards();

const app = express();
const isProduction = process.env.NODE_ENV === "production";
const PORT = (!isProduction && process.env.DEV_PORT_SERVER) || process.env.PORT || 8000;

// Hardening headers, no X-Powered-By, and deliberately no CORS: every browser
// client is same-origin. See applyHttpHardening.
applyHttpHardening(app);
app.use(parseCookies);

// No body is read before a request is admitted: the allowlist, the rate
// limiters and authentication all come first, and then each route gets a
// parser sized for it. A refusal sent while the body is still unread closes the
// connection rather than draining it. See utils/body-admission.ts.
app.use(closeUnreadBodies);

// ── Rate limiting ──────────────────────────────────────────────────
// Strict limiter for public/unauthenticated endpoints
const publicLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 20, // 20 requests per minute per client
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests, please try again later." },
  // Key on the real client. Behind a loopback reverse proxy (e.g. `tailscale
  // serve`) every request arrives from loopback, so without this all remote
  // clients would share one bucket — letting a single caller lock everyone out
  // of login. We resolve forwarding headers only for loopback traffic; see
  // utils/client-ip.ts, which also explains the validation checks turned off.
  keyGenerator: getClientKey,
  validate: CLIENT_KEY_LIMITER_VALIDATE,
});

// General limiter for authenticated API endpoints
const apiLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 300, // 300 requests per minute per client
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests, please try again later." },
  keyGenerator: getClientKey,
  validate: CLIENT_KEY_LIMITER_VALIDATE,
  skip: (req) => {
    // Skip rate limiting for SSE/stream endpoints and high-frequency polling
    return req.path.endsWith("/stream") || req.path.endsWith("/poll");
  },
});

// The remote-access IP allowlist gates EVERY /api route, and it has to be
// mounted here — above the auth routes — to make that true. It used to be the
// first block of `requireAuth`, which is registered below them, so an off-list
// public client reached `/api/auth/login` and `/api/auth/check` unimpeded while
// every other route returned 403. Login is precisely the endpoint an address
// gate exists to protect: it is the one an off-list client can attack without a
// credential. See `requireAllowedIp`.
app.use("/api", requireAllowedIp);

// Apply public rate limiter to unauthenticated auth endpoints
app.use("/api/auth/login", publicLimiter);
app.use("/api/auth/logout", publicLimiter);
app.use("/api/auth/check", publicLimiter);

// Auth routes (public, rate-limited)
app.post(
  "/api/auth/login",
  // #swagger.tags = ['Auth']
  // #swagger.summary = 'Login with password'
  // #swagger.description = 'Authenticate with the server password. Returns a session cookie on success. Rate limited to 3 attempts per minute per IP.'
  /* #swagger.requestBody = {
    required: true,
    content: {
      "application/json": {
        schema: {
          type: "object",
          required: ["password"],
          properties: {
            password: { type: "string", description: "Server password" }
          }
        }
      }
    }
  } */
  /* #swagger.responses[200] = { description: "Login successful" } */
  /* #swagger.responses[401] = { description: "Invalid password" } */
  /* #swagger.responses[429] = { description: "Rate limited — too many attempts" } */
  // The only body read before authentication: a few KB, a short deadline.
  loginJsonBody(),
  loginHandler,
);
app.post(
  "/api/auth/logout",
  // #swagger.tags = ['Auth']
  // #swagger.summary = 'Logout'
  // #swagger.description = 'Destroy the current session and clear the session cookie.'
  /* #swagger.responses[200] = { description: "Logout successful" } */
  logoutHandler,
);
app.get(
  "/api/auth/check",
  // #swagger.tags = ['Auth']
  // #swagger.summary = 'Check authentication status'
  // #swagger.description = 'Returns whether the current session cookie is valid.'
  /* #swagger.responses[200] = { description: "Auth status" } */
  checkAuthHandler,
);

// All /api routes below require auth + rate limiting. (The IP allowlist is
// mounted further up, so that it also covers the auth routes above.)
app.use("/api", requireAuth);
app.use("/api", apiLimiter);
// Authenticated bodies: a per-route limit (1 MB unless the route needs more)
// and a per-request deadline. Must stay below requireAuth and the limiter.
app.use("/api", apiBody());

// Serve OpenAPI spec (requires auth)
app.get("/api/docs", (_req, res) => {
  // #swagger.ignore = true
  const __dir = path.dirname(fileURLToPath(import.meta.url));
  const specPath = path.join(__dir, "../swagger.json");
  if (existsSync(specPath)) {
    const spec = JSON.parse(readFileSync(specPath, "utf-8"));
    res.json(spec);
  } else {
    res.status(404).json({ error: "API spec not found. Run: npm run swagger" });
  }
});

app.use("/api/chats", chatsRouter);
app.use("/api/chats", streamRouter);
app.use("/api/chats", heldRouter);
app.use("/api/chats", backgroundTasksRouter);
app.use("/api/computer-use", computerUseRouter);
app.use("/api/sandbox-desktop", sandboxDesktopRouter);
app.use("/api/images", imagesRouter);
app.use("/api/chats", imagesRouter);
app.use("/api/queue", queueRouter);
app.use("/api/folders", foldersRouter);
app.use("/api/git", gitRouter);
app.use("/api/app-plugins", appPluginsRouter);
app.use("/api/agents", agentsRouter);
app.use("/api/agent-settings", agentSettingsRouter);
app.use("/api/proxy", proxyRouter);
app.use("/api/sessions", sessionsRouter);
app.use("/api/themes", themesRouter);
app.use("/api/custom-skills", customSkillsRouter);
app.use("/api/keywords", keywordsRouter);
app.use("/api/files", filesRouter);
app.use("/api/canvas", canvasRouter);
app.use("/api/storage", storageRouter);
app.use("/api/artifacts", artifactsRouter);
app.use("/api/mcp-tools", mcpToolsRouter);
app.use("/api/openrouter", openRouterRouter);
// Composer voice input and message read-aloud; spends OpenRouter credit like /api/themes/generate.
app.use("/api/voice", voiceRouter);
app.use("/api/codex", codexRouter);
app.use("/api/pi", piRouter);
// Manual model-catalog refresh for every provider's picker.
app.use("/api/models", modelsRouter);
// Per-engine runtime/version/credential status. Deliberately not part of
// /api/system-info — see routes/engines.ts.
app.use("/api/engines", enginesRouter);
app.use("/api/jobs", jobsRouter);
app.use("/api/cards", cardsRouter);
app.use("/api/spaces", spacesRouter);
app.use("/api/api-keys", apiKeysRouter);

// Instance name endpoints (reads: any auth; writes: session + same origin)
app.use("/api/instance-name", instanceNameRouter);

// Ignored project directories endpoints (requires auth)
import { DEFAULT_IGNORED_PROJECT_DIR_PREFIXES, getIgnoredProjectDirPrefixes, saveIgnoredProjectDirPrefixes } from "./utils/paths.js";
import { clearListCaches } from "./services/list-caches.js";

app.get("/api/ignored-project-dirs", (_req, res) => {
  // #swagger.tags = ['Settings']
  // #swagger.summary = 'Get ignored project-dir prefixes'
  // #swagger.description = 'Returns the configured list of project-dir names whose subtrees are filtered out of chat listings and chat search, plus the built-in defaults.'
  res.json({
    prefixes: getIgnoredProjectDirPrefixes(),
    defaults: [...DEFAULT_IGNORED_PROJECT_DIR_PREFIXES],
  });
});

app.put("/api/ignored-project-dirs", (req, res) => {
  // #swagger.tags = ['Settings']
  // #swagger.summary = 'Update ignored project-dir prefixes'
  // #swagger.description = 'Replace the ignored prefix list. A project dir is hidden from chat listings and skipped by chat search — including a search that names it outright — when its slugified name equals one of these entries or continues past it at a separator (`-`, the slugified `/`). A name that merely shares leading characters, such as `-tmpish` against `-tmp`, is not matched. An entry written with a trailing `-` matches its whole subtree as spelled.'
  const { prefixes } = req.body ?? {};
  if (!Array.isArray(prefixes)) {
    return res.status(400).json({ error: "prefixes must be an array of strings" });
  }
  if (prefixes.some((p) => typeof p !== "string")) {
    return res.status(400).json({ error: "every prefix must be a string" });
  }
  // Project dirs are slugified paths, so a prefix that can ever match one holds
  // nothing but `[A-Za-z0-9-]`. Rejecting the rest is not a new restriction on
  // anything useful — such a prefix could never match a directory — and it is
  // the layer above the argv array that now carries these values into `find`.
  // Until that array existed, this endpoint was remote command execution: a
  // prefix of `evil$(id > /tmp/proof)` ran on the next `GET /api/chats`.
  const invalid = prefixes.filter((p: string) => !isValidIgnoredPrefix(p.trim()));
  if (invalid.length > 0) {
    return res.status(400).json({
      error: `A project-dir prefix may contain only letters, digits and hyphens — project dirs are slugified paths, so anything else can never match one. Rejected: ${invalid.map((p: string) => JSON.stringify(p)).join(", ")}`,
    });
  }
  const saved = saveIgnoredProjectDirPrefixes(prefixes);
  // Invalidate the listing caches so the next /api/chats call reflects the
  // change.
  clearListCaches();
  res.json({ prefixes: saved, defaults: [...DEFAULT_IGNORED_PROJECT_DIR_PREFIXES] });
});

// User contact info endpoints (requires auth)
import { getUserContact, saveUserContact } from "./services/user-contact.js";
import { getUserContactAvailability } from "./services/contact-channel-availability.js";

app.get("/api/user-contact", (_req, res) => {
  // #swagger.tags = ['Settings']
  // #swagger.summary = 'Get the user contact info'
  // #swagger.description = 'Returns the user contact channels (Discord, Telegram, phone, email), each with a handle and an on/off toggle.'
  res.json(getUserContact());
});

app.get("/api/user-contact/availability", async (req, res) => {
  // #swagger.tags = ['Settings']
  // #swagger.summary = "Which contact channels this instance's drawlatch credentials can deliver on"
  // #swagger.description = 'Reports, per notifiable channel (Discord, Telegram, email), whether the connection notify_user needs is present on a usable drawlatch caller — the default caller or any agent-bound one. `configured: false` means no usable caller exists; `channelsKnown: false` means the check itself failed and availability is unknown (fail open). Pass `refresh=1` to bypass the cached route listing — a throttled live daemon call, so reserve it for an explicit user gesture.'
  const refresh = req.query.refresh === "1" || req.query.refresh === "true";
  try {
    res.json(await getUserContactAvailability({ refresh }));
  } catch (err: any) {
    // Every dependency catches internally, so this is defensive — but a
    // rejection would reach Express 5's default handler as an HTML 500, and the
    // settings page waits on this JSON to render.
    log.warn(`Contact channel availability check failed: ${err?.message || err}`);
    res.status(502).json({ error: "Failed to check contact channel availability" });
  }
});

app.put("/api/user-contact", (req, res) => {
  // #swagger.tags = ['Settings']
  // #swagger.summary = 'Update the user contact info'
  // #swagger.description = 'Replace the user contact channels. Used by the notify_user tool to decide which channels the agent may use to reach the user.'
  const body = req.body;
  if (!body || typeof body !== "object") {
    return res.status(400).json({ error: "request body must be a contact info object" });
  }
  res.json(saveUserContact(body));
});

// Claude Code auth status. The decision lives in
// `services/claude-auth-status.ts` — it is the login modal's whole input, and
// it needs a suite that can drive the "an API key is configured but the CLI is
// not logged in" case, which importing this module cannot.
app.get(
  "/api/auth/claude-status",
  // #swagger.tags = ['Auth']
  // #swagger.summary = 'Check whether Claude Code needs a login on this machine'
  // #swagger.description = 'Reports whether Claude Code chats can authenticate here — from a configured API key or auth token, OpenRouter routing, a third-party provider, or a `claude auth login`. `loggedIn` false means no credential of any kind was found. Positive answers are cached for 60 seconds.'
  /* #swagger.responses[200] = { description: "Claude Code auth status" } */
  async (_req, res) => {
    res.json(await getClaudeAuthStatus());
  },
);

// System info (requires auth — version, environment, SDK info)
app.get(
  "/api/system-info",
  // #swagger.tags = ['System']
  // #swagger.summary = 'Get system information'
  // #swagger.description = 'Returns Callboard version, Node.js version, platform, Claude Agent SDK version, account info, and supported models.'
  /* #swagger.responses[200] = { description: "System information" } */
  async (_req, res) => {
    // Assembly lives in `services/system-info.ts` — see that module for why the
    // probes run concurrently and why not one of them is allowed to reject.
    // `__pkgRoot` is passed in because it is derived from *this* file's depth.
    res.json(await buildSystemInfo({ pkgRoot: __pkgRoot }));
  },
);

// Change password (requires auth — registered after requireAuth middleware)
app.post(
  "/api/auth/change-password",
  // #swagger.tags = ['Auth']
  // #swagger.summary = 'Change password'
  // #swagger.description = 'Change the server password. Requires current password. Invalidates all other sessions.'
  /* #swagger.requestBody = {
    required: true,
    content: {
      "application/json": {
        schema: {
          type: "object",
          required: ["currentPassword", "newPassword"],
          properties: {
            currentPassword: { type: "string", description: "Current password" },
            newPassword: { type: "string", description: "New password" }
          }
        }
      }
    }
  } */
  /* #swagger.responses[200] = { description: "Password changed successfully" } */
  /* #swagger.responses[400] = { description: "Missing required fields" } */
  /* #swagger.responses[401] = { description: "Current password is incorrect" } */
  changePasswordHandler,
);

// Webhooks are received and verified by the drawlatch daemon (which owns the
// ingestors and its own cloudflared tunnel) — callboard no longer terminates
// webhook traffic. It polls the daemon for buffered events via the event watcher.

// Restart endpoint — delegates to `callboard restart` CLI which handles
// the full stop → start lifecycle including PID file management.
app.post(
  "/api/restart",
  // #swagger.tags = ['System']
  // #swagger.summary = 'Restart the Callboard server'
  // #swagger.description = 'Spawns `callboard restart` as a detached process which stops the current server and starts a fresh one.'
  /* #swagger.responses[200] = { description: "Restart initiated" } */
  requireSessionAuth,
  (_req, res) => {
    log.info("Restart requested via API");
    res.json({ success: true, message: "Restarting..." });

    // Give the response time to flush before triggering restart
    setTimeout(() => {
      try {
        const bin = path.join(__pkgRoot, "bin/callboard.js");
        const child = spawn(process.execPath, [bin, "restart"], {
          detached: true,
          stdio: "ignore",
          // The operator's own values for the env-only keys, never a `.env`'s:
          // the CLI passes this on to the next daemon. See utils/operator-env.ts.
          env: operatorChildEnv(),
        });
        child.unref();
        log.info(`Spawned 'callboard restart' (PID ${child.pid})`);
      } catch (err: any) {
        log.error(`Failed to spawn callboard restart: ${err.message}`);
      }
    }, 500);
  },
);

// Serve frontend static files in production
const frontendDist = path.join(__pkgRoot, "frontend/dist");
serveSpa(app, frontendDist);
// Last: Express's own final handler reads an unmatched request's whole body
// before its 404. This answers at once and closes the connection instead.
app.use(refuseUnmatched);

// One-time cards-as-entity → cards-as-metadata migration. Must run before the
// server accepts requests and before initJobRunner resumes runs — both would
// otherwise read half-migrated shapes. Synchronous by design: it is a few
// hundred small file writes once, ever, and the daemon is not serving yet.
try {
  migrateCardsToMetadata();
} catch (err: any) {
  log.error(`Card migration failed: ${err.message} — the daemon continues on unmigrated data; the migration will retry on next boot`);
}

// Card fields stranded on a non-root chat by the first shipped migration are
// invisible to the sidebar and the Git page (card-rollup only projects from lineage roots), and
// the migration's marker means it will never revisit those installs. Runs on
// every boot, separately from the marker, and is idempotent — same placement
// rationale as the migration: before any request or run can read the half-
// repaired shape.
try {
  repairStrandedCardFields();
} catch (err: any) {
  log.error(`Stranded card repair failed: ${err.message} — affected cards keep showing stale fields; the repair retries on next boot`);
}

// Held messages ("Enqueue Send"): pause what the previous process left
// queued — the runs they waited on died with it — and install delivery as the
// completion handler's idle hook. Before listen, so no request or stop can
// see an unpaused item from the old process.
try {
  initHeldMessageDispatcher();
} catch (err: any) {
  log.error(`Held-message dispatcher init failed: ${err.message}`);
}

// Chats whose run the previous process died with (a restart, crash or power
// loss): flag them for the user, and settle the completion callbacks nothing
// will ever answer. Before listen, before the job runner and the CLI watcher,
// so no request or run can see half-swept state — though the sweep's own test
// (a marker older than this boot, no live run) keeps it correct regardless.
// Reads the previous heartbeat before this process writes its first.
try {
  sweepInterruptedRuns();
} catch (err: any) {
  log.error(`Interrupted-run sweep failed: ${err.message} — chats cut off by the restart are not flagged this boot`);
}

// Computer control refuses an archived chat. The check walks chat lineage,
// which computer control cannot import without closing a cycle through
// claude.ts, so it is handed in here.
setChatArchivedCheck(isChatArchived);

// No listen callback: Express 5's `app.listen(port, cb)` attaches `cb` with
// `once("error")` as well as for "listening", and leaves it attached after a
// successful listen, so a later server error (EMFILE on accept) would be
// swallowed. Any server error, at bind time or later, is rethrown instead, so
// the process guard logs it and exits as under Express 4: `callboard start`
// reads EADDRINUSE from the log.
const server = app.listen(PORT);
applyServerTimeouts(server);
// Per remote client (see addressBucket: a global IPv6 /64, otherwise one address); loopback is never counted.
limitConnectionsPerClient(server);
server.on("error", (err) => {
  throw err;
});
server.once("listening", () => {
  log.info(`Backend running on http://localhost:${PORT}`);
  // When the next boot should assume this process died, to within a minute.
  startDaemonHeartbeat();
  // Managed Sandbox desktop containers a previous run left behind (a crash,
  // a kill -9) are removed now and every few minutes. Only this data
  // directory's own: see sandbox-containers.ts.
  // The drain hook (outbox copy, keep-for-recovery) is installed before the first pass drains a crashed run's sandboxes.
  startSandboxReaper({ drainBeforeDestroy: sandboxDrainHook, afterPass: sandboxAfterReaperPass });
  log.info(`Log level: ${describeLogLevel()}`);
  log.info(`Config: ${ENV_FILE}`);
  warnIfControlPathsUnprotected();
  reportTrustedOrigins(log);
  // Where the protected roots are now: every confined spawn checks they haven't moved.
  recordProtectedRoots();

  if (__isFirstRun) {
    log.warn(`First run detected — created ${ENV_FILE}`);
    if (!process.env.AUTH_PASSWORD_HASH) {
      log.warn(`No password configured. Set one with: callboard set-password`);
    }
  }

  // Cache SDK info (account, models) in the background — non-blocking
  initSdkInfoCache();

  // Warm the OpenRouter tool-calling model list (public endpoint) — non-blocking
  initOpenRouterModelsCache();

  // Warm the Codex model catalog reported by the installed CLI — non-blocking
  initCodexModelsCache();

  // Initialize automation systems (non-blocking, log errors but don't crash)
  try {
    initScheduler();
  } catch (err: any) {
    log.error(`Scheduler init failed: ${err.message}`);
  }
  try {
    // Resumes non-terminal job runs (re-arms timers/event waits, harvests
    // step sessions that finished during downtime).
    initJobRunner();
  } catch (err: any) {
    log.error(`Job runner init failed: ${err.message}`);
  }
  try {
    initCliWatcher();
  } catch (err: any) {
    log.error(`CLI watcher init failed: ${err.message}`);
  }

  // Claude Code flag-settings files left by a daemon that died mid-session:
  // each holds the H-02 lockdown, pinned host env values included.
  try {
    const removed = sweepClaudeSettingsFiles();
    if (removed > 0) log.info(`Removed ${removed} stale Claude settings file(s)`);
  } catch (err: any) {
    log.warn(`Claude settings file sweep failed: ${err.message}`);
  }

  // Age out quarantined worktrees (~/.callboard/trash) past the retention
  // window. Archiving sweeps too; this bounds the trash on a server that
  // archives rarely. Conservative by construction — see utils/worktree-trash.ts.
  try {
    const swept = sweepTrash();
    if (swept.removed.length > 0) log.info(`Trash sweep removed ${swept.removed.length} expired quarantined worktree(s)`);
    for (const error of swept.errors) log.warn(`Trash sweep: ${error}`);
  } catch (err: any) {
    log.error(`Trash sweep failed: ${err.message}`);
  }

  // Temporary uploads a previous process left, now; uploads never used in a
  // chat, past their grace period, shortly after and then periodically.
  // Conservative by construction — see services/upload-retention.ts.
  try {
    startUploadRetention();
  } catch (err: any) {
    log.error(`Upload retention failed to start: ${err.message}`);
  }

  // Start the drawlatch daemon based on configured mode, then initialize event
  // watchers. Local: spawn + supervise a managed daemon, which writes the
  // default caller's keys at boot, before the watchers (which use getProxy())
  // come up. Remote: connect to the external daemon; callers arrive as
  // imported bundles.
  const settings = getAgentSettings();
  if (settings.proxyMode === "remote") {
    try {
      initEventWatchers();
    } catch (err: any) {
      log.error(`Event watcher init failed: ${err.message}`);
    }
    startRecovery();
  } else {
    void (async () => {
      try {
        const healthy = await startLocalDaemon();
        if (healthy) {
          await ensureCallerEnrolled("default");
        } else {
          log.warn("Local drawlatch daemon not healthy — proxy tools will be unavailable until it starts");
        }
      } catch (err: any) {
        log.error(`Failed to start local drawlatch daemon: ${err.message}`);
      }

      // Initialize event watchers once the daemon is up (or attempted).
      try {
        initEventWatchers();
      } catch (err: any) {
        log.error(`Event watcher init failed: ${err.message}`);
      }
      // Resumed agent runs may need the proxy tools, so after the daemon.
      startRecovery();
    })();
  }
});

// Deliver the callbacks already due and (when enabled) auto-continue chats the
// restart cut off — once automation is up. Once per process.
let recoveryStarted = false;
function startRecovery(): void {
  if (recoveryStarted) return;
  recoveryStarted = true;
  void runStartupRecovery().catch((err: any) => log.error(`Startup recovery failed: ${err?.message ?? err}`));
}

// Graceful shutdown
async function gracefulShutdown(signal: string) {
  log.info(`${signal} received, shutting down gracefully`);
  // Every run still going is about to be cut off: keep their markers (a
  // subprocess killed by the same signal would otherwise clear its own on the
  // way out), and record when this process was last alive.
  freezeRunMarkers();
  writeHeartbeat();
  await closeComputerUseConnections();
  // Managed sandbox drains (bounded at 30 s each, in parallel) run inside the
  // computer-use dispose below; `callboard stop` waits 45 s before SIGKILL.
  beginSandboxShutdown();
  await shutdownComputerUse().catch((error) => log.warn(`Computer-control shutdown: ${error instanceof Error ? error.message : "failed"}`));
  await shutdownSandboxDesktop().catch((error) => log.warn(`Sandbox desktop shutdown: ${error instanceof Error ? error.message : "failed"}`));
  shutdownScheduler();
  shutdownJobRunner();
  shutdownDebounce();
  shutdownEventWatchers();
  shutdownCliWatcher();
  stopOpenRouterModelsRefresh();

  // Best-effort, bounded: send queued audit records while drawlatch (in local
  // mode, the daemon stopped just below) can still receive them.
  await shutdownAuditLog(3000);

  // Stop the callboard-managed drawlatch daemon (no-op in remote mode).
  try {
    await stopLocalDaemon();
  } catch (err: any) {
    log.error(`Failed to stop local drawlatch daemon: ${err.message}`);
  }

  // The exit hooks below stop the provider subprocesses, so the next boot can
  // trust that none of this process's CLIs outlived it.
  writeHeartbeat({ cleanExit: true });
  process.exit(0);
}

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));
