/**
 * API configuration profiles — mounted at /api/agent-settings/profiles.
 *
 *   GET    /                         — secret-free listing (the new-chat picker, list_api_profiles)
 *   POST   /:provider                — create { name, copyFrom? } (copy is server-side, secrets included)
 *   PUT    /:provider/active         — { id } make a profile (or "default") active
 *   PUT    /:provider/default-label  — { label } rename the Default profile
 *   PUT    /:provider/:id            — { name?, fields?, openRouterProfileId? }
 *   GET    /:provider/:id/usage      — how many chats run on it
 *   DELETE /:provider/:id
 *
 * The provider's Default profile is the top-level settings, edited through the
 * flat `PUT /api/agent-settings` as before; the full masked profiles come back
 * from `GET /api/agent-settings` under `apiProfiles`.
 *
 * Secrets follow the flat route's rule, per profile: a value equal to the exact
 * mask of the secret stored in THAT field of THAT profile means "keep it"; any
 * other value containing the mask character is refused. A mask is never
 * resolved against another profile, or against Default. No error ever echoes a
 * submitted value. See plans/api-config-profiles.md §7.
 */
import { Router } from "express";
import type { Request, Response } from "express";
import {
  API_PROFILE_FIELDS,
  DEFAULT_API_PROFILE_ID,
  apiProfileProviderForHarness,
  apiProfileSecretFields,
  isMaskedSecret,
  maskSecret,
  validateOpenRouterRequestParams,
  type AgentSettings,
  type ApiProfile,
  type ApiProfileProvider,
  type ApiProfileSummary,
  type ApiProfilesListing,
  type HarnessApiProfileProvider,
} from "shared/types/index.js";
import { requireSessionAuth } from "../auth.js";
import { getAgentSettings, isClaudeCodeRoutedThroughOpenRouter } from "../services/agent-settings.js";
import { isCodexRoutedThroughOpenRouter } from "../agents/adapters/codex/codexAuth.js";
import { resolveEffectiveSettings } from "../services/effective-settings.js";
import {
  ApiProfileWriteError,
  apiProfilesListing,
  createApiProfile,
  deleteApiProfile,
  findApiProfile,
  isApiProfileProvider,
  listApiProfiles,
  setActiveApiProfile,
  setDefaultApiProfileLabel,
  updateApiProfile,
  activeApiProfileId,
} from "../services/api-profiles.js";
import { chatFileService } from "../services/chat-file-service.js";
import { parseChatMetadata } from "../utils/chat-metadata.js";
import { refreshSdkInfoCache } from "../services/sdk-info.js";
import { refreshCodexModelsCache } from "../services/codex-models.js";
import { createLogger } from "../utils/logger.js";

const log = createLogger("api-profiles");

export const apiProfilesRouter = Router();

type FieldKind = "string" | "boolean" | "codexAuthMode" | "requestParams";

/** OpenRouter request parameters: JSON objects, validated by `validateOpenRouterRequestParams`. */
const REQUEST_PARAMS_FIELDS = new Set<string>(["claudeCodeOpenRouterRequestParams", "piOpenRouterRequestParams", "openRouterRequestParams"]);

const BOOLEAN_FIELDS = new Set<string>([
  "disablePromptCaching",
  "claudeCodeUseOpenRouter",
  "claudeCodeSubscriptionViaOpenRouter",
  "codexUseOpenRouter",
  "codexSubscriptionViaOpenRouter",
  "piDisablePromptCaching",
  "openRouterUtilityCompletions",
]);

function fieldKind(field: string): FieldKind {
  if (BOOLEAN_FIELDS.has(field)) return "boolean";
  if (field === "codexAuthMode") return "codexAuthMode";
  if (REQUEST_PARAMS_FIELDS.has(field)) return "requestParams";
  return "string";
}

/** A profile with every secret masked — the only form a profile leaves the daemon in. */
export function redactProfile<P extends ApiProfileProvider>(provider: P, profile: ApiProfile<P>): ApiProfile<P> {
  const fields: Record<string, unknown> = { ...profile.fields };
  for (const field of apiProfileSecretFields(provider)) {
    const value = fields[field];
    if (typeof value === "string" && value) fields[field] = maskSecret(value);
  }
  return { ...profile, fields: fields as ApiProfile<P>["fields"] };
}

