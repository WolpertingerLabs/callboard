import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, rmSync, lstatSync, realpathSync } from "fs";
import type { Stats } from "fs";
import { dirname, join } from "path";
import { DATA_DIR, WORKSPACES_DIR } from "../utils/paths.js";
import { createLogger } from "../utils/logger.js";
import type { AgentConfig } from "shared";
import { removeCallerGrants } from "./caller-grants.js";

const log = createLogger("agent-file-service");

const AGENTS_DIR = join(DATA_DIR, "agents");

function ensureAgentsDir(): void {
  if (!existsSync(AGENTS_DIR)) {
    mkdirSync(AGENTS_DIR, { recursive: true });
  }
}

// Ensure directory exists on import
ensureAgentsDir();

/**
 * Thrown when an agent alias is malformed, or its directory is a symlink or
 * otherwise resolves outside the directory it must live in. Routes map it to a
 * 400; it never means "not found".
 */
export class InvalidAgentAliasError extends Error {
  constructor(message = "Invalid agent alias") {
    super(message);
    this.name = "InvalidAgentAliasError";
  }
}

/** Validate alias: lowercase alphanumeric, hyphens, underscores only */
export function isValidAlias(alias: unknown): alias is string {
  return typeof alias === "string" && /^[a-z0-9][a-z0-9_-]*$/.test(alias) && alias.length >= 2 && alias.length <= 64;
}

export function assertValidAlias(alias: unknown): asserts alias is string {
  if (!isValidAlias(alias)) throw new InvalidAgentAliasError();
}

/**
 * The one place an alias becomes a path. Every agent data and workspace path
 * is built here, so no caller can reach outside `root`:
 *
 * - the alias must pass `isValidAlias` (no separators, no `..`);
 * - if the child exists it must be a real directory entry, not a symlink;
 * - its resolved parent must be the resolved `root` (which also allows `root`
 *   itself to be a symlink, e.g. a relocated `CALLBOARD_WORKSPACES_DIR`).
 *
 * Throws `InvalidAgentAliasError` on any failure.
 */
function containedChild(root: string, alias: unknown): string {
  assertValidAlias(alias);
  const path = join(root, alias);
  let stat: Stats;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return path;
    throw error;
  }
  if (stat.isSymbolicLink()) {
    throw new InvalidAgentAliasError(`Agent path for "${alias}" is a symlink; refusing to follow it`);
  }
  if (dirname(realpathSync(path)) !== realpathSync(root)) {
    throw new InvalidAgentAliasError(`Agent path for "${alias}" resolves outside ${root}`);
  }
  return path;
}

/** Data directory for an agent (`~/.callboard/agents/{alias}`). Throws `InvalidAgentAliasError`. */
export function getAgentDataDir(alias: string): string {
  return containedChild(AGENTS_DIR, alias);
}

function configPath(alias: string): string {
  return join(getAgentDataDir(alias), "agent.json");
}

/** Run a read-only lookup, treating an invalid or uncontained alias as absent. */
function orAbsent<T>(alias: unknown, absent: T, fn: (alias: string) => T): T {
  if (!isValidAlias(alias)) return absent;
  try {
    return fn(alias);
  } catch (error) {
    if (error instanceof InvalidAgentAliasError) {
      log.warn(error.message);
      return absent;
    }
    throw error;
  }
}

export function agentExists(alias: string): boolean {
  return orAbsent(alias, false, (a) => existsSync(configPath(a)));
}

/**
 * The caller-binding fields agent.json used to carry. The binding now lives in
 * the operator's sealed grant store (caller-grants.ts); agent.json is never
 * read for it, and these fields are dropped on every read and write.
 * (agent-settings' `stripCallerBinding`, inlined: agent-settings imports this module.)
 */
const BINDING_FIELDS = ["mcpKeyAlias", "mcpKeyAliasLocal", "mcpKeyAliasRemote"] as const;

function withoutBinding(config: AgentConfig): AgentConfig {
  const copy = { ...config };
  for (const field of BINDING_FIELDS) delete copy[field];
  return copy;
}

/** Write (create or overwrite) an agent's config, without binding fields. Throws `InvalidAgentAliasError`. */
export function createAgent(config: AgentConfig): void {
  const dir = getAgentDataDir(config.alias);
  mkdirSync(dir, { recursive: true });
  writeFileSync(configPath(config.alias), JSON.stringify(withoutBinding(config), null, 2));
}

/**
 * The binding fields still present in an agent's raw agent.json, or undefined
 * when there are none. For the one-time migration to the grant store only.
 */
