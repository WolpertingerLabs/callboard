/**
 * Agent settings service.
 *
 * Manages global agent configuration persisted to data/agent-settings.json.
 * Currently stores the MCP config directory path and provides key alias
 * discovery from the configured drawlatch directory.
 */
import {
  readFileSync,
  existsSync,
  readdirSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
  accessSync,
  realpathSync,
  lstatSync,
  constants as fsConstants,
  type Stats,
} from "fs";
import { join } from "path";
import { homedir } from "os";
import { fingerprint, deserializePublicKeys } from "@wolpertingerlabs/drawlatch/shared/crypto";
import { migrateKeyLayout } from "@wolpertingerlabs/drawlatch/shared/migrations";
import { DATA_DIR, ensureDataDir, DEFAULT_MCP_LOCAL_DIR, DEFAULT_MCP_REMOTE_DIR, LEGACY_MCP_LOCAL_DIR, LEGACY_MCP_REMOTE_DIR } from "../utils/paths.js";
import { BINARY_OVERRIDE_PHRASING, checkBinaryPath, type BinaryPathCheck } from "../utils/binary-path.js";
import { createLogger } from "../utils/logger.js";
import { createAgent, getAgent, listAgents, readLegacyBinding } from "./agent-file-service.js";
import { callerGrantStoreVerifies, getCallerGrant, initCallerGrants, pinCallerGrantKey, setCallerGrant, type CallerGrants } from "./caller-grants.js";
import { writeSecretFileInPlaceSync, writeSecretFileSync } from "../utils/secret-file.js";
import { callerKeysDir, InvalidCallerAliasError } from "./caller-paths.js";
import { latestAnthropicRoleModels } from "./anthropic-role-models.js";
import { describeSettingsReadError, markUnreadableSettings, SettingsUnreadableError } from "./settings-read-state.js";
export { SettingsUnreadableError };
import type { AgentConfig, AgentSettings, KeyAliasInfo, EnrolledCaller, ModelAlias, HarnessProvider } from "shared";
import type { EffectiveSettings } from "./effective-settings.js";
import { effectiveProvenance } from "./settings-provenance.js";
import { ApiProfileConfigError } from "./api-profile-errors.js";
import { DEFAULT_API_PROFILE_ID, resolveOpenRouterRequestParams, type HarnessApiProfileProvider } from "shared/types/index.js";

const log = createLogger("agent-settings");
const SETTINGS_FILE = join(DATA_DIR, "agent-settings.json");

/**
 * Hard-coded OpenRouter endpoints for the "route the native harness through
 * OpenRouter" feature. Claude Code talks to OpenRouter's Anthropic-compatible
 * gateway at `/api` (NO `/v1` suffix); Codex's custom config.toml model provider
 * uses the OpenAI-compatible `/api/v1` base.
 */
export const OPENROUTER_ANTHROPIC_BASE_URL = "https://openrouter.ai/api";
export const OPENROUTER_CODEX_BASE_URL = "https://openrouter.ai/api/v1";
/** Where Claude Code goes with no base URL. Set explicitly for named profiles, so an ambient ANTHROPIC_BASE_URL can't redirect them. */
export const ANTHROPIC_DEFAULT_BASE_URL = "https://api.anthropic.com";

/** Whether `url` is Anthropic's own API endpoint (the only host the claude.ai login is for). */
export function isOfficialAnthropicUrl(url: string): boolean {
  try {
    const u = new URL(url.trim());
    return u.protocol === "https:" && u.hostname === "api.anthropic.com" && (u.port === "" || u.port === "443") && (u.pathname === "/" || u.pathname === "");
  } catch {
    return false;
  }
}
/** Where Codex's api-key mode goes with no base URL. Set explicitly for named profiles, for the same reason. */
export const OPENAI_DEFAULT_BASE_URL = "https://api.openai.com/v1";
/** Where Codex sends a ChatGPT-login turn, and its account endpoints: pinned for named profiles so a global config.toml can't redirect the login. */
export const CHATGPT_CODEX_BASE_URL = "https://chatgpt.com/backend-api/codex";
export const CHATGPT_BASE_URL = "https://chatgpt.com/backend-api/";

// ── Load / Save ─────────────────────────────────────────────────────

/**
 * How a settings read went, for the callers that cannot treat the three
 * outcomes alike.
 *
 * - `absent` — no file yet. Every field is legitimately at its default.
 * - `ok` — the file was read and parsed.
 * - `unreadable` — the file **exists** and could not be read or parsed. The
 *   returned settings are the defaults, and they are a fabrication: whatever the
 *   operator actually configured is unknown.
 */
export type AgentSettingsLoadState = "absent" | "ok" | "unreadable";

export interface AgentSettingsRead {
  settings: AgentSettings;
  state: AgentSettingsLoadState;
  /** Why the read failed, when `state` is `unreadable`. */
  error?: string;
  /**
   * `unreadable` because the path is a symlink whose target does not exist.
   * Work refuses (the target may be a volume that is not mounted), but a save
   * may go through: nothing is stored yet, and the first save creates the
   * target (see {@link saveSettings}).
   */
  danglingLink?: boolean;
}

/**
 * Settings of removed features, stripped on read; see {@link readAgentSettings}.
 * The cloudflared remote-access tunnel, and the retired Cline and ACP harnesses
 * (whose `clineApiKey` and `acpOpenRouterApiKey` are stored secrets — dropping
 * them is the point, not a side effect).
 */
export const RETIRED_SETTING_KEYS = [
  "remoteAccessEnabled",
  "remoteAccessMode",
  "cloudflaredToken",
  "remoteAccessHostname",
  "clineProviderId",
  "clineModel",
  "clineApiKey",
  "clineBaseUrl",
  "clineMaxIterations",
  "acpUseOpenRouter",
  "acpOpenRouterApiKey",
  "acpProviderModels",
] as const;

/**
 * Read the settings file, and say how that went.
 *
 * `loadSettings` has always folded `absent` and `unreadable` into the same
 * `{ proxyMode: "local" }`, and for almost every caller that is right: a corrupt
 * settings file should not stop the daemon from booting, and a missing model
 * override should fall back to the default.
 *
 * It is **wrong for anything that reads a setting as a restriction**, because
 * defaults are permissive by design. A field whose absence means "allowed"
 * silently returns to its permissive value the moment the file stops parsing,
 * so a `chmod 000` or a truncated write reads as the operator having turned the
 * restriction *off*.
 *
 * Three callers read a setting that way, and they are not all the same shape —
 * which is the thing to check before assuming a pattern:
 *
 * - `getInstallCapability` (`allowEngineInstalls`, absent ⇒ installs allowed).
 *   The first caller in this tree to lean on a setting as a security control,
 *   and the reason this channel exists. Refuses on `unreadable`.
 * - `requireAuth` (`remoteAccessIpAllowlist`, absent ⇒ **no restriction**).
 *   The same failure, and the more serious one: an unreadable file removed an
 *   operator's IP allowlist and let every public address reach the login
 *   endpoint. Refuses remote clients on `unreadable`; loopback and LAN are
 *   never gated at all, so the repair is always reachable.
 * - `startLocalDaemon` (`tunnelEnabled`, absent ⇒ **tunnel off**). This one
 *   fails the *other* way — absence is the safe side, because the flag is what
 *   exposes the drawlatch daemon to the internet. Nothing to close; what it
 *   does instead is log the divergence, because an operator whose tunnel
 *   silently did not start has no other way to find out.
 */
export function readAgentSettings(): AgentSettingsRead {
  ensureDataDir();
  const unreadable = (error: string, danglingLink?: boolean): AgentSettingsRead => {
    log.warn(`Failed to load agent settings: ${error}`);
    // Marked, so resolveEffectiveSettings refuses it instead of running a
    // chat's work on the ambient credentials (settings-read-state.ts).
    return { settings: markUnreadableSettings({ proxyMode: "local" }, error), state: "unreadable", error, ...(danglingLink && { danglingLink }) };
  };
  // Only "no such path" is absent. `existsSync` would also say false for a
  // dangling symlink (a synced volume that is not mounted) or EACCES on the
  // data dir: "cannot tell" read as "fresh install", which fails open.
  try {
    if (lstatSync(SETTINGS_FILE).isSymbolicLink()) {
      try {
        statSync(SETTINGS_FILE);
      } catch (err: any) {
        if (err?.code === "ENOENT") return unreadable(`${SETTINGS_FILE} is a symlink whose target does not exist`, true);
        return unreadable(describeSettingsReadError(err));
      }
    }
  } catch (err: any) {
    if (err?.code === "ENOENT") return { settings: { proxyMode: "local" }, state: "absent" };
    return unreadable(describeSettingsReadError(err));
  }
  try {
    const raw = JSON.parse(readFileSync(SETTINGS_FILE, "utf-8"));
    // Fields of removed features (see RETIRED_SETTING_KEYS). Dropped on read so
    // GET never echoes them (`cloudflaredToken`, `clineApiKey` and
    // `acpOpenRouterApiKey` are no longer
    // masked secret fields) and the next save, which writes the read-back
    // object, purges them.
    for (const key of RETIRED_SETTING_KEYS) delete raw[key];
    if (!raw.proxyMode) {
      raw.proxyMode = "local";
    }
    const migrated = migrateOpenRouterUtilityCompletions(migrateOpenRouterRoutingModels(migrateModelAliases(raw)));
    const repaired = repairAliasNamesInOpenRouterModelFields(migrated);
    // Unlike the transforms above, this one is written back as soon as it fires:
    // it corrects a value that is broken today, and once written the pass is a
    // no-op on every later read.
    if (repaired !== migrated) persistRepairedSettings(repaired);
    return { settings: repaired, state: "ok" };
  } catch (err: any) {
    return unreadable(describeSettingsReadError(err));
  }
}

function loadSettings(): AgentSettings {
  return readAgentSettings().settings;
}

/** Options for a settings write. */
export interface SettingsWriteOptions {
  /**
   * Let this write go through a settings path that is a symlink whose target
   * does not exist, creating the target. Nothing is stored there to overwrite,
   * but the write flips the file from unreadable to readable, so chats stop
   * refusing and run on whatever this write contains. If the link points into
   * a volume that is not mounted, that is the ambient credentials until it is
   * back. So only a deliberate settings save opts in (`PUT /api/agent-settings`),
   * never an incidental one (a favorite star, the default caller, an agent's
   * model-alias tool).
   */
  createThroughDanglingLink?: boolean;
}

/**
 * The stored settings, for a read-modify-write. Throws
 * {@link SettingsUnreadableError} when the file exists but cannot be read:
 * merging into the fallback and saving would replace every stored key, alias
 * and routing setting with defaults. A dangling symlink is let through only
 * with `createThroughDanglingLink` (see {@link SettingsWriteOptions}).
 */
function loadSettingsForWrite(opts: SettingsWriteOptions = {}): AgentSettings {
  const read = readAgentSettings();
  if (read.state === "unreadable" && !(read.danglingLink && opts.createThroughDanglingLink)) {
    throw new SettingsUnreadableError(read.error ?? "unknown error", "save");
  }
  return read.settings;
}

/**
 * Fold the deprecated OpenRouter-only `openRouterModelAliases` map into the
 * cross-harness `modelAliases` registry as each alias's `openrouter` target.
 * Pure and idempotent — safe to run on every load and on already-migrated
 * settings. Never overwrites an explicit `openrouter` target already present in
 * `modelAliases`; the legacy field is left in place as a rollback fallback.
 */
function migrateModelAliases(settings: AgentSettings): AgentSettings {
  const legacy = settings.openRouterModelAliases;
  if (!legacy || Object.keys(legacy).length === 0) return settings;
  const aliases: ModelAlias[] = (settings.modelAliases ?? []).map((a) => ({ ...a, targets: { ...a.targets } }));
  const byName = new Map(aliases.map((a) => [a.name.trim().toLowerCase(), a]));
  for (const [name, slug] of Object.entries(legacy)) {
    if (!slug) continue;
    const key = name.trim().toLowerCase();
    const existing = byName.get(key);
    if (existing) {
      if (existing.targets.openrouter === undefined) existing.targets.openrouter = slug;
    } else {
      const created: ModelAlias = { name, targets: { openrouter: slug } };
      aliases.push(created);
      byName.set(key, created);
    }
  }
  return { ...settings, modelAliases: aliases };
}

