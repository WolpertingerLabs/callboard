/**
 * The operator's agent → drawlatch caller grants.
 *
 * Which caller an agent's sessions run as decides which credentials they can
 * reach, so the grant is the operator's alone to make. It used to live in each
 * agent's `agent.json`, a file the agent's own sessions may be able to write.
 * It now lives here, in `DATA_DIR/operator/caller-grants.json`, sealed with an
 * HMAC under `DATA_DIR/operator/seal.key`, and only the authenticated HTTP
 * route (`PUT /api/agents/:alias`), agent delete/import and the one-time
 * migration write it. No agent or chat tool imports this module
 * (caller-grants.test.ts checks that).
 *
 * Anything that fails to verify — a malformed file, a MAC that doesn't match,
 * a missing or changed key — reads as no grants at all, and is logged: a
 * forged or edited grant leaves the agent unbound rather than bound to what
 * the edit names. One MAC covers the whole file, so grants can't be moved
 * between agents or mixed in from an older copy.
 *
 * The key is read once per process and held: a key file that changes while
 * the daemon runs is treated as tampering. Limits (README → Agents): the key
 * is a file in the data directory, so a session that can read or replace
 * files under `DATA_DIR/operator/` can defeat the seal (a replaced key takes
 * effect at the next restart), and code running as the daemon's user can do
 * anything the daemon can. Keeping file tools out of that directory is a
 * separate guard.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync } from "fs";
import { join } from "path";
import { CALLER_ALIAS_REGEX } from "@wolpertingerlabs/drawlatch/remote/caller-bootstrap";
import { DATA_DIR } from "../utils/paths.js";
import { atomicWriteFileSync } from "../utils/atomic-write.js";
import { createLogger } from "../utils/logger.js";

const log = createLogger("caller-grants");

export type ProxyMode = "local" | "remote";

/** One agent's grant: a caller per proxy mode. */
export interface CallerGrant {
  local?: string;
  remote?: string;
  grantedAt: string;
}

export type CallerGrants = Record<string, CallerGrant>;

interface SealedFile {
  v: 1;
  grants: CallerGrants;
  mac: string;
}

const OPERATOR_DIR = join(DATA_DIR, "operator");
const GRANTS_FILE = join(OPERATOR_DIR, "caller-grants.json");
const KEY_FILE = join(OPERATOR_DIR, "seal.key");
const KEY_BYTES = 32;
const MAC_DOMAIN = "callboard-caller-grants\0v1\0";

/** Agent aliases as agent-file-service's `isValidAlias` (not imported: agent-file-service imports this module). */
const AGENT_ALIAS = /^[a-z0-9][a-z0-9_-]*$/;
const isAgentAlias = (v: string) => AGENT_ALIAS.test(v) && v.length >= 2 && v.length <= 64;

// ── Key ─────────────────────────────────────────────────────────────

/** The key this process verifies and seals with, once read or created. */
let pinnedKey: Buffer | null = null;

function readKeyFile(): Buffer | null {
  try {
    const bytes = readFileSync(KEY_FILE);
    return bytes.length === KEY_BYTES ? bytes : null;
  } catch {
    return null;
  }
}

/** The key to verify with: the pinned one, provided the file still holds it. */
function verifyingKey(): Buffer | null {
  const onDisk = readKeyFile();
  if (!onDisk) return null;
  if (!pinnedKey) pinnedKey = onDisk;
  return pinnedKey.equals(onDisk) ? pinnedKey : null;
}

// ── Sealing ─────────────────────────────────────────────────────────