/** `apiProfiles` with every profile's secrets masked. */
export function redactApiProfiles(settings: AgentSettings): AgentSettings["apiProfiles"] {
  if (!settings.apiProfiles) return undefined;
  const out: Record<string, unknown> = {};
  for (const [provider, profiles] of Object.entries(settings.apiProfiles)) {
    if (!isApiProfileProvider(provider) || !Array.isArray(profiles)) continue;
    out[provider] = profiles.map((p) => redactProfile(provider, p as ApiProfile));
  }
  return out as AgentSettings["apiProfiles"];
}

/**
 * Normalize a `fields` patch for one profile. Each key present is a change:
 * `""`/`null` clears it. Masks resolve against `stored` — the profile being
 * written, and nothing else.
 */
export function normalizeProfileFields(
  provider: ApiProfileProvider,
  raw: unknown,
  stored: Record<string, unknown> | undefined,
): { fields: Record<string, unknown> } | { error: string } {
  if (raw === undefined) return { fields: {} };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { error: "fields must be an object." };
  const allowed = new Set<string>(API_PROFILE_FIELDS[provider]);
  const secrets = new Set<string>(apiProfileSecretFields(provider));
  const fields: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(raw)) {
    if (!allowed.has(field)) return { error: `${field} is not a field of a ${provider} profile.` };
    if (value === null || value === "") {
      fields[field] = undefined;
      continue;
    }
    const kind = fieldKind(field);
    if (kind === "boolean") {
      if (typeof value !== "boolean") return { error: `${field} must be true or false.` };
      fields[field] = value;
    } else if (kind === "requestParams") {
      const { value: params, errors } = validateOpenRouterRequestParams(value);
      if (errors.length > 0) return { error: `${field}: ${errors.join(" ")}` };
      fields[field] = params;
    } else if (kind === "codexAuthMode") {
      if (value !== "subscription" && value !== "api-key") return { error: 'codexAuthMode must be "subscription" or "api-key".' };
      fields[field] = value;
    } else {
      if (typeof value !== "string") return { error: `${field} must be a string.` };
      const trimmed = value.trim();
      if (secrets.has(field)) {
        if (isMaskedSecret(trimmed)) {
          const current = stored?.[field];
          if (typeof current === "string" && current && trimmed === maskSecret(current)) continue; // unchanged: keep this profile's own value
          return {
            error: `${field} still contains the masked placeholder, or the saved value changed since this page loaded. Clear the field and paste the whole new value, or reload the page.`,
          };
        }
        // Keys travel in HTTP headers; a line break can only be a paste accident.
        if (/[\r\n]/.test(trimmed)) return { error: `${field} contains a line break. Paste the key again as a single line.` };
      }
      fields[field] = trimmed === "" ? undefined : trimmed;
    }
  }
  return { fields };
}

/**
 * The listing plus, per harness profile, which kind of model list its chats
 * need. A picker for a chat on any profile reads it from here; `/system-info`
 * only describes the active one. A named profile that is switched to OpenRouter
 * but has no key yet can't run, and still counts: OpenRouter models are what the
 * user is setting it up with.
 */
function listingWithRoutes(settings: AgentSettings): ApiProfilesListing {
  const listing = apiProfilesListing(settings);
  const annotate = (provider: HarnessApiProfileProvider, row: ApiProfileSummary): ApiProfileSummary => {
    const fields = findApiProfile(settings, provider, row.id)?.fields as Partial<AgentSettings> | undefined;
    const pi = (id: string | undefined) => ({
      ...row,
      usesOpenRouter: (id?.trim() || "openrouter") === "openrouter",
      piProviderId: id?.trim() || "openrouter",
    });
    if (fields && provider === "pi") return pi(fields.piProviderId);
    if (fields) return { ...row, usesOpenRouter: Boolean(provider === "codex" ? fields.codexUseOpenRouter : fields.claudeCodeUseOpenRouter) };
    try {
      // Default can also be routed by the daemon's environment: ask the predicates the session uses.
      const s = resolveEffectiveSettings({ kind: "new-chat", provider, profile: DEFAULT_API_PROFILE_ID }, settings);
      if (provider === "pi") return pi(s.piProviderId);
      return { ...row, usesOpenRouter: provider === "codex" ? isCodexRoutedThroughOpenRouter(s) : isClaudeCodeRoutedThroughOpenRouter(s) };
    } catch {
      return row; // unreadable settings: unknown
    }
  };
  const profiles = { ...listing.profiles };
  for (const provider of ["claude-code", "codex", "pi"] as const) profiles[provider] = profiles[provider].map((row) => annotate(provider, row));
  return { ...listing, profiles };
}