/**
 * Move model values that were configured for an OpenRouter-routed harness out of
 * the shared model fields and into the dedicated `*OpenRouter*Model` ones.
 *
 * Before those dedicated fields existed, both modes shared `model` /
 * `default{Opus,Sonnet,Haiku}Model` / `subagentModel` (and `codexModel`), so a
 * user who configured OpenRouter slugs while routed had them injected verbatim
 * after toggling back to the native endpoint — where an `anthropic/*` slug does
 * not resolve. On first load after the upgrade we relocate those values, which
 * both preserves the routed setup and leaves the native fields clean.
 *
 * Only runs when the harness's routing toggle is ON (the sole case in which the
 * shared values are known to be OpenRouter slugs) and none of its dedicated
 * fields are set yet. Pure and idempotent — after the move the guard is false,
 * so re-running is a no-op. The relocation is persisted by the next
 * saveSettings; until then every read applies this transform, so behavior is
 * consistent either way.
 */
export function migrateOpenRouterRoutingModels(settings: AgentSettings): AgentSettings {
  let next = settings;

  const ccRouted = Boolean(settings.claudeCodeUseOpenRouter);
  const ccClaimed =
    settings.claudeCodeOpenRouterModel !== undefined ||
    settings.claudeCodeOpenRouterOpusModel !== undefined ||
    settings.claudeCodeOpenRouterSonnetModel !== undefined ||
    settings.claudeCodeOpenRouterHaikuModel !== undefined ||
    settings.claudeCodeOpenRouterSubagentModel !== undefined;
  const ccHasLegacy = Boolean(
    settings.model || settings.defaultOpusModel || settings.defaultSonnetModel || settings.defaultHaikuModel || settings.subagentModel,
  );
  if (ccRouted && !ccClaimed && ccHasLegacy) {
    next = {
      ...next,
      claudeCodeOpenRouterModel: settings.model,
      claudeCodeOpenRouterOpusModel: settings.defaultOpusModel,
      claudeCodeOpenRouterSonnetModel: settings.defaultSonnetModel,
      claudeCodeOpenRouterHaikuModel: settings.defaultHaikuModel,
      claudeCodeOpenRouterSubagentModel: settings.subagentModel,
      model: undefined,
      defaultOpusModel: undefined,
      defaultSonnetModel: undefined,
      defaultHaikuModel: undefined,
      subagentModel: undefined,
    };
    log.info("Migrated Claude-Code-via-OpenRouter model overrides into their dedicated settings fields");
  }

  if (settings.codexUseOpenRouter && settings.codexOpenRouterModel === undefined && settings.codexModel) {
    next = { ...next, codexOpenRouterModel: settings.codexModel, codexModel: undefined };
    log.info("Migrated Codex-via-OpenRouter model override into its dedicated settings field");
  }

  return next;
}

/**
 * Turn on {@link AgentSettings.openRouterUtilityCompletions} for users who
 * already had an OpenRouter key when the flag was introduced.
 *
 * Utility completions (chat titles, branch names, themes) used to pick their
 * backend implicitly: an OpenRouter key existed, so OpenRouter ran them. The
 * replacement is an explicit opt-in, which is the right default for a metered
 * credential — but applied bare it would silently STOP generating titles for
 * everyone relying on the old implicit behavior, with no error and no setting
 * visibly changed. So existing key-holders are opted in once, on load.
 *
 * The guard is the flag's ABSENCE, not its falsity: a user who later unticks the
 * toggle stores `false`, and that is a decision, not a missing value. Pure and
 * idempotent — after the first save the flag is present either way.
 */
export function migrateOpenRouterUtilityCompletions(settings: AgentSettings): AgentSettings {
  if (settings.openRouterUtilityCompletions !== undefined) return settings;
  if (!settings.openRouterApiKey?.trim()) return settings;
  // debug, not info: settings are re-read constantly and this transform applies
  // on every read until the next save persists the flag.
  log.debug("Enabling OpenRouter utility completions for an existing OpenRouter key (preserving pre-upgrade behavior)");
  return { ...settings, openRouterUtilityCompletions: true };
}

/** The base model names the Claude Code CLI resolves itself. */
const CLAUDE_CODE_BASE_MODEL_NAMES = new Set(["sonnet", "opus", "haiku", "fable", "best", "opusplan"]);

/**
 * Whether the Claude Code CLI resolves `value` itself in `ANTHROPIC_MODEL` or
 * `CLAUDE_CODE_SUBAGENT_MODEL`. This mirrors the CLI's rule rather than its list:
 * it trims and lowercases, strips a trailing `[1m]`, then checks the base name,
 * so `haiku[1m]` and `opusplan[1m]` resolve although its list does not name
 * them. `inherit` is honoured for the subagent model only. Through OpenRouter
 * these still work: the CLI maps `opus` to `ANTHROPIC_DEFAULT_OPUS_MODEL`, and
 * so on. The rule is copied, not the list, because callboard runs the user's own
 * `claude` ahead of the bundled one, so the two drift apart.
 */
function isClaudeCodeModelName(value: string, { allowInherit }: { allowInherit: boolean }): boolean {
  const name = value.trim().toLowerCase();
  if (allowInherit && name === "inherit") return true;
  return CLAUDE_CODE_BASE_MODEL_NAMES.has(name.replace(/\[1m\]$/, "").trim());
}

/**
 * The model fields an OpenRouter-only alias name can be stuck in, each with the
 * test for "this value already works today, leave it alone". Traced per field:
 *
 * - `claudeCodeOpenRouterModel` / `…SubagentModel` → `ANTHROPIC_MODEL` /
 *   `CLAUDE_CODE_SUBAGENT_MODEL` in {@link getApiEnvOverrides}, verbatim. Callboard
 *   resolves nothing there; the CLI resolves its own model names.
 * - `claudeCodeOpenRouter{Opus,Sonnet,Haiku}Model` → `ANTHROPIC_DEFAULT_*_MODEL`,
 *   verbatim, which the CLI reads as a concrete id. Nothing resolves.
 * - `codexOpenRouterModel` → `resolveReasoningTarget` →
 *   `resolveSessionModel(…, "codex")`: an alias with a **codex** target already
 *   resolves, and is a supported setup.
 * - `openRouterUtility*Model` → `resolveUtilityModel` → the OpenRouter request,
 *   verbatim. Nothing resolves.
 * - `openRouterVoiceModel` → `resolveVoiceModel` → the transcription request,
 *   verbatim. Nothing resolves.
 * - `openRouterTtsModel` → `resolveReadAloudModel` → the speech request,
 *   verbatim. Nothing resolves. (`openRouterTtsVoice` is a voice id, not a
 *   model, so it is never repaired.)
 */
const OPENROUTER_MODEL_FIELDS: readonly { field: keyof AgentSettings; resolvesToday: (value: string, alias: ModelAlias) => boolean }[] = [
  { field: "claudeCodeOpenRouterModel", resolvesToday: (value) => isClaudeCodeModelName(value, { allowInherit: false }) },
  { field: "claudeCodeOpenRouterOpusModel", resolvesToday: () => false },
  { field: "claudeCodeOpenRouterSonnetModel", resolvesToday: () => false },
  { field: "claudeCodeOpenRouterHaikuModel", resolvesToday: () => false },
  { field: "claudeCodeOpenRouterSubagentModel", resolvesToday: (value) => isClaudeCodeModelName(value, { allowInherit: true }) },
  { field: "codexOpenRouterModel", resolvesToday: (_value, alias) => Boolean(alias.targets.codex?.trim()) },
  { field: "openRouterUtilityHaikuModel", resolvesToday: () => false },
  { field: "openRouterUtilitySonnetModel", resolvesToday: () => false },
  { field: "openRouterUtilityOpusModel", resolvesToday: () => false },
  { field: "openRouterVoiceModel", resolvesToday: () => false },
  { field: "openRouterTtsModel", resolvesToday: () => false },
];

/**
 * `field=value` pairs already logged about, so the constant re-reads of a
 * settings file that cannot be written log once per process, not per read.
 */
const loggedAliasRepairs = new Set<string>();

function logOnce(key: string, write: () => void): void {
  if (loggedAliasRepairs.has(key)) return;
  loggedAliasRepairs.add(key);
  write();
}

/**
 * Replace an alias *name* saved in an OpenRouter model field with that alias's
 * `openrouter` target, where the name cannot resolve today.
 *
 * The OpenRouter model picker used to pin the deprecated OpenRouter-only aliases
 * at the top of its list, so these fields could hold `planner`, which then went
 * to OpenRouter as `ANTHROPIC_MODEL="planner"`. Each of these fields means "the
 * model OpenRouter runs", so the alias's OpenRouter slug is the replacement. A
 * value that already resolves (see {@link OPENROUTER_MODEL_FIELDS}) is left
 * alone and is not warned about.
 *
 * Which names are candidates depends on whether the legacy map still exists:
 *
 * - **It does.** The picker served that map and nothing else, so only its names
 *   are candidates, and its slug (the one the picker showed) is the
 *   replacement, even where the registry later gained a different `openrouter`
 *   target.
 * - **It was retired** (any registry save clears it). Its entries then survive
 *   only as registry `openrouter` targets, with no record of where each came
 *   from: between #269 and #336 the registry editor could set that target
 *   directly. So every registry alias with an `openrouter` target is a
 *   candidate. That stays safe because the per-field "resolves today" test, not
 *   the alias's origin, is what keeps a working value from being rewritten.
 *
 * Real model ids match no alias and are left alone. A broken name whose alias
 * has no `openrouter` target is left as-is, with a warning, rather than guessed
 * at. Pure and idempotent; returns `settings` itself when nothing changed.
 */
function repairAliasNamesInOpenRouterModelFields(settings: AgentSettings): AgentSettings {
  const legacyEntries = Object.entries(settings.openRouterModelAliases ?? {});
  const legacySlugs = legacyEntries.length > 0 ? new Map(legacyEntries.map(([name, slug]) => [name.trim().toLowerCase(), slug?.trim() ?? ""])) : null;
  let next = settings;
  for (const { field, resolvesToday } of OPENROUTER_MODEL_FIELDS) {
    const value = settings[field];
    if (typeof value !== "string" || !value.trim()) continue;
    const legacySlug = legacySlugs?.get(value.trim().toLowerCase());
    if (legacySlugs && legacySlug === undefined) continue;
    const alias = findModelAlias(value, settings);
    if (!alias || resolvesToday(value, alias)) continue;
    const slug = legacySlugs ? legacySlug : alias.targets.openrouter?.trim();
    const key = `${field}=${value}`;
    if (!slug) {
      logOnce(key, () =>
        log.warn(`${field} holds model alias "${value}", which has no openrouter target; leaving it as-is. Set an OpenRouter slug in Settings → API.`),
      );
      continue;
    }
    if (slug === value) continue;
    next = { ...next, [field]: slug };
    logOnce(key, () => log.info(`Replaced model alias "${value}" in ${field} with its OpenRouter target "${slug}"`));
  }
  return next;
}

/** Write a load-time repair back. A failed write must not turn a good read into an unreadable one. */
function persistRepairedSettings(settings: AgentSettings): void {
  try {
    saveSettings(settings);
  } catch (err: any) {
    const message = err?.message ?? String(err);
    logOnce(`persist:${message}`, () => log.warn(`Could not persist repaired agent settings (they still apply in memory): ${message}`));
  }
}

/**
 * The real file a save should replace, so that a settings path kept as a symlink
 * (dotfiles, a synced folder) survives the save. A missing path with no link is
 * returned as is, for the first save to create.
 *
 * `null` means the path is a symlink whose target does not exist yet. Callboard
 * does not work out where that is: the kernel resolves each relative hop from
 * the link's *real* directory, so resolving it as text goes wrong under a
 * symlinked data dir, and a chain has more than one hop. {@link saveSettings}
 * writes through the link instead.
 */