/** JSON with object keys sorted at every level, so the MAC is order-independent. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

function macOf(key: Buffer, grants: CallerGrants): Buffer {
  return createHmac("sha256", key)
    .update(MAC_DOMAIN + canonicalJson(grants))
    .digest();
}

function isGrants(value: unknown): value is CallerGrants {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  for (const [alias, grant] of Object.entries(value)) {
    if (!isAgentAlias(alias) || !grant || typeof grant !== "object" || Array.isArray(grant)) return false;
    const { local, remote, grantedAt, ...rest } = grant as Record<string, unknown>;
    if (Object.keys(rest).length > 0 || typeof grantedAt !== "string") return false;
    for (const caller of [local, remote]) {
      if (caller !== undefined && (typeof caller !== "string" || !CALLER_ALIAS_REGEX.test(caller))) return false;
    }
  }
  return true;
}

/** Parse and verify; the reason it failed otherwise. */
function verify(raw: string, key: Buffer | null): CallerGrants | string {
  if (!key) return "the seal key is missing, malformed or changed";
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return "the file is not valid JSON";
  }
  const file = parsed as Partial<SealedFile> | null;
  if (!file || typeof file !== "object" || file.v !== 1 || !isGrants(file.grants) || typeof file.mac !== "string") {
    return "the file is malformed";
  }
  const expected = macOf(key, file.grants);
  const given = /^[0-9a-f]{64}$/.test(file.mac) ? Buffer.from(file.mac, "hex") : Buffer.alloc(0);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return "the seal does not match";
  // Rebuild from own properties only, so nothing the parse put on a prototype survives.
  const grants: CallerGrants = Object.create(null);
  for (const [alias, g] of Object.entries(file.grants)) {
    grants[alias] = { ...(g.local !== undefined && { local: g.local }), ...(g.remote !== undefined && { remote: g.remote }), grantedAt: g.grantedAt };
  }
  return grants;
}

// ── Reading ─────────────────────────────────────────────────────────

let cache: { stamp: string; grants: CallerGrants } | null = null;
let lastLoggedFailure: string | null = null;

function fileStamp(path: string): string {
  try {
    const s = statSync(path, { bigint: true });
    return `${s.ino}:${s.size}:${s.mtimeNs}`;
  } catch {
    return "absent";
  }
}

/** Whether either store file exists (the migration runs only when neither does). */
export function callerGrantStoreExists(): boolean {
  return existsSync(GRANTS_FILE) || existsSync(KEY_FILE);
}

/** Every verified grant; empty when there is no store or it fails to verify. */
function loadGrants(): { grants: CallerGrants; failure?: string } {
  const stamp = `${fileStamp(GRANTS_FILE)}|${fileStamp(KEY_FILE)}`;
  if (cache?.stamp === stamp) return { grants: cache.grants };
  if (!existsSync(GRANTS_FILE)) {
    cache = { stamp, grants: Object.create(null) };
    return { grants: cache.grants };
  }
  let raw: string;
  try {
    raw = readFileSync(GRANTS_FILE, "utf8");
  } catch (error) {
    return { grants: Object.create(null), failure: `the file could not be read (${(error as Error).message})` };
  }
  const result = verify(raw, verifyingKey());
  if (typeof result === "string") {
    if (lastLoggedFailure !== stamp) {
      lastLoggedFailure = stamp;
      log.error(
        `Ignoring every agent caller grant in ${GRANTS_FILE}: ${result}. Agents run with no caller until one is assigned on the agent's Overview page.`,
      );
    }
    cache = { stamp, grants: Object.create(null) };
    return { grants: cache.grants, failure: result };
  }
  cache = { stamp, grants: result };
  return { grants: result };
}

/** The caller the operator granted `agentAlias` in `mode`, if any. */
export function getCallerGrant(agentAlias: string, mode: ProxyMode): string | undefined {
  const { grants } = loadGrants();
  const grant = Object.hasOwn(grants, agentAlias) ? grants[agentAlias] : undefined;
  return mode === "remote" ? grant?.remote : grant?.local;
}

/** Every agent granted `caller` in `mode`. */
export function agentsGrantedCaller(caller: string, mode: ProxyMode): string[] {
  const { grants } = loadGrants();
  return Object.keys(grants).filter((alias) => (mode === "remote" ? grants[alias].remote : grants[alias].local) === caller);
}

// ── Writing (operator paths only) ───────────────────────────────────

function ensureOperatorDir(): void {
  mkdirSync(OPERATOR_DIR, { recursive: true, mode: 0o700 });
  chmodSync(OPERATOR_DIR, 0o700);
}