function providerParam(req: Request, res: Response): ApiProfileProvider | undefined {
  const provider = req.params.provider;
  if (isApiProfileProvider(provider)) return provider;
  res.status(400).json({ error: "Unknown provider. Use claude-code, codex, pi or openrouter." });
  return undefined;
}

function sendWriteError(res: Response, err: unknown, what: string): void {
  if (err instanceof ApiProfileWriteError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  log.error(`Failed to ${what}: ${(err as Error).message}`);
  res.status(500).json({ error: `Failed to ${what}` });
}

/**
 * Refresh what caches the active profile's view (SDK account and models, the
 * Codex catalog) when a write changed what background work runs with.
 */
function refreshAfter(provider: ApiProfileProvider, before: AgentSettings, after: AgentSettings): void {
  const view = (s: AgentSettings, p: ApiProfileProvider) => {
    const id = activeApiProfileId(s, p);
    return JSON.stringify([id, id === DEFAULT_API_PROFILE_ID ? null : findApiProfile(s, p, id)?.fields]);
  };
  if (view(before, provider) === view(after, provider)) return;
  if (provider === "claude-code" || provider === "openrouter") refreshSdkInfoCache().catch((err) => log.warn(`SDK info refresh failed: ${err.message}`));
  if (provider === "codex" || provider === "openrouter") refreshCodexModelsCache().catch((err) => log.warn(`Codex model refresh failed: ${err.message}`));
}

apiProfilesRouter.get("/", (_req: Request, res: Response): void => {
  // #swagger.tags = ['Agent Settings']
  // #swagger.summary = 'List API profiles'
  // #swagger.description = 'Every provider’s API profiles (Default first) and which one is active. Harness rows also say whether the profile runs on OpenRouter models (usesOpenRouter) and, for pi, its piProviderId. Names and ids only — never a credential.'
  try {
    res.json(listingWithRoutes(getAgentSettings()));
  } catch (err: any) {
    log.error(`Error listing API profiles: ${err.message}`);
    res.status(500).json({ error: "Failed to list API profiles" });
  }
});

apiProfilesRouter.post("/:provider", requireSessionAuth, (req: Request<{ provider: string }>, res: Response): void => {
  // #swagger.tags = ['Agent Settings']
  // #swagger.summary = 'Create an API profile'
  // #swagger.description = 'Body: { name, copyFrom? }. copyFrom ("default" or a profile id) copies that profile, credentials included, on the server. Credentials cannot be set here — save them with PUT afterwards.'
  const provider = providerParam(req, res);
  if (!provider) return;
  const body = req.body ?? {};
  if (body.fields !== undefined) {
    // Create takes no fields, so no mask can arrive with nothing to resolve it
    // against: a duplicate copies on the server, and keys are set by PUT.
    res.status(400).json({ error: "Create a profile with { name, copyFrom? }, then set its fields with PUT." });
    return;
  }
  try {
    const before = getAgentSettings();
    const profile = createApiProfile(provider, { name: body.name, copyFrom: body.copyFrom });
    refreshAfter(provider, before, getAgentSettings());
    res.status(201).json(redactProfile(provider, profile));
  } catch (err) {
    sendWriteError(res, err, "create the API profile");
  }
});

apiProfilesRouter.put("/:provider/active", requireSessionAuth, (req: Request<{ provider: string }>, res: Response): void => {
  // #swagger.tags = ['Agent Settings']
  // #swagger.summary = 'Make an API profile active'
  // #swagger.description = 'Body: { id } — a profile id or "default". The active profile is what chats naming no profile, and background work, run with.'
  const provider = providerParam(req, res);
  if (!provider) return;
  const id = req.body?.id;
  if (typeof id !== "string" || !id) {
    res.status(400).json({ error: 'id must be a profile id or "default".' });
    return;
  }
  try {
    const before = getAgentSettings();
    setActiveApiProfile(provider, id);
    const after = getAgentSettings();
    refreshAfter(provider, before, after);
    res.json(listingWithRoutes(after));
  } catch (err) {
    sendWriteError(res, err, "change the active API profile");
  }
});

apiProfilesRouter.put("/:provider/default-label", requireSessionAuth, (req: Request<{ provider: string }>, res: Response): void => {
  // #swagger.tags = ['Agent Settings']
  // #swagger.summary = 'Rename the Default API profile'
  // #swagger.description = 'Body: { label }. Blank restores "Default". The id stays "default".'
  const provider = providerParam(req, res);
  if (!provider) return;
  try {
    setDefaultApiProfileLabel(provider, req.body?.label);
    res.json(listingWithRoutes(getAgentSettings()));
  } catch (err) {
    sendWriteError(res, err, "rename the Default profile");
  }
});

apiProfilesRouter.put("/:provider/:id", requireSessionAuth, (req: Request<{ provider: string; id: string }>, res: Response): void => {
  // #swagger.tags = ['Agent Settings']
  // #swagger.summary = 'Edit an API profile'
  // #swagger.description = 'Body: { name?, fields?, openRouterProfileId?, contentPolicy?, allowedHandoffProfiles? }. contentPolicy ("contained" | "open", harness profiles only; new profiles are "contained") and allowedHandoffProfiles ([{ provider, id }], profiles a contained profile\'s agent may still hand content to) are not secret. Each key in fields replaces that field ("" or null clears it). A credential sent back as the exact mask GET returned for THIS profile keeps the stored value.'
  const provider = providerParam(req, res);
  if (!provider) return;
  const id = req.params.id;
  const stored = findApiProfile(getAgentSettings(), provider, id);
  if (!stored) {
    res.status(404).json({ error: "There is no profile with that id." });
    return;
  }
  const body = req.body ?? {};
  const normalized = normalizeProfileFields(provider, body.fields, stored.fields as Record<string, unknown>);
  if ("error" in normalized) {
    res.status(400).json({ error: normalized.error });
    return;
  }
  try {
    const before = getAgentSettings();
    const profile = updateApiProfile(provider, id, {
      ...(body.name !== undefined && { name: body.name }),
      fields: normalized.fields as ApiProfile["fields"],
      ...(body.openRouterProfileId !== undefined && { openRouterProfileId: body.openRouterProfileId }),
      ...(body.contentPolicy !== undefined && { contentPolicy: body.contentPolicy }),
      ...(body.allowedHandoffProfiles !== undefined && { allowedHandoffProfiles: body.allowedHandoffProfiles }),
    });
    const after = getAgentSettings();
    refreshAfter(provider, before, after);
    // An OpenRouter profile is also the subscription-routing credential of the harness profiles that link it.
    if (provider === "openrouter") {
      refreshAfter("claude-code", before, after);
    }
    res.json(redactProfile(provider, profile));
  } catch (err) {
    sendWriteError(res, err, "update the API profile");
  }
});

/** How many chat records run on profile `id` of `provider`. A scan of the cached record list (see chat-file-service). */
export function countChatsOnApiProfile(provider: ApiProfileProvider, id: string): number {
  if (provider === "openrouter") return 0;
  let count = 0;
  for (const chat of chatFileService.getAllChats()) {
    const meta = parseChatMetadata(chat.metadata);
    if (meta.apiProfileId === id && apiProfileProviderForHarness(typeof meta.provider === "string" ? meta.provider : undefined) === provider) count++;
  }
  return count;
}

apiProfilesRouter.get("/:provider/:id/usage", (req: Request<{ provider: string; id: string }>, res: Response): void => {
  // #swagger.tags = ['Agent Settings']
  // #swagger.summary = 'What uses an API profile'
  // #swagger.description = 'chats: chats that run on it (they refuse to run once it is deleted). linkedProfiles: harness profiles whose OpenRouter credential it is (OpenRouter profiles only).'
  const provider = providerParam(req, res);
  if (!provider) return;
  const settings = getAgentSettings();
  if (!findApiProfile(settings, provider, req.params.id)) {
    res.status(404).json({ error: "There is no profile with that id." });
    return;
  }
  const linkedProfiles =
    provider === "openrouter"
      ? (["claude-code", "codex", "pi"] as const).flatMap((p) =>
          listApiProfiles(settings, p).filter((profile) => profile.openRouterProfileId === req.params.id),
        ).length
      : 0;
  res.json({ chats: countChatsOnApiProfile(provider, req.params.id), linkedProfiles });
});

apiProfilesRouter.delete("/:provider/:id", requireSessionAuth, (req: Request<{ provider: string; id: string }>, res: Response): void => {
  // #swagger.tags = ['Agent Settings']
  // #swagger.summary = 'Delete an API profile'
  // #swagger.description = 'Chats on the profile are kept and refuse to run until switched to another profile. Deleting the active profile makes Default active.'
  const provider = providerParam(req, res);
  if (!provider) return;
  try {
    const before = getAgentSettings();
    const { wasActive } = deleteApiProfile(provider, req.params.id);
    const after = getAgentSettings();
    refreshAfter(provider, before, after);
    res.json({ status: "deleted", wasActive, ...listingWithRoutes(after) });
  } catch (err) {
    sendWriteError(res, err, "delete the API profile");
  }
});