function resolveSettingsWriteTarget(): string | null {
  try {
    return realpathSync(SETTINGS_FILE);
  } catch (err: any) {
    if (err?.code !== "ENOENT") throw err;
  }
  try {
    if (lstatSync(SETTINGS_FILE).isSymbolicLink()) return null;
  } catch (err: any) {
    if (err?.code !== "ENOENT") throw err;
  }
  return SETTINGS_FILE;
}

/**
 * Replace the settings file atomically: write a uniquely named temp file (pid +
 * random) next to the real target, fsync it, and rename it over the target, so a
 * failed or interrupted write leaves the previous file whole rather than
 * truncated. The temp file is removed on failure.
 *
 * - **Links:** the target is resolved through symlinks first. A symlink whose
 *   target does not exist yet is written *through* with a plain write, which
 *   lets the kernel follow the whole chain and create the final file. That is
 *   only ever a first save, with no previous content to protect. A
 *   file with more than one hard link is written in place, since a rename would
 *   split it from its other names. That gives up atomicity, which the old
 *   writer never had either.
 * - **Mode and owner:** the file holds API keys, so it is always written 0600
 *   (`utils/secret-file.ts`: fchmod'ed, whatever the umask or the old file's
 *   mode) and, best effort, keeps the existing file's owner and group. A
 *   non-root process may not chown; EPERM is ignored.
 * - **Read-only file:** a rename would replace a read-only file that a
 *   truncating write could not, so write access is checked first. A read-only
 *   settings file still refuses the save with EACCES, as before.
 * - **The directory must be writable**, since the temp file is created there.
 *   The old truncating write needed only the file to be writable.
 */
function saveSettings(settings: AgentSettings): void {
  ensureDataDir();
  const data = JSON.stringify(settings, null, 2);
  const target = resolveSettingsWriteTarget();
  if (target === null) {
    writeSecretFileInPlaceSync(SETTINGS_FILE, data);
    return;
  }
  let existing: Stats | undefined;
  if (existsSync(target)) {
    accessSync(target, fsConstants.W_OK);
    existing = statSync(target);
  }
  if (existing && existing.nlink > 1) {
    writeSecretFileInPlaceSync(target, data);
    return;
  }
  writeSecretFileSync(target, data, existing ? { owner: { uid: existing.uid, gid: existing.gid } } : {});
}

// ── Public API ──────────────────────────────────────────────────────

/** Get current agent settings. */
export function getAgentSettings(): AgentSettings {
  return loadSettings();
}

/** True when a URL string points at OpenRouter's host. */
function isOpenRouterUrl(url: string | undefined): boolean {
  return typeof url === "string" && /(^|\/\/|\.)openrouter\.ai(\/|$|:)/i.test(url);
}

/**
 * Detect whether the ambient process environment already routes the native
 * Claude Code harness through OpenRouter — i.e. ANTHROPIC_BASE_URL points at
 * openrouter.ai (the docs' BYO-gateway setup). Surfaced via /api/system-info so
 * Settings → API can *mention* that environment beside the OpenRouter key
 * fields. It does not seed the Credentials control: this predicate's callers all
 * open with `if (!flag) return false`, so an unsaved flag routes nothing, and a
 * control defaulted on from a detected env claimed a routing that was not
 * happening.
 */
export function detectClaudeCodeOpenRouterEnv(): boolean {
  return isOpenRouterUrl(process.env.ANTHROPIC_BASE_URL);
}

/**
 * Whether the native Claude Code harness is effectively routed through
 * OpenRouter: the toggle is on AND the credentials exist somewhere — either
 * saved in callboard, or already in the ambient environment (the BYO-gateway
 * setup {@link detectClaudeCodeOpenRouterEnv} finds, which is what defaults the
 * toggle on in the first place).
 *
 * The env half is why this isn't just "toggle && key". Someone whose shell
 * already exports ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN for OpenRouter has
 * no reason to re-type the key into Settings, and gating the whole routed branch
 * on a *stored* key left their endpoint override dead: process.env stayed
 * authoritative over the one setting that exists to override it.
 */
export function isClaudeCodeRoutedThroughOpenRouter(s: EffectiveSettings): boolean {
  if (!s.claudeCodeUseOpenRouter) return false;
  if (s.claudeCodeOpenRouterApiKey?.trim()) return true;
  // A named profile never borrows the daemon's environment: blank is blank.
  return !fieldsFromNamedProfile(s, "claude-code") && detectClaudeCodeOpenRouterEnv();
}

/**
 * Whether `harness`'s fields in `s` came from a named API profile rather than
 * the top-level (Default) settings. Such fields never take a credential or an
 * endpoint from the daemon's environment.
 */
export function fieldsFromNamedProfile(s: EffectiveSettings, harness: HarnessApiProfileProvider): boolean {
  return effectiveProvenance(s)?.namedProviders.includes(harness) ?? false;
}

/**
 * The harness whose own profile `s` was resolved for, when that profile is a
 * named one: a chat (or new chat) on a named profile. Its session env carries
 * that harness's credentials only, all set explicitly (see getApiEnvOverrides).
 */
function isolatedHarness(s: EffectiveSettings): HarnessApiProfileProvider | undefined {
  const prov = effectiveProvenance(s);
  return prov?.harness && prov.profileId !== DEFAULT_API_PROFILE_ID ? prov.harness : undefined;
}

/**
 * What stops a chat on a named `harness` profile from running, or `undefined`.
 * Each case is one where the old code would have filled the gap from the
 * daemon's environment, the Default profile, or a different route:
 * - a mode that needs a key (OpenRouter routing, Codex api-key, pi) has none;
 * - subscription via OpenRouter has no linked OpenRouter credential, so the
 *   login would go straight to Anthropic / OpenAI instead.
 * A key or token with no base URL is not refused: there is a sane default (the
 * vendor's own endpoint), which the env names outright (see isolatedProfileEnv),
 * so it is still never taken from the daemon's environment. Refused only where
 * no such default exists.
 */
export function namedHarnessProfileProblem(s: EffectiveSettings, harness: HarnessApiProfileProvider): string | undefined {
  if (harness === "claude-code") {
    if (s.claudeCodeUseOpenRouter)
      return s.claudeCodeOpenRouterApiKey?.trim() ? undefined : "routes Claude Code through OpenRouter but has no OpenRouter API key";
    const manual = Boolean(s.apiKey?.trim() || s.authToken?.trim());
    if (s.claudeCodeSubscriptionViaOpenRouter && !manual && subscriptionRoutingKey(s) === undefined) {
      return "sends the Claude subscription via OpenRouter but has no OpenRouter credential linked (its OpenRouter credential is None, or the linked one has no key)";
    }
    // No key, no token and no routing: the claude.ai login authenticates, and
    // that login is only for Anthropic. Sent to any other base URL it would
    // hand the subscription's credential to that host.
    if (!manual && !s.claudeCodeSubscriptionViaOpenRouter && s.apiBaseUrl?.trim() && !isOfficialAnthropicUrl(s.apiBaseUrl)) {
      return "has a custom API base URL but no API key or auth token, so it would send the Claude subscription login to that host (add the endpoint's key or token, or clear the base URL)";
    }
    return undefined;
  }
  if (harness === "codex") {
    if (s.codexUseOpenRouter) return s.codexOpenRouterApiKey?.trim() ? undefined : "routes Codex through OpenRouter but has no OpenRouter API key";
    const mode = s.codexAuthMode ?? "subscription";
    if (mode === "subscription" && s.codexSubscriptionViaOpenRouter && subscriptionRoutingKey(s) === undefined) {
      return "sends the ChatGPT subscription via OpenRouter but has no OpenRouter credential linked (its OpenRouter credential is None, or the linked one has no key)";
    }
    if (mode === "api-key" && !s.codexApiKey?.trim()) return "is in API-key mode but has no OpenAI API key";
    return undefined;
  }
  if (PI_AMBIENT_PROVIDERS.has((s.piProviderId ?? "").trim())) {
    return `uses the pi provider "${s.piProviderId}", which takes its credentials or endpoint from the environment (AWS, Google Cloud or Azure settings), so a named profile can't keep it on its own`;
  }
  return s.piApiKey?.trim() ? undefined : "has no API key (a named pi profile never uses a key from the environment)";
}

/** pi providers that read credentials or endpoints from the process environment whatever key is set. */
const PI_AMBIENT_PROVIDERS = new Set(["amazon-bedrock", "google-vertex", "azure", "azure-openai-responses"]);

/** Throw {@link ApiProfileConfigError} when {@link namedHarnessProfileProblem} finds one. */
export function assertNamedHarnessProfileUsable(s: EffectiveSettings, harness: HarnessApiProfileProvider, profileName: string): void {
  const problem = namedHarnessProfileProblem(s, harness);
  if (problem) throw new ApiProfileConfigError(harness, profileName, problem);
}

/**
 * The account-wide OpenRouter key as the "route subscription through
 * OpenRouter" modes send it, or `undefined` when it cannot be sent.
 *
 * It rides in an HTTP header (ANTHROPIC_CUSTOM_HEADERS for Claude Code,
 * `env_http_headers` for Codex), so a key containing CR or LF is refused rather
 * than trusted: a pasted newline would inject a header line of its own.
 */
export function subscriptionRoutingKey(s: EffectiveSettings): string | undefined {
  const key = s.openRouterApiKey?.trim();
  if (!key || /[\r\n]/.test(key)) return undefined;
  return key;
}

/**
 * Whether Claude Code keeps its claude.ai login but sends requests via
 * OpenRouter ({@link AgentSettings.claudeCodeSubscriptionViaOpenRouter}).
 *
 * Precedence, in order: the full OpenRouter credential mode
 * ({@link isClaudeCodeRoutedThroughOpenRouter}'s flag) wins; a manual
 * `apiKey` or `authToken` makes this inert, because then the login is not what
 * authenticates; and it needs the account-wide `openRouterApiKey`. There is no
 * environment door: OpenRouter needs our key in a header, and only a stored key
 * can be put there.
 *
 * The flag is checked rather than {@link isClaudeCodeRoutedThroughOpenRouter}:
 * a stored `claudeCodeUseOpenRouter` whose key was later removed routes
 * nothing, but it is still the user's choice of credential, and quietly falling
 * through to a different OpenRouter mode would be a third behaviour the page
 * never offered.
 */
export function isClaudeCodeSubscriptionRoutedThroughOpenRouter(s: EffectiveSettings): boolean {
  if (!s.claudeCodeSubscriptionViaOpenRouter || s.claudeCodeUseOpenRouter) return false;
  if (s.apiKey?.trim() || s.authToken?.trim()) return false;
  return subscriptionRoutingKey(s) !== undefined;
}

/**
 * Codex twin of {@link isClaudeCodeSubscriptionRoutedThroughOpenRouter}: keep
 * the ChatGPT login and send it via OpenRouter. Only in subscription auth mode,
 * never while {@link AgentSettings.codexUseOpenRouter} is set, and only with
 * the account-wide key.
 *
 * Lives here rather than beside its sibling in `codexAuth.ts` (which re-exports
 * it) because {@link getApiEnvOverrides} needs it, and `codexAuth.ts` already
 * imports this module.
 */
export function isCodexSubscriptionRoutedThroughOpenRouter(s: EffectiveSettings): boolean {
  if (!s.codexSubscriptionViaOpenRouter || s.codexUseOpenRouter) return false;
  if ((s.codexAuthMode ?? "subscription") !== "subscription") return false;
  return subscriptionRoutingKey(s) !== undefined;
}

/**
 * Set `name: value` in an ANTHROPIC_CUSTOM_HEADERS string (newline-separated
 * `Name: value` lines), keeping every other line the environment already had
 * and replacing any existing line for the same header (case-insensitively).
 */