/** The key to seal with, creating (or restoring) the key file as needed. */
function sealingKey(): Buffer {
  ensureOperatorDir();
  const onDisk = readKeyFile();
  if (!pinnedKey) pinnedKey = onDisk ?? randomBytes(KEY_BYTES);
  if (!onDisk || !pinnedKey.equals(onDisk)) {
    if (onDisk || existsSync(KEY_FILE)) log.warn(`${KEY_FILE} did not hold this process's seal key — rewriting it`);
    atomicWriteFileSync(KEY_FILE, pinnedKey, { mode: 0o600 });
  }
  chmodSync(KEY_FILE, 0o600);
  return pinnedKey;
}

function writeGrants(grants: CallerGrants): void {
  const key = sealingKey();
  const sorted: CallerGrants = {};
  for (const alias of Object.keys(grants).sort()) sorted[alias] = grants[alias];
  const file: SealedFile = { v: 1, grants: sorted, mac: macOf(key, sorted).toString("hex") };
  atomicWriteFileSync(GRANTS_FILE, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
  chmodSync(GRANTS_FILE, 0o600);
  cache = null;
}

/** The current grants for a read-modify-write; a store that fails to verify starts over, empty. */
function grantsForUpdate(): CallerGrants {
  const { grants, failure } = loadGrants();
  if (failure) log.warn(`Caller grant store failed to verify (${failure}); rewriting it with only this change — reassign the other agents' callers`);
  return { ...grants };
}

/** Set (or with `caller` undefined, clear) `agentAlias`'s grant in `mode`. */
export function setCallerGrant(agentAlias: string, mode: ProxyMode, caller: string | undefined): void {
  if (!isAgentAlias(agentAlias)) throw new Error(`Invalid agent alias ${JSON.stringify(agentAlias)}`);
  if (caller !== undefined && !CALLER_ALIAS_REGEX.test(caller)) throw new Error(`Invalid caller alias ${JSON.stringify(caller)}`);
  const grants = grantsForUpdate();
  const { local, remote } = Object.hasOwn(grants, agentAlias) ? grants[agentAlias] : ({} as Partial<CallerGrant>);
  const next = { local, remote, [mode]: caller };
  if (next.local === undefined && next.remote === undefined) delete grants[agentAlias];
  else
    grants[agentAlias] = {
      ...(next.local !== undefined && { local: next.local }),
      ...(next.remote !== undefined && { remote: next.remote }),
      grantedAt: new Date().toISOString(),
    };
  writeGrants(grants);
  log.info(`Agent "${agentAlias}" caller for ${mode} mode set to ${caller ? `"${caller}"` : "(none)"}`);
}

/** Drop every grant for `agentAlias` (agent deleted, or replaced by an import). No-op without a store. */
export function removeCallerGrants(agentAlias: string): void {
  if (!existsSync(GRANTS_FILE)) return;
  const grants = grantsForUpdate();
  if (!Object.hasOwn(grants, agentAlias)) return;
  delete grants[agentAlias];
  writeGrants(grants);
  log.info(`Removed caller grants for agent "${agentAlias}"`);
}

/** Write the initial store from migrated bindings. Refuses when a store already exists. */
export function initCallerGrants(grants: CallerGrants): void {
  if (callerGrantStoreExists()) throw new Error("caller grant store already exists");
  for (const [alias, grant] of Object.entries(grants)) {
    if (!isAgentAlias(alias)) throw new Error(`Invalid agent alias ${JSON.stringify(alias)}`);
    for (const c of [grant.local, grant.remote])
      if (c !== undefined && !CALLER_ALIAS_REGEX.test(c)) throw new Error(`Invalid caller alias ${JSON.stringify(c)}`);
  }
  writeGrants(grants);
}

/** Test hook: forget the pinned key and cache, as a fresh process would. */
export function resetCallerGrantsForTesting(): void {
  pinnedKey = null;
  cache = null;
  lastLoggedFailure = null;
}