export function readLegacyBinding(alias: string): Pick<AgentConfig, "mcpKeyAlias" | "mcpKeyAliasLocal" | "mcpKeyAliasRemote"> | undefined {
  return orAbsent(alias, undefined, (a) => {
    const path = configPath(a);
    if (!existsSync(path)) return undefined;
    let raw: Record<string, unknown> | null;
    try {
      raw = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      return undefined;
    }
    if (!raw || typeof raw !== "object") return undefined;
    const binding: Record<string, string> = {};
    for (const field of BINDING_FIELDS) if (typeof raw[field] === "string") binding[field] = raw[field] as string;
    return Object.keys(binding).length > 0 ? binding : undefined;
  });
}

/**
 * Load an agent's config. Returns undefined for an invalid alias, a missing
 * agent, or a stored `agent.json` whose `alias` doesn't name its own directory
 * (everything downstream keys paths off `config.alias`, so a mismatched file
 * would redirect them).
 */
export function getAgent(alias: string): AgentConfig | undefined {
  return orAbsent<AgentConfig | undefined>(alias, undefined, (a) => {
    const path = configPath(a);
    if (!existsSync(path)) return undefined;
    const config = JSON.parse(readFileSync(path, "utf8")) as AgentConfig | null;
    if (config?.alias !== a) {
      log.warn(`Ignoring agent "${a}": its agent.json names alias ${JSON.stringify(config?.alias)}`);
      return undefined;
    }
    return withoutBinding(config);
  });
}

export function listAgents(): AgentConfig[] {
  ensureAgentsDir();
  const entries = readdirSync(AGENTS_DIR, { withFileTypes: true });
  const agents: AgentConfig[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    // One unreadable agent.json must not hide every other agent (or stop the
    // scheduler and event watcher, which start from this list).
    let config: AgentConfig | undefined;
    try {
      config = getAgent(entry.name);
    } catch (error) {
      log.warn(`Skipping agent "${entry.name}": could not read its agent.json: ${(error as Error).message}`);
      continue;
    }
    if (config) agents.push(config);
  }

  // Sort by creation time, newest first
  agents.sort((a, b) => b.createdAt - a.createdAt);
  return agents;
}

/**
 * Create a new agent: its config, its workspace directory, and whatever
 * `setup` adds (scaffold files, default cron jobs). All or nothing:
 *
 * - both the data and the workspace path are resolved through the alias guard
 *   before anything is written, so a refused path (e.g. a symlink already
 *   planted at the workspace path) leaves no half-made agent behind;
 * - if writing the config, creating the workspace or `setup` throws, the data
 *   dir is removed, and so is the workspace dir if this call created it.
 *
 * Throws `InvalidAgentAliasError` for a refused alias, or whatever failed.
 * Returns the workspace path.
 */
export function provisionAgent(config: AgentConfig, setup?: (workspacePath: string) => void): string {
  const dataDir = getAgentDataDir(config.alias);
  const workspacePath = getAgentWorkspacePath(config.alias);
  const dataDirExisted = existsSync(dataDir);
  const workspaceExisted = existsSync(workspacePath);
  // A new agent starts unbound, even if a grant outlived an earlier agent of
  // the same alias whose directory went away by other means.
  if (!dataDirExisted) removeCallerGrants(config.alias);
  try {
    createAgent(config);
    ensureAgentWorkspaceDir(config.alias);
    setup?.(workspacePath);
    return workspacePath;
  } catch (error) {
    try {
      if (dataDirExisted) rmSync(join(dataDir, "agent.json"), { force: true });
      else rmSync(dataDir, { recursive: true, force: true });
      if (!workspaceExisted) rmSync(workspacePath, { recursive: true, force: true });
    } catch (rollbackError) {
      log.error(`Could not roll back partial agent "${config.alias}": ${(rollbackError as Error).message}`);
    }
    throw error;
  }
}

/**
 * Delete an agent's data directory and its workspace directory, both resolved
 * through the alias guard before either is touched. Returns false when the
 * data directory doesn't exist. Throws `InvalidAgentAliasError`.
 */
export function deleteAgent(alias: string): boolean {
  const dir = getAgentDataDir(alias);
  const workspacePath = getAgentWorkspacePath(alias);
  if (!existsSync(dir)) return false;
  rmSync(dir, { recursive: true, force: true });
  removeCallerGrants(alias);
  if (existsSync(workspacePath)) {
    rmSync(workspacePath, { recursive: true, force: true });
  }
  return true;
}

/**
 * Resolve the workspace directory path for an agent (e.g.,
 * ~/.callboard/agent-workspaces/{alias}). Throws `InvalidAgentAliasError`.
 */
export function getAgentWorkspacePath(alias: string): string {
  return containedChild(WORKSPACES_DIR, alias);
}

/** Ensure the workspace directory exists and return its path. Throws `InvalidAgentAliasError`. */
export function ensureAgentWorkspaceDir(alias: string): string {
  const workspacePath = getAgentWorkspacePath(alias);
  if (!existsSync(workspacePath)) {
    mkdirSync(workspacePath, { recursive: true });
  }
  return workspacePath;
}