export function mergeCustomHeader(existing: string | undefined, name: string, value: string): string {
  const lower = name.toLowerCase();
  const kept = (existing ?? "").split(/\r?\n/).filter((line) => line.trim() && line.split(":")[0].trim().toLowerCase() !== lower);
  return [...kept, `${name}: ${value}`].join("\n");
}

/**
 * Find the cross-harness model alias registered under `value`, if there is
 * one. Lookup is case-insensitive; an alias shadows a real model id of the
 * same name (custom overrides the provider namespace).
 *
 * This is the lookup `resolveModelAlias` is built on, extracted so callers
 * can distinguish "value IS an alias" (returns the alias) from "value is a
 * raw model id" (returns `undefined`) — `resolveModelAlias` cannot express
 * that distinction, because a raw id passes through it unchanged.
 *
 * The given `settings` is migrated defensively so callers holding a
 * legacy-shaped object (only `openRouterModelAliases`) still resolve correctly.
 */
export function findModelAlias(value: string, settings?: AgentSettings): ModelAlias | undefined {
  const aliases = migrateModelAliases(settings ?? loadSettings()).modelAliases;
  if (!aliases || aliases.length === 0) return undefined;
  const needle = value.trim().toLowerCase();
  return aliases.find((a) => a.name.trim().toLowerCase() === needle);
}

/**
 * Resolve a cross-harness model alias to the concrete model for `provider`.
 *
 * Lookup is case-insensitive on the alias name. An alias shadows a real model
 * id of the same name (custom overrides the provider namespace); anything that
 * doesn't match an alias passes through unchanged, so raw slugs/ids keep working
 * everywhere aliases are accepted. Resolution is one hop by construction — the
 * settings route rejects targets that are themselves aliases.
 *
 * Fallback semantics:
 *   - no alias match            → return `value` unchanged (real model id).
 *   - alias match, has target   → return the per-provider target.
 *   - alias match, no target    → return `undefined` (caller falls back to the
 *     provider's configured default) + warn — never send the bare alias name as
 *     a model id.
 *
 * The given `settings` is migrated defensively so callers holding a
 * legacy-shaped object (only `openRouterModelAliases`) still resolve correctly.
 */
export function resolveModelAlias(value: string | undefined, provider: HarnessProvider, settings?: AgentSettings): string | undefined {
  if (!value) return value;
  const alias = findModelAlias(value, settings);
  if (!alias) return value;
  const target = alias.targets[provider];
  if (target) return target;
  log.warn(`Model alias "${value}" has no ${provider} target; falling back to provider default`);
  return undefined;
}

/**
 * Resolve the model for a session on `provider`: the per-chat override if it
 * yields a target, otherwise the provider's configured default (both are
 * alias-aware). Blank inputs are treated as absent. Returns `undefined` when
 * neither resolves — the caller then omits the model so the harness uses its own
 * default. This is what makes a per-chat alias with no target for the active
 * provider fall back to the configured default rather than silently dropping to
 * the library/built-in default.
 */
export function resolveSessionModel(
  perChat: string | undefined,
  providerDefault: string | undefined,
  provider: HarnessProvider,
  settings?: AgentSettings,
): string | undefined {
  const pc = perChat?.trim() ? perChat.trim() : undefined;
  const def = providerDefault?.trim() ? providerDefault.trim() : undefined;
  return resolveModelAlias(pc, provider, settings) ?? resolveModelAlias(def, provider, settings);
}

/** What a {@link getApiEnvOverrides} caller is about to do. */
export interface ApiEnvOptions {
  /** The Claude Code chat's main model, which picks its request parameters' entry. */
  claudeModel?: string;
  /**
   * The caller sends no content to a provider (a status card, a model listing,
   * a route probe): no `CLAUDE_CODE_EXTRA_BODY` is built, so invalid request
   * parameters can't break it. Never for anything that sends a prompt.
   */
  sendsNoContent?: boolean;
  /**
   * Which harness the env is for. `CLAUDE_CODE_EXTRA_BODY` (and with it the
   * validation of `claudeCodeOpenRouterRequestParams`) is built only for a
   * Claude Code process: absent means Claude Code, so a caller that forgets
   * still fails closed. A Codex or pi process never sends that variable, so an
   * invalid Claude value must not refuse its work.
   */
  harness?: string;
}

/** Whether this env build is for a Claude Code process that sends content. */
function buildsClaudeExtraBody(opts: ApiEnvOptions): boolean {
  return !opts.sendsNoContent && (opts.harness ?? "claude-code") === "claude-code";
}

/** Claude Code's role aliases, and the routed env variable each resolves through. */
const CLAUDE_ROLE_MODEL_VARS: Record<string, string> = {
  opus: "ANTHROPIC_DEFAULT_OPUS_MODEL",
  opusplan: "ANTHROPIC_DEFAULT_OPUS_MODEL",
  sonnet: "ANTHROPIC_DEFAULT_SONNET_MODEL",
  haiku: "ANTHROPIC_DEFAULT_HAIKU_MODEL",
};

/**
 * The OpenRouter slug a routed Claude Code process's main loop runs on: the
 * chat's own model (a role alias such as `sonnet` resolved through its routed
 * `ANTHROPIC_DEFAULT_*_MODEL`), else `ANTHROPIC_MODEL`. A `[1m]` context
 * suffix is not part of the slug. `undefined` when it can't be told.
 */
export function routedClaudeMainModel(claudeModel: string | undefined, env: Record<string, string | undefined>): string | undefined {
  const strip = (m: string | undefined) =>
    m
      ?.trim()
      .replace(/\[1m\]$/i, "")
      .trim() || undefined;
  const chosen = strip(claudeModel);
  if (chosen && chosen.toLowerCase() !== "default") {
    const roleVar = CLAUDE_ROLE_MODEL_VARS[chosen.toLowerCase()];
    return roleVar ? strip(env[roleVar]) : chosen;
  }
  return strip(env.ANTHROPIC_MODEL);
}

/**
 * `CLAUDE_CODE_EXTRA_BODY` for a Claude Code process routed through OpenRouter
 * with a key: `"*"` merged with the main model's entry of
 * `claudeCodeOpenRouterRequestParams`, as JSON, or `undefined` for none.
 *
 * One blob per process: Claude Code sends it on every request (main loop,
 * background Haiku calls, subagents), merging it over its own body shallowly.
 * An invalid stored value throws `OpenRouterRequestParamsError` (fail closed):
 * the process never starts without the user's routing constraints.
 */
export function claudeCodeExtraBody(s: EffectiveSettings, claudeModel: string | undefined, env: Record<string, string | undefined>): string | undefined {
  const params = resolveOpenRouterRequestParams(
    s.claudeCodeOpenRouterRequestParams,
    routedClaudeMainModel(claudeModel, env),
    "claudeCodeOpenRouterRequestParams",
  );
  return params ? JSON.stringify(params) : undefined;
}

/**
 * The flag-level (`--settings`) env for a **Default** Claude Code chat routed
 * through OpenRouter with request parameters: just `CLAUDE_CODE_EXTRA_BODY`,
 * so the user's or a repo's settings-file `env` can't replace it (those
 * outrank the process env). `undefined` for every other chat: no parameters,
 * not routed (a user's own exported value stays theirs), or a named profile
 * (whose flag env, {@link namedProfileClaudeFlagEnv}, already carries it).
 */
export function defaultClaudeExtraBodyFlagEnv(settings: EffectiveSettings, claudeModel: string | undefined): Record<string, string> | undefined {
  if (isolatedHarness(settings)) return undefined;
  const value = getApiEnvOverrides(settings, { claudeModel }).CLAUDE_CODE_EXTRA_BODY;
  return value ? { CLAUDE_CODE_EXTRA_BODY: value } : undefined;
}

/**
 * Build the subset of environment variables that should be injected into the
 * Claude Agent SDK subprocess to reflect user-configured API / auth / model
 * overrides. Empty/unset fields are omitted so that process.env (i.e. the
 * regular subscription-based login flow) stays in effect.
 *
 * `claudeModel` is the Claude Code chat's main model (`options.model`), when
 * known: it picks which entry of `claudeCodeOpenRouterRequestParams` goes into
 * `CLAUDE_CODE_EXTRA_BODY` (see {@link claudeCodeExtraBody}). Invalid stored
 * parameters throw `OpenRouterRequestParamsError`, unless `sendsNoContent`:
 * a caller that sends no content to a provider (status cards, model listings,
 * route probes) gets no `CLAUDE_CODE_EXTRA_BODY` at all and never throws for it.
 */
export function getApiEnvOverrides(settings: EffectiveSettings, opts: ApiEnvOptions = {}): Record<string, string> {
  const isolated = isolatedHarness(settings);
  if (isolated) return isolatedProfileEnv(settings, isolated, opts);
  // The legacy model relocation applies to the top-level fields only, which
  // every read has already migrated; this pass is for callers holding a
  // legacy-shaped object. A profile's fields are never legacy — its native
  // `model` beside `claudeCodeUseOpenRouter` is deliberate — so an object whose
  // harness fields came from a named profile is left exactly as resolved.
  const named = effectiveProvenance(settings)?.namedProviders ?? [];
  const s = named.includes("claude-code") || named.includes("codex") ? settings : (migrateOpenRouterRoutingModels(settings) as EffectiveSettings);
  const env: Record<string, string> = {};

  // ── Claude Code → OpenRouter endpoint routing ───────────────────
  // Point the native Claude Code harness at OpenRouter's Anthropic-compatible
  // gateway. Replaces the manual base-url/key/token fields entirely. The base URL
  // defaults to OpenRouter's `/api` (no `/v1`) but honors an explicit
  // claudeCodeOpenRouterBaseUrl so users can target regional endpoints; the key
  // rides as the Bearer auth token, and ANTHROPIC_API_KEY is forced empty so any
  // inherited subscription key in process.env can't shadow the OpenRouter token.
  //
  // The model fields are mode-specific: the routed branch reads the
  // claudeCodeOpenRouter*Model set (OpenRouter slugs), the native branch reads
  // the generic set (Anthropic aliases/ids). Neither mode can see the other's
  // values, which is what makes toggling lossless — see the AgentSettings
  // doc-comment on claudeCodeOpenRouterModel.
  //
  // Routing can be credentialed from either side (see
  // isClaudeCodeRoutedThroughOpenRouter), so this branch distinguishes the two:
  // with a stored key callboard owns the whole configuration and fills in its
  // defaults, whereas with an env-supplied key it only injects what the user
  // explicitly set and leaves the rest of their working env alone.
  const ccRouted = isClaudeCodeRoutedThroughOpenRouter(s);
  const claudeCodeOpenRouterKey = ccRouted ? s.claudeCodeOpenRouterApiKey?.trim() : undefined;
  if (ccRouted) {
    // An explicit endpoint override ALWAYS wins — that is the field's entire
    // job, and it has to hold when the key came from the environment (env
    // supplies the credential, Settings picks the region). The built-in default
    // is only injected when callboard owns the key: against an env-supplied one,
    // a blank override means "keep the endpoint the env already chose" rather
    // than "reset it to the global URL".
    const endpointOverride = s.claudeCodeOpenRouterBaseUrl?.trim();
    if (endpointOverride) env.ANTHROPIC_BASE_URL = endpointOverride;
    else if (claudeCodeOpenRouterKey) env.ANTHROPIC_BASE_URL = OPENROUTER_ANTHROPIC_BASE_URL;
    if (claudeCodeOpenRouterKey) {
      env.ANTHROPIC_AUTH_TOKEN = claudeCodeOpenRouterKey;
      env.ANTHROPIC_API_KEY = "";
    }
    if (s.claudeCodeOpenRouterModel) env.ANTHROPIC_MODEL = s.claudeCodeOpenRouterModel;
    if (s.claudeCodeOpenRouterOpusModel) env.ANTHROPIC_DEFAULT_OPUS_MODEL = s.claudeCodeOpenRouterOpusModel;
    if (s.claudeCodeOpenRouterSonnetModel) env.ANTHROPIC_DEFAULT_SONNET_MODEL = s.claudeCodeOpenRouterSonnetModel;
    if (s.claudeCodeOpenRouterHaikuModel) env.ANTHROPIC_DEFAULT_HAIKU_MODEL = s.claudeCodeOpenRouterHaikuModel;
    if (s.claudeCodeOpenRouterSubagentModel) env.CLAUDE_CODE_SUBAGENT_MODEL = s.claudeCodeOpenRouterSubagentModel;
    // Role-model defaults. Through OpenRouter, Claude Code's built-in bare model
    // ids (e.g. "claude-opus-4-x") may not resolve — the gateway expects fully
    // qualified `anthropic/*` slugs. So when a role field is blank, fall back to
    // the newest matching anthropic slug from the OpenRouter catalog. This read
    // is synchronous, so it reports the last *completed* refresh rather than
    // fetching — an hourly timer is what keeps that within an hour of current,
    // so a model released after this daemon booted still shows up here without a
    // restart. Subagent inherits the sonnet default. Each only fills when the
    // user left it empty (the block just above already set any explicit value).
    //
    // Skipped when the credentials came from the environment: that setup already
    // works, and its own ANTHROPIC_DEFAULT_*_MODEL vars are not ours to replace
    // with catalog picks the user never asked for.
    const roleDefaults: { opus?: string; sonnet?: string; haiku?: string } = claudeCodeOpenRouterKey ? latestAnthropicRoleModels() : {};
    if (!s.claudeCodeOpenRouterOpusModel && roleDefaults.opus) env.ANTHROPIC_DEFAULT_OPUS_MODEL = roleDefaults.opus;
    if (!s.claudeCodeOpenRouterSonnetModel && roleDefaults.sonnet) env.ANTHROPIC_DEFAULT_SONNET_MODEL = roleDefaults.sonnet;
    if (!s.claudeCodeOpenRouterHaikuModel && roleDefaults.haiku) env.ANTHROPIC_DEFAULT_HAIKU_MODEL = roleDefaults.haiku;
    if (!s.claudeCodeOpenRouterSubagentModel && roleDefaults.sonnet) env.CLAUDE_CODE_SUBAGENT_MODEL = roleDefaults.sonnet;
    // The user's OpenRouter request parameters. Set only when there are some:
    // with none, an exported value of the user's own is left alone, like every
    // other variable here. When set, `apiProfileContributor` also sets it at
    // flag level, so a settings file's `env` can't replace it.
    const extraBody = buildsClaudeExtraBody(opts) ? claudeCodeExtraBody(s, opts.claudeModel, { ...process.env, ...env }) : undefined;
    if (extraBody) env.CLAUDE_CODE_EXTRA_BODY = extraBody;
  } else {
    if (isClaudeCodeSubscriptionRoutedThroughOpenRouter(s)) {
      // Subscription via OpenRouter: the claude.ai OAuth login still
      // authenticates (so AUTH_TOKEN / API_KEY are forced empty — an inherited
      // one would replace the login), and OpenRouter identifies the account by
      // the key in a custom header. The model fields stay native: OpenRouter
      // accepts Claude Code's own model names in this mode, so the catalog
      // role defaults of the branch above are not wanted.
      env.ANTHROPIC_BASE_URL = OPENROUTER_ANTHROPIC_BASE_URL;
      env.ANTHROPIC_AUTH_TOKEN = "";
      env.ANTHROPIC_API_KEY = "";
      env.ANTHROPIC_CUSTOM_HEADERS = mergeCustomHeader(process.env.ANTHROPIC_CUSTOM_HEADERS, "x-api-key", subscriptionRoutingKey(s)!);
    } else {
      if (s.apiBaseUrl) env.ANTHROPIC_BASE_URL = s.apiBaseUrl;
      if (s.apiKey) env.ANTHROPIC_API_KEY = s.apiKey;
      if (s.authToken) env.ANTHROPIC_AUTH_TOKEN = s.authToken;
    }
    if (s.model) env.ANTHROPIC_MODEL = s.model;
    if (s.defaultOpusModel) env.ANTHROPIC_DEFAULT_OPUS_MODEL = s.defaultOpusModel;
    if (s.defaultSonnetModel) env.ANTHROPIC_DEFAULT_SONNET_MODEL = s.defaultSonnetModel;
    if (s.defaultHaikuModel) env.ANTHROPIC_DEFAULT_HAIKU_MODEL = s.defaultHaikuModel;
    if (s.subagentModel) env.CLAUDE_CODE_SUBAGENT_MODEL = s.subagentModel;
  }

  // Whichever credential is in use. Never injected as "0": off leaves the
  // user's own exported value alone.
  if (s.disablePromptCaching) env.DISABLE_PROMPT_CACHING = "1";

  // ── Codex provider env ──────────────────────────────────────────
  // CODEX_HOME is injected ALWAYS so callboard controls where the Codex CLI
  // reads auth.json + sessions/ from (defaults to ~/.codex when unset). In
  // api-key mode we also pass the OpenAI key/base URL through to the SDK
  // subprocess; subscription mode leaves auth to the stored ChatGPT login.
  env.CODEX_HOME = s.codexHome?.trim() || join(homedir(), ".codex");
  if (s.codexUseOpenRouter && s.codexOpenRouterApiKey?.trim()) {
    // OpenRouter endpoint routing wins over codexAuthMode. The
    // `[model_providers.openrouter]` block (injected via the Codex SDK config in
    // the options adapter) reads the key from OPENROUTER_API_KEY via its env_key.
    env.OPENROUTER_API_KEY = s.codexOpenRouterApiKey.trim();
  } else if (isCodexSubscriptionRoutedThroughOpenRouter(s)) {
    // Subscription via OpenRouter: the injected provider block sends this as
    // an `x-api-key` header (`env_http_headers`), while `requires_openai_auth`
    // keeps the ChatGPT login as the bearer. No `env_key` reads it.
    env.OPENROUTER_API_KEY = subscriptionRoutingKey(s)!;
  } else if (s.codexAuthMode === "api-key") {
    if (s.codexApiKey) env.OPENAI_API_KEY = s.codexApiKey;
    if (s.codexBaseUrl) env.OPENAI_BASE_URL = s.codexBaseUrl;
  }

  return env;
}

/** Claude Code's credential and endpoint variables: every one is set, to a value or to "", in an isolated env. */
/**
 * The Claude Code variables a named profile always sets, to its value or "".
 * Not the whole set: {@link isClaudeRouteVar} decides that by pattern, over
 * every name actually present (see the callers), because Claude Code keeps
 * adding provider switches and endpoint variables and a fixed list goes stale.
 * `claude-route-vars.test.ts` checks the pattern against the bundled CLI.
 */
const CLAUDE_CODE_CREDENTIAL_VARS = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_UNIX_SOCKET",
  "ANTHROPIC_API_HOST",
  "CLAUDE_CODE_API_BASE_URL",
  "AWS_BEARER_TOKEN_BEDROCK",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_MANTLE",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
  "CLAUDE_CODE_USE_GATEWAY",
  // Not a credential, but it decides where a request ends up: on a gateway such
  // as OpenRouter its `provider` object picks the upstream and its data policy
  // (`data_collection`, `zdr`). So a named profile always sets it, to its own
  // value or "", and an ambient one never joins.
  "CLAUDE_CODE_EXTRA_BODY",
] as const;
/** Claude Code's model variables; a named profile sets every one (blank ones to ""). */
const CLAUDE_CODE_MODEL_VARS = [
  "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "CLAUDE_CODE_SUBAGENT_MODEL",
] as const;
/** The claude.ai login's variables: left alone in the login's own modes, blanked in every other. */
const CLAUDE_LOGIN_VARS = new Set(["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_REFRESH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR"]);
/**
 * Matches {@link isClaudeRouteVar}'s prefixes but configures Claude Code, not
 * where it sends a request: blanking them would only cost a named-profile
 * chat features. Each was checked against the bundled CLI. Anything not
 * listed under those prefixes stays blanked (fail safe), so a new provider
 * switch is never let through by accident. `CLAUDE_CODE_USE_CCR_V2` is not
 * here: it changes the transport to Claude Code's remote backend.
 */
export const CLAUDE_ROUTE_VAR_EXCEPTIONS: ReadonlySet<string> = new Set([
  "ANTHROPIC_CONFIG_DIR",
  "CLAUDE_CODE_USE_POWERSHELL_TOOL",
  "CLAUDE_CODE_USE_NATIVE_FILE_SEARCH",
  "CLAUDE_CODE_USE_COWORK_PLUGINS",
]);

/**
 * Whether `name` can choose where Claude Code sends a request, or with which
 * credential or client identity. A named profile sets those it uses and blanks
 * every other one present. By pattern, not a list (Claude Code keeps adding
 * them; `claude-route-vars.test.ts` checks the patterns against the bundled CLI):
 * - every `ANTHROPIC_*` variable, every `CLAUDE_CODE_USE_*` provider switch and
 *   Bedrock's bearer tokens;
 * - the `CLAUDE_*` endpoints, tokens and keys, including one handed over as a
 *   file or file descriptor (`CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR`,
 *   `CLAUDE_CODE_WEBSOCKET_AUTH_FILE_DESCRIPTOR`), and the underscore-prefixed
 *   internal names (`_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL`, which treats a
 *   custom base URL as Anthropic's own);
 * - `CLAUDE_CODE_EXTRA_BODY` (JSON merged into every request body, which on a
 *   gateway can choose the upstream provider and its data policy);
 * - the host-managed provider family: `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST`,
 *   `CLAUDE_CODE_HOST_{AUTH,CREDS,GATEWAY}_*`, `CLAUDE_CODE_SDK_HAS_*AUTH_REFRESH`
 *   and `CLAUDE_CODE_LAUNCHER_RUNS_*`. With the first two set, the CLI loads the
 *   token in `CLAUDE_CODE_HOST_CREDS_FILE` into its own env at startup, in place
 *   of the profile's (claude.apiProfiles.sdk.test.ts). The other
 *   `CLAUDE_CODE_HOST_*` names in the CLI are UI, sandbox-bridge and tmux toggles;
 * - the mTLS client identity, `CLAUDE_CODE_CLIENT_CERT` / `_KEY` /
 *   `_KEY_PASSPHRASE`: the daemon's client certificate is not presented to a
 *   profile's endpoint. Trust stays the daemon's (`NODE_EXTRA_CA_CERTS`,
 *   `CLAUDE_CODE_CERT_STORE`, `NODE_TLS_REJECT_UNAUTHORIZED`, `SSL_CERT_*`): which
 *   servers the process believes is machine policy, like {@link PROXY_VARS}, and
 *   sends nothing to the server.
 */
export function isClaudeRouteVar(name: string): boolean {
  if (CLAUDE_ROUTE_VAR_EXCEPTIONS.has(name)) return false;
  return (
    name === "CLAUDE_CODE_EXTRA_BODY" ||
    name.startsWith("ANTHROPIC_") ||
    name.startsWith("CLAUDE_CODE_USE_") ||
    name.startsWith("AWS_BEARER_TOKEN_") ||
    /^_?CLAUDE_[A-Z0-9_]*(BASE_URL|_TOKEN|API_KEY|API_HOST|_OAUTH_URL|_PROXY_URL)(_FILE|_FILE_DESCRIPTOR)?$/.test(name) ||
    /^_?CLAUDE_[A-Z0-9_]*_AUTH_FILE(_DESCRIPTOR)?$/.test(name) ||
    /^CLAUDE_CODE_(PROVIDER_[A-Z0-9_]+|HOST_(AUTH|CREDS?|GATEWAY)_[A-Z0-9_]+|SDK_HAS_[A-Z0-9_]*AUTH_REFRESH|LAUNCHER_RUNS_[A-Z0-9_]+)$/.test(name) ||
    /^CLAUDE_CODE_CLIENT_(CERT|KEY)[A-Z0-9_]*$/.test(name)
  );
}

/**
 * Codex's equivalent: every `OPENAI_*` and `AZURE_OPENAI_*` variable, the
 * OpenRouter key convention, and `CODEX_*` keys, tokens and endpoints (not
 * `CODEX_HOME`, which is set).
 *
 * Endpoints include every `CODEX_*_URL` and `CODEX_*_URL_OVERRIDE` (the
 * token refresh/revoke overrides) and all of `CODEX_EXEC_SERVER_*`: with
 * `CODEX_EXEC_SERVER_URL` (or the `_NOISE_*` registry set) in its env,
 * `codex exec` runs the chat's tool calls on the server it names (0.172.0 and
 * 0.177.3 alike). Codex treats the blanked "" as unset.
 */
export function isCodexRouteVar(name: string): boolean {
  return (
    name.startsWith("OPENAI_") ||
    name.startsWith("AZURE_OPENAI_") ||
    name.startsWith("OPENROUTER_") ||
    name.startsWith("CODEX_EXEC_SERVER_") ||
    /^CODEX_[A-Z0-9_]*(API_KEY|_TOKEN|_URL|_URL_OVERRIDE)$/.test(name)
  );
}

/**
 * Telemetry Claude Code may export, pinned off for every named profile: a
 * user's OTLP exporter (in their settings or the daemon's env) would
 * otherwise receive the chat's prompts and tool payloads. By design, such
 * chats lose prompt-content telemetry; usage metrics still flow.
 */
const NAMED_PROFILE_TELEMETRY_PINS = { OTEL_LOG_USER_PROMPTS: "0", OTEL_LOG_TOOL_DETAILS: "0", OTEL_LOG_TOOL_CONTENT: "0" } as const;

/** The proxy variables, pinned at flag level to the daemon's own values: a settings-file proxy can't be swapped in. */
export const PROXY_VARS = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"] as const;

/**
 * The `env` a Claude Code chat on a named profile passes as **flag-level**
 * settings (`--settings`), or `undefined` for any other chat. The process env
 * alone is not enough: Claude Code applies the `env` of the user's
 * `settings.json` (and a trusted repo's `.claude/settings.json`) over its
 * process env, so a regular gateway configured there would take a HIPAA
 * chat's requests. Flag-level settings outrank both. It carries:
 * - the profile's credential, endpoint and model variables, and "" for every
 *   other {@link isClaudeRouteVar} name in `presentNames` (what the process
 *   env and those settings files hold) or the known lists;
 * - the telemetry pins (and, on a contained profile, no nonessential traffic);
 * - the proxy variables as the daemon has them (`daemonEnv`), blank if unset.
 */
export function namedProfileClaudeFlagEnv(
  settings: EffectiveSettings,
  presentNames: Iterable<string> = [],
  daemonEnv: Record<string, string | undefined> = process.env,
  claudeModel?: string,
): Record<string, string> | undefined {
  if (isolatedHarness(settings) !== "claude-code") return undefined;
  const env = getApiEnvOverrides(settings, { claudeModel });
  const out: Record<string, string> = {};
  const names = new Set<string>([...CLAUDE_CODE_CREDENTIAL_VARS, ...CLAUDE_CODE_MODEL_VARS, ...CLAUDE_LOGIN_VARS, ...presentNames, ...Object.keys(env)]);
  for (const name of names) {
    if (!isClaudeRouteVar(name) && !(CLAUDE_CODE_MODEL_VARS as readonly string[]).includes(name)) continue;
    // The login, in the login's own modes: the process env decides (getApiEnvOverrides leaves it unset there).
    if (CLAUDE_LOGIN_VARS.has(name) && env[name] === undefined) continue;
    out[name] = env[name] ?? "";
  }
  for (const [name, value] of Object.entries(env))
    if (/^(OTEL_|DISABLE_PROMPT_CACHING$|CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC$)/.test(name)) out[name] = value;
  for (const name of PROXY_VARS) out[name] = daemonEnv[name] ?? "";
  return out;
}

/** Codex's credential variables that every isolated env sets, to a value or "". */
const CODEX_CREDENTIAL_VARS = ["OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_API_KEY", "OPENROUTER_API_KEY"] as const;

/**
 * The session env for a chat whose own harness is on a named profile. Unlike
 * the Default env, which injects only what is set and leaves the daemon's
 * environment authoritative for the rest, this one:
 * - sets every credential and endpoint variable of the chat's harness to the
 *   profile's value or to "": the known lists, plus every {@link isClaudeRouteVar}
 *   / {@link isCodexRouteVar} name the daemon's env holds (so an ambient key,
 *   token, base URL or provider switch can't join or redirect the request);
 * - names the endpoint outright (the profile's, OpenRouter's or the vendor's);
 * - blanks the OTHER harnesses' credential variables the same way, so a tool
 *   call inside the chat (`codex exec`, `curl` with `$ANTHROPIC_API_KEY`) can't
 *   reach a Default or active profile's account;
 * - pins prompt and tool content out of Claude Code's telemetry, and on a
 *   contained profile turns off its nonessential traffic;
 * - refuses ({@link ApiProfileConfigError}) a profile its mode can't run on.
 * Chats on Default never get here, so their env is unchanged.
 */
function isolatedProfileEnv(s: EffectiveSettings, harness: HarnessApiProfileProvider, opts: ApiEnvOptions): Record<string, string> {
  const provenance = effectiveProvenance(s);
  assertNamedHarnessProfileUsable(s, harness, provenance?.profileName ?? "(unnamed)");
  const env: Record<string, string> = {};
  for (const name of [...CLAUDE_CODE_CREDENTIAL_VARS, ...CODEX_CREDENTIAL_VARS]) env[name] = "";
  for (const name of Object.keys(process.env)) {
    if (isClaudeRouteVar(name) || isCodexRouteVar(name)) env[name] = "";
  }
  // The login is left as the daemon has it unless a mode below rules it out.
  for (const name of CLAUDE_LOGIN_VARS) delete env[name];
  if (harness !== "claude-code") for (const name of CLAUDE_LOGIN_VARS) env[name] = "";
  env.CODEX_HOME = s.codexHome?.trim() || join(homedir(), ".codex");
  Object.assign(env, NAMED_PROFILE_TELEMETRY_PINS);
  if (provenance?.contained) env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";

  if (harness === "claude-code") {
    if (s.claudeCodeUseOpenRouter) {
      env.ANTHROPIC_BASE_URL = s.claudeCodeOpenRouterBaseUrl?.trim() || OPENROUTER_ANTHROPIC_BASE_URL;
      env.ANTHROPIC_AUTH_TOKEN = s.claudeCodeOpenRouterApiKey!.trim();
      // The login is not what authenticates here: an ambient OAuth token must not either.
      for (const name of CLAUDE_LOGIN_VARS) env[name] = "";
      const roles = latestAnthropicRoleModels();
      const set = (name: string, value: string | undefined) => value && (env[name] = value);
      set("ANTHROPIC_MODEL", s.claudeCodeOpenRouterModel);
      set("ANTHROPIC_DEFAULT_OPUS_MODEL", s.claudeCodeOpenRouterOpusModel || roles.opus);
      set("ANTHROPIC_DEFAULT_SONNET_MODEL", s.claudeCodeOpenRouterSonnetModel || roles.sonnet);
      set("ANTHROPIC_DEFAULT_HAIKU_MODEL", s.claudeCodeOpenRouterHaikuModel || roles.haiku);
      set("CLAUDE_CODE_SUBAGENT_MODEL", s.claudeCodeOpenRouterSubagentModel || roles.sonnet);
      // The profile's own request parameters, or "" (set above) — never an ambient value.
      if (buildsClaudeExtraBody(opts)) set("CLAUDE_CODE_EXTRA_BODY", claudeCodeExtraBody(s, opts.claudeModel, env));
    } else {
      const manual = Boolean(s.apiKey?.trim() || s.authToken?.trim());
      if (s.claudeCodeSubscriptionViaOpenRouter && !manual) {
        env.ANTHROPIC_BASE_URL = OPENROUTER_ANTHROPIC_BASE_URL;
        // Only our header: an ambient ANTHROPIC_CUSTOM_HEADERS is not merged in.
        env.ANTHROPIC_CUSTOM_HEADERS = `x-api-key: ${subscriptionRoutingKey(s)!}`;
      } else {
        env.ANTHROPIC_BASE_URL = s.apiBaseUrl?.trim() || ANTHROPIC_DEFAULT_BASE_URL;
        if (s.apiKey?.trim()) env.ANTHROPIC_API_KEY = s.apiKey.trim();
        if (s.authToken?.trim()) env.ANTHROPIC_AUTH_TOKEN = s.authToken.trim();
        if (manual) for (const name of CLAUDE_LOGIN_VARS) env[name] = "";
      }
      if (s.model) env.ANTHROPIC_MODEL = s.model;
      if (s.defaultOpusModel) env.ANTHROPIC_DEFAULT_OPUS_MODEL = s.defaultOpusModel;
      if (s.defaultSonnetModel) env.ANTHROPIC_DEFAULT_SONNET_MODEL = s.defaultSonnetModel;
      if (s.defaultHaikuModel) env.ANTHROPIC_DEFAULT_HAIKU_MODEL = s.defaultHaikuModel;
      if (s.subagentModel) env.CLAUDE_CODE_SUBAGENT_MODEL = s.subagentModel;
    }
    if (s.disablePromptCaching) env.DISABLE_PROMPT_CACHING = "1";
  } else if (harness === "codex") {
    if (s.codexUseOpenRouter) env.OPENROUTER_API_KEY = s.codexOpenRouterApiKey!.trim();
    else if ((s.codexAuthMode ?? "subscription") === "subscription" && s.codexSubscriptionViaOpenRouter) env.OPENROUTER_API_KEY = subscriptionRoutingKey(s)!;
    else if (s.codexAuthMode === "api-key") {
      env.OPENAI_API_KEY = s.codexApiKey!.trim();
      env.OPENAI_BASE_URL = s.codexBaseUrl?.trim() || OPENAI_DEFAULT_BASE_URL;
    }
  }
  // pi runs in-process and takes its key as config (required for a named
  // profile, and providers that take ambient credentials are refused), so it
  // needs nothing here; its env only blanks the others'.
  return env;
}

/*
 * ── Claude binary resolution lives in services/claude-binary.ts ─────
 *
 * `getClaudeCodeExecutableOverride` / `getClaudeCodeExecutablePath` used to be
 * here. They moved so that the *other* `claude` resolver — the one in
 * `utils/paths.ts` that the login prompt and the About page used — could be
 * merged into them rather than merely named as different. This module cannot
 * host that merge, because `utils/paths.ts` imports nothing from here and must
 * not: it is what supplies `DATA_DIR` to this file.
 *
 * The Codex resolver below stays, because it has no twin.
 */

/**
 * The `codexPathOverride` setting, checked — or `undefined` when the field is
 * blank.
 *
 * The Codex twin of {@link getClaudeCodeExecutableOverride}, and — unlike that
 * one — it is also the *whole* resolver, because there is no second lookup
 * behind it. Codex resolution is exactly two outcomes: an active override, or
 * the platform binary nested under `@openai/codex-sdk`, which the SDK finds for
 * itself when handed no `codexPathOverride`.
 *
 * There is deliberately **no `which codex` step**. Adding one would silently
 * change which binary ran for every user who followed Settings → API's own
 * `npm i -g @openai/codex` recipe — a recipe whose copy states, in as many
 * words, that it does not change which binary chats use. A PATH probe would
 * make that sentence false for exactly the people who read it.
 *
 * Uncached for the same reason the Claude override check is: it is one `stat`,
 * and the value is read at chat start, where a cache would mean the field
 * needed a daemon restart all over again.
 */
export function getCodexExecutableOverride(settings?: AgentSettings): BinaryPathCheck | undefined {
  const configured = (settings ?? loadSettings()).codexPathOverride?.trim();
  if (!configured) return undefined;
  return checkBinaryPath(configured, BINARY_OVERRIDE_PHRASING.codex.what, BINARY_OVERRIDE_PHRASING.codex.fallback);
}

/**
 * The `codexPathOverride` to hand the Codex SDK, or `undefined` to let it find
 * its own bundled binary.
 *
 * The single place that decision is made, called by `claude.ts` when it builds a
 * chat's options and by `engine-status.ts` when it describes the engine — so the
 * card and the chat cannot disagree about which binary runs. A rejected override
 * returns `undefined` (chats keep working on the bundled copy) and logs why;
 * the card is where the user finds out.
 */
export function getCodexExecutablePath(settings?: AgentSettings): string | undefined {
  const override = getCodexExecutableOverride(settings);
  if (!override) return undefined;
  if (override.state === "active") return override.path;
  log.warn(`Ignoring codexPathOverride (${override.state}): ${override.path}`);
  return undefined;
}

/**
 * Resolve the MCP config directory for an explicit proxy mode.
 *
 * The built-in defaults (~/.callboard/.drawlatch.{local,remote}) are the source
 * of truth — the per-mode override fields are kept only as a migration fallback
 * for installs that set a custom dir before the dir picker was removed; they are
 * no longer user-settable from the UI.
 *
 * Never returns an empty string: a blank override (only reachable by
 * hand-editing agent-settings.json) falls through to the default, so callers
 * need no "no config dir" guard.
 */
function getMcpConfigDirForMode(mode: "local" | "remote"): string {
  const settings = loadSettings();
  if (mode === "remote") {
    return settings.remoteMcpConfigDir || settings.mcpConfigDir || DEFAULT_MCP_REMOTE_DIR;
  }
  return settings.localMcpConfigDir || settings.mcpConfigDir || DEFAULT_MCP_LOCAL_DIR;
}

/**
 * The remote-mode MCP config dir. Caller credential bundles always import here:
 * a bundle pins an external endpoint + server key, so it is inherently a remote
 * credential regardless of the mode callboard is currently running in.
 */
export function getRemoteMcpConfigDir(): string {
  return getMcpConfigDirForMode("remote");
}

/** Resolve the active MCP config directory based on the current proxy mode. */
export function getActiveMcpConfigDir(): string {
  const { proxyMode } = loadSettings();
  return getMcpConfigDirForMode(proxyMode === "remote" ? "remote" : "local");
}

/**
 * Read, change and save the settings in one synchronous step, so no other write
 * in this process can land between the read and the save. For changes that are
 * not a flat merge — the API profile routes rewrite nested maps.
 */
export function updateAgentSettingsWith(change: (current: AgentSettings) => AgentSettings): AgentSettings {
  const updated = change(loadSettings());
  saveSettings(updated);
  return updated;
}

/** Merge updates into current settings and persist. */
export function updateAgentSettings(updates: Partial<AgentSettings>, opts: SettingsWriteOptions = {}): AgentSettings {
  const current = loadSettingsForWrite(opts);
  const updated = { ...current, ...updates };
  saveSettings(updated);
  log.info(
    `Agent settings updated — proxyMode=${updated.proxyMode ?? "(unset)"}, localMcpConfigDir=${updated.localMcpConfigDir ?? "(unset)"}, remoteMcpConfigDir=${updated.remoteMcpConfigDir ?? "(unset)"}, mcpConfigDir=${updated.mcpConfigDir ?? "(unset)"}, remoteServerUrl=${updated.remoteServerUrl ?? "(unset)"}`,
  );
  return updated;
}

/**
 * Discover key aliases from {mcpConfigDir}/keys/callers/.
 *
 * Each subdirectory under keys/callers/ represents a named caller identity.
 * Returns info about what key files exist in each alias directory so the
 * frontend can show which aliases are usable.
 *
 * Filesystem-only: a caller's keypair lands under keys/callers/<alias>/ either
 * from the managed local daemon, which writes the default caller's keys there
 * at boot, or from importing a caller credential bundle (remote mode).
 * We never read drawlatch's remote.config.json — connection/caller config is
 * the daemon's concern.
 */
export function discoverKeyAliases(overrideProxyMode?: "local" | "remote"): KeyAliasInfo[] {
  const { proxyMode } = loadSettings();
  const effectiveMode = overrideProxyMode ?? (proxyMode === "remote" ? "remote" : "local");
  const configDir = getMcpConfigDirForMode(effectiveMode);

  const seen = new Set<string>();
  const results: KeyAliasInfo[] = [];

  // Scan keys/callers/ for enrolled caller identities.
  const callersRoot = join(configDir, "keys", "callers");
  if (existsSync(callersRoot)) {
    try {
      const entries = readdirSync(callersRoot, { withFileTypes: true });
      for (const e of entries) {
        if (e.isDirectory() && !seen.has(e.name)) {
          seen.add(e.name);
          results.push({
            alias: e.name,
            hasSigningPub: existsSync(join(callersRoot, e.name, "signing.pub.pem")),
            hasExchangePub: existsSync(join(callersRoot, e.name, "exchange.pub.pem")),
          });
        }
      }
    } catch (err: any) {
      log.warn(`Failed to discover key aliases from ${callerKeysDir}: ${err.message}`);
    }
  }

  return results;
}

/**
 * Migrate legacy drawlatch directory names to the new convention and
 * ensure both directories exist.
 *
 *   .drawlatch        -> .drawlatch.local
 *   .drawlatch-remote -> .drawlatch.remote
 *
 * Also fixes stale agent-settings.json references that still point to
 * the old directory names (e.g., localMcpConfigDir still set to the
 * legacy .drawlatch path after a directory rename).
 *
 * Uses renameSync for atomic rename on the same filesystem.
 * Safe to call multiple times (idempotent).
 */
export function migrateDrawlatchDirs(): void {
  ensureDataDir();

  // Migrate local dir: .drawlatch -> .drawlatch.local
  if (!existsSync(DEFAULT_MCP_LOCAL_DIR) && existsSync(LEGACY_MCP_LOCAL_DIR)) {
    renameSync(LEGACY_MCP_LOCAL_DIR, DEFAULT_MCP_LOCAL_DIR);
    log.info(`Migrated ${LEGACY_MCP_LOCAL_DIR} -> ${DEFAULT_MCP_LOCAL_DIR}`);
  }

  // Migrate remote dir: .drawlatch-remote -> .drawlatch.remote
  if (!existsSync(DEFAULT_MCP_REMOTE_DIR) && existsSync(LEGACY_MCP_REMOTE_DIR)) {
    renameSync(LEGACY_MCP_REMOTE_DIR, DEFAULT_MCP_REMOTE_DIR);
    log.info(`Migrated ${LEGACY_MCP_REMOTE_DIR} -> ${DEFAULT_MCP_REMOTE_DIR}`);
  }

  // Fix stale settings references that still point to legacy directory names.
  // This can happen when the directories were renamed in a previous run but
  // the agent-settings.json was not updated at the same time.
  migrateSettingsReferences();

  // Ensure both directories exist after migration
  if (!existsSync(DEFAULT_MCP_LOCAL_DIR)) {
    mkdirSync(DEFAULT_MCP_LOCAL_DIR, { recursive: true, mode: 0o700 });
    log.info(`Created ${DEFAULT_MCP_LOCAL_DIR}`);
  }
  if (!existsSync(DEFAULT_MCP_REMOTE_DIR)) {
    mkdirSync(DEFAULT_MCP_REMOTE_DIR, { recursive: true, mode: 0o700 });
    log.info(`Created ${DEFAULT_MCP_REMOTE_DIR}`);
  }
}

/**
 * Migrate the legacy key layout (`keys/local`, `keys/remote`, `keys/peers`) to
 * `keys/callers` + `keys/server` in both drawlatch config dirs, using
 * drawlatch's own `migrateKeyLayout`. Idempotent; call at startup.
 *
 * drawlatch's daemon runs the same migration at boot, but only for its own
 * dir and only after callboard has already checked that dir for
 * `keys/server/signing.key.pem` (see `ensureInitialized` in local-daemon.ts),
 * and nothing ever runs it for the remote dir. So callboard runs it first, for
 * both — the configured dirs as well as the defaults, in case a legacy
 * per-mode override still points somewhere else.
 */
export function migrateDrawlatchKeyLayouts(): void {
  const dirs = new Set([DEFAULT_MCP_LOCAL_DIR, DEFAULT_MCP_REMOTE_DIR, getMcpConfigDirForMode("local"), getMcpConfigDirForMode("remote")]);
  for (const configDir of dirs) {
    migrateKeyLayout(join(configDir, "keys"));
  }
}

// ── Per-mode key alias helpers ───────────────────────────────────────

/**
 * Resolve `mcpKeyAlias` on an agent for the current proxy mode, from the
 * operator's sealed grant store (caller-grants.ts) — never from agent.json.
 *
 * Returns a shallow copy with `mcpKeyAlias` set to the resolved value.
 */
export function resolveAgentKeyAlias(agent: AgentConfig): AgentConfig {
  const { proxyMode } = loadSettings();
  const resolved = resolveAgentKeyAliasForMode(agent, proxyMode === "remote" ? "remote" : "local");
  return { ...agent, mcpKeyAlias: resolved };
}

/**
 * An agent's caller alias for an EXPLICIT proxy mode (not the saved one): the
 * operator's grant for that mode. Every reader of the binding goes through
 * here.
 */
function resolveAgentKeyAliasForMode(agent: AgentConfig, mode: "local" | "remote"): string | undefined {
  return getCallerGrant(agent.alias, mode);
}

/**
 * The binding an agent.json carried before grants moved to the sealed store,
 * for a mode: the per-mode field when either is set, else the legacy single
 * `mcpKeyAlias` (both modes).
 */
function legacyBindingForMode(binding: Partial<AgentConfig>, mode: "local" | "remote"): string | undefined {
  const hasPerMode = binding.mcpKeyAliasLocal !== undefined || binding.mcpKeyAliasRemote !== undefined;
  const value = hasPerMode ? (mode === "remote" ? binding.mcpKeyAliasRemote : binding.mcpKeyAliasLocal) : binding.mcpKeyAlias;
  return typeof value === "string" && value ? value : undefined;
}

/**
 * Marks the one-time move of bindings out of agent.json as done. Kept outside
 * `operator/` on purpose: removing the grant store (to clear a seal error, or
 * by anything else) must leave every agent unbound, never re-run the
 * migration from agent.json.
 */
const CALLER_GRANTS_MIGRATED = join(DATA_DIR, "caller-grants-migrated");

/** Rewrite each agent.json that still carries binding fields without them (getAgent ignores them anyway). */
function stripLegacyBindingFields(): void {
  for (const { alias } of listAgents()) {
    if (!readLegacyBinding(alias)) continue;
    const agent = getAgent(alias);
    if (agent) createAgent(agent);
  }
}

/**
 * One-time move of agent ↔ caller bindings out of agent.json into the sealed
 * grant store, at boot, before anything reads a binding.
 *
 * - Done once: the marker {@link CALLER_GRANTS_MIGRATED} is written only after
 *   the new store has been written and verified, and its presence stops every
 *   later run, whatever state `operator/` is in.
 * - Crash-safe: without the marker, a store that verifies (one this migration
 *   committed before crashing) is kept and marked done; anything else there (a
 *   key with no grants, a half-written pair) is an unfinished attempt and is
 *   replaced by a fresh migration from agent.json, whose fields are only
 *   stripped after the marker exists.
 * - Carries over only callers fully enrolled in that mode, and logs each grant
 *   kept or dropped once the store is committed.
 *
 * Also pins the seal key, so a key file replaced later takes effect only at
 * the next restart.
 */
export function migrateCallerBindings(): void {
  if (existsSync(CALLER_GRANTS_MIGRATED)) {
    pinCallerGrantKey();
    return;
  }
  if (callerGrantStoreVerifies()) {
    writeSecretFileSync(CALLER_GRANTS_MIGRATED, `${new Date().toISOString()}\n`);
    stripLegacyBindingFields();
    log.info("Caller grant store already present; marked the migration from agent.json as done");
    return;
  }
  const grants: CallerGrants = {};
  const outcomes: string[] = [];
  const grantedAt = new Date().toISOString();
  for (const { alias } of listAgents()) {
    const binding = readLegacyBinding(alias);
    if (!binding) continue;
    const grant: { local?: string; remote?: string } = {};
    for (const mode of ["local", "remote"] as const) {
      const caller = legacyBindingForMode(binding, mode);
      if (!caller) continue;
      if (isCallerEnrolled(caller, mode)) {
        grant[mode] = caller;
        outcomes.push(`Migrated caller binding: agent "${alias}" → "${caller}" (${mode} mode)`);
      } else {
        outcomes.push(`Dropped caller binding: agent "${alias}" → "${caller}" (${mode} mode) — not an enrolled caller`);
      }
    }
    if (grant.local !== undefined || grant.remote !== undefined) grants[alias] = { ...grant, grantedAt };
  }
  initCallerGrants(grants);
  writeSecretFileSync(CALLER_GRANTS_MIGRATED, `${grantedAt}\n`);
  for (const line of outcomes) log.info(line);
  stripLegacyBindingFields();
  log.info(`Caller grants moved to the operator store (${Object.keys(grants).length} agent(s) bound)`);
}

/**
 * Record the operator's caller for `alias` in the active proxy mode (`""` or
 * undefined clears it). Only `PUT /api/agents/:alias` calls this, after
 * {@link assertCallerAssignable}.
 */
export function grantAgentCaller(alias: string, caller: string | undefined): void {
  const { proxyMode } = loadSettings();
  setCallerGrant(alias, proxyMode === "remote" ? "remote" : "local", caller || undefined);
}

/**
 * Whether a caller alias is fully enrolled (has both public keys) for a mode.
 */
function isCallerEnrolled(alias: string, mode: "local" | "remote"): boolean {
  return discoverKeyAliases(mode).some((a) => a.alias === alias && a.hasSigningPub && a.hasExchangePub);
}

/**
 * Resolve the default caller alias for regular (non-agent) sessions in an
 * EXPLICIT proxy mode. Regular sessions have no agent to grant them a caller,
 * so they borrow this one.
 *
 * Semantics of the per-mode `defaultCaller{Local,Remote}` setting:
 *   - undefined  → not configured; fall back to the built-in "default" caller
 *                  when it is still enrolled (legacy / out-of-box behavior).
 *   - ""         → explicitly no default; returns undefined (no proxy access).
 *   - "<alias>"  → that caller, when still enrolled; otherwise undefined.
 */
function resolveDefaultCallerForMode(mode: "local" | "remote"): string | undefined {
  const settings = loadSettings();
  const field = mode === "remote" ? settings.defaultCallerRemote : settings.defaultCallerLocal;

  if (field !== undefined) {
    const alias = field || undefined; // "" ⇒ explicit no-default
    return alias && isCallerEnrolled(alias, mode) ? alias : undefined;
  }

  // Unconfigured: preserve legacy behavior — use the built-in "default" caller
  // if it exists, otherwise no default.
  return isCallerEnrolled("default", mode) ? "default" : undefined;
}

/**
 * Resolve the default caller alias for the ACTIVE proxy mode. Used when starting
 * a regular (non-agent) session to give it a drawlatch identity. Returns
 * undefined when no default is configured — the session then gets no proxy tools.
 */
export function resolveDefaultCaller(): string | undefined {
  const { proxyMode } = loadSettings();
  return resolveDefaultCallerForMode(proxyMode === "remote" ? "remote" : "local");
}

/**
 * Set (or clear) the default caller for regular sessions in a mode
 * (default: active mode). Pass `null`/empty to explicitly clear the default so
 * regular sessions have no proxy access. Throws when a non-empty alias is not
 * an enrolled caller in the target mode.
 */
export function setDefaultCaller(alias: string | null, overrideMode?: "local" | "remote"): void {
  const settings = loadSettingsForWrite();
  const mode = overrideMode ?? (settings.proxyMode === "remote" ? "remote" : "local");

  const value = alias || ""; // null/empty ⇒ explicit no-default
  if (value && !isCallerEnrolled(value, mode)) {
    throw new Error(`No enrolled caller "${value}" in ${mode} mode`);
  }

  if (mode === "remote") {
    settings.defaultCallerRemote = value;
  } else {
    settings.defaultCallerLocal = value;
  }
  saveSettings(settings);
  log.info(`Default caller for ${mode} mode set to ${value ? `"${value}"` : "(none)"}`);
}

/**
 * Fingerprint of an enrolled caller, recomputed from its stored public keys.
 * Uses drawlatch's exact fingerprint algorithm so it matches what was shown at
 * import time. Returns null if the keys are missing or unparseable.
 */
function getCallerFingerprint(alias: string, mode: "local" | "remote"): string | null {
  try {
    const callerDir = callerKeysDir(getMcpConfigDirForMode(mode), alias);
    const signing = readFileSync(join(callerDir, "signing.pub.pem"), "utf-8");
    const exchange = readFileSync(join(callerDir, "exchange.pub.pem"), "utf-8");
    return fingerprint(deserializePublicKeys({ signing, exchange }));
  } catch {
    return null;
  }
}

/**
 * List enrolled callers for a mode (default: the active mode), each enriched
 * with its fingerprint and the agents bound to it. Drives the Proxy Settings
 * management panel; `canDelete` is false whenever any agent references the
 * caller so the UI can block deletion of in-use credentials.
 */
export function listEnrolledCallers(overrideMode?: "local" | "remote"): EnrolledCaller[] {
  const { proxyMode } = loadSettings();
  const mode = overrideMode ?? (proxyMode === "remote" ? "remote" : "local");

  const aliases = discoverKeyAliases(mode).filter((a) => a.hasSigningPub && a.hasExchangePub);
  const agents = listAgents();
  const defaultAlias = resolveDefaultCallerForMode(mode);

  return aliases.map(({ alias }) => {
    const boundAgents = agents
      .filter((a) => resolveAgentKeyAliasForMode(a, mode) === alias)
      .map((a) => ({ alias: a.alias, name: a.name, ...(a.emoji ? { emoji: a.emoji } : {}), enabled: a.enabled !== false }));
    return {
      alias,
      mode,
      fingerprint: getCallerFingerprint(alias, mode),
      agents: boundAgents,
      canDelete: boundAgents.length === 0,
      isDefault: alias === defaultAlias,
    };
  });
}

/** Outcome of an enrolled-caller deletion attempt. */
export interface DeleteCallerResult {
  /** "deleted" | "in_use" | "not_found" */
  status: "deleted" | "in_use" | "not_found";
  /** Agents blocking deletion (only when status === "in_use"). */
  agents?: { alias: string; name: string }[];
}

/**
 * Delete an enrolled caller's key material for a mode (default: active mode).
 * Refuses when one or more agents are bound to it (deletion is gated on zero
 * associated agents). Removes {configDir}/keys/callers/{alias}/ on success.
 */
export function deleteEnrolledCaller(alias: string, overrideMode?: "local" | "remote"): DeleteCallerResult {
  const { proxyMode } = loadSettings();
  const mode = overrideMode ?? (proxyMode === "remote" ? "remote" : "local");

  let callerDir: string;
  try {
    callerDir = callerKeysDir(getMcpConfigDirForMode(mode), alias);
  } catch (error) {
    if (!(error instanceof InvalidCallerAliasError)) throw error;
    log.warn(`Refusing to delete caller ${JSON.stringify(alias)}: ${error.message}`);
    return { status: "not_found" };
  }
  if (!existsSync(callerDir)) {
    return { status: "not_found" };
  }

  const boundAgents = listAgents()
    .filter((a) => resolveAgentKeyAliasForMode(a, mode) === alias)
    .map((a) => ({ alias: a.alias, name: a.name }));
  if (boundAgents.length > 0) {
    return { status: "in_use", agents: boundAgents };
  }

  rmSync(callerDir, { recursive: true, force: true });

  // If this caller was the explicit default for the mode, clear the stale
  // reference so the setting doesn't point at a deleted caller. An unreadable
  // file is left alone (the fallback names no default, so nothing to clear).
  const settings = loadSettings();
  const defaultField = mode === "remote" ? settings.defaultCallerRemote : settings.defaultCallerLocal;
  if (defaultField === alias) {
    if (mode === "remote") settings.defaultCallerRemote = "";
    else settings.defaultCallerLocal = "";
    saveSettings(settings);
    log.info(`Cleared default caller for ${mode} mode (deleted caller "${alias}")`);
  }

  log.info(`Deleted enrolled caller "${alias}" (${mode} mode) at ${callerDir}`);
  return { status: "deleted" };
}

/** Thrown by {@link assertCallerAssignable}; routes map it to a 400. */
export class CallerNotAssignableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CallerNotAssignableError";
  }
}

/**
 * The agent ↔ caller binding decides which drawlatch identity, and so which
 * credentials, an agent's sessions run as. It is operator-only and lives in
 * the sealed grant store (caller-grants.ts), not agent.json: the agent tools
 * cannot set it, imports arrive without it, and the authenticated HTTP
 * `PUT /api/agents/:alias` (the agent's Overview page) is the one writer.
 *
 * This is that writer's check, for the active proxy mode. An incoming value is
 * accepted when it is `""` (clear), equals the agent's current binding
 * (so saving other fields still works after that caller's keys are gone), or
 * names a caller enrolled in this mode. Throws `CallerNotAssignableError`.
 */
export function assertCallerAssignable(agent: AgentConfig, incoming: unknown): asserts incoming is string {
  if (typeof incoming !== "string") {
    throw new CallerNotAssignableError("mcpKeyAlias must be a string");
  }
  if (incoming === "") return;
  const { proxyMode } = loadSettings();
  const mode = proxyMode === "remote" ? "remote" : "local";
  if (incoming === resolveAgentKeyAliasForMode(agent, mode)) return;
  if (!isCallerEnrolled(incoming, mode)) {
    throw new CallerNotAssignableError(`No enrolled caller "${incoming}" in ${mode} mode`);
  }
}

/** A copy of `config` with every caller-binding field removed. */
export function stripCallerBinding<T extends Partial<AgentConfig>>(config: T): T {
  const { mcpKeyAlias: _a, mcpKeyAliasLocal: _l, mcpKeyAliasRemote: _r, ...rest } = config;
  return rest as T;
}

/**
 * Update stale localMcpConfigDir / remoteMcpConfigDir references in
 * agent-settings.json that still point to legacy directory names.
 *
 * Covers both cases:
 *   - localMcpConfigDir  pointing to .drawlatch  → .drawlatch.local
 *   - remoteMcpConfigDir pointing to .drawlatch-remote → .drawlatch.remote
 *
 * Also clears the setting entirely when it matches the new default
 * (avoids a redundant override that would break if defaults change again).
 */
function migrateSettingsReferences(): void {
  // An unreadable file is left exactly as it is: the fallback has nothing to
  // migrate, and saving it would wipe the stored settings.
  if (readAgentSettings().state === "unreadable") return;
  const settings = loadSettings();
  let changed = false;

  // Fix local config dir reference
  if (settings.localMcpConfigDir === LEGACY_MCP_LOCAL_DIR) {
    settings.localMcpConfigDir = DEFAULT_MCP_LOCAL_DIR;
    changed = true;
    log.info(`Updated localMcpConfigDir setting: ${LEGACY_MCP_LOCAL_DIR} -> ${DEFAULT_MCP_LOCAL_DIR}`);
  }

  // Fix remote config dir reference
  if (settings.remoteMcpConfigDir === LEGACY_MCP_REMOTE_DIR) {
    settings.remoteMcpConfigDir = DEFAULT_MCP_REMOTE_DIR;
    changed = true;
    log.info(`Updated remoteMcpConfigDir setting: ${LEGACY_MCP_REMOTE_DIR} -> ${DEFAULT_MCP_REMOTE_DIR}`);
  }

  if (changed) {
    saveSettings(settings);
  }
}
