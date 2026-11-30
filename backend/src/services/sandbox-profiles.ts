/**
 * Sandbox desktop profiles: the registry of recipes, their images' state, and
 * the explicit build. Like sandbox-image.ts this imports only node builtins,
 * the computer-use package, sandbox-image.ts and sandbox-build-context.ts, because `bin/callboard.js`
 * imports it for `callboard sandbox build --profile`, `profiles` and `rm`.
 *
 * **Recipes** are data (`packages/computer-use/src/remote/profile.ts`): the
 * package validates and compiles them; this file finds them, fetches and
 * verifies their downloads, runs the two builds and reads the images back.
 *
 * **Scope and identity.** Every profile lives in a scope: `global` (the
 * built-ins, shipped in the package's `docker/profiles/*.json`, and later any
 * profile every chat may use) or one owner's (`w<12 hex>`): a hash of a
 * `workspaceId`, or of a resolved folder path (as the deliverables key them),
 * never parsed back; see CLAUDE.md, "Workspace keying". Its **entry id** is
 * `<scope>/<name>` (`global/blender`); the id drives its image tag
 * (`callboard/computer-use-profile:blender`, or `…:<scope>-<name>`) and the
 * variant a session is opened with.
 *
 * **Which scopes a chat sees** ({@link scopesFor}): global, then its
 * workspace's, then its folder's — both owner scopes, as the deliverables
 * read both, so a chat that gains a workspace record keeps seeing what its
 * folder had. A name an earlier scope has is never shadowed by a later one.
 * **Where a chat's new profile goes** ({@link workspaceScopeKey}): an agent's
 * proposal is stored in its workspace's scope when it has one, else its
 * folder's (sandbox-profile-proposals.ts). Each stored scope is one
 * {@link ProfileSource} ({@link storeSource}), read from
 * `<data dir>/sandbox-desktop/profiles/<scope>/` (sandbox-profile-store.ts);
 * a profile a human promoted lives under `global/` there.
 *
 * **Builds are explicit** — `callboard sandbox build --profile <name>` or
 * Settings → Sandbox desktop — never implicit, and only a signed-in human may
 * start one.
 */
import { createHash, randomBytes } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { constants as fsConstants, createWriteStream, readFileSync, readdirSync } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rm, rmdir, stat, statfs, type FileHandle } from "node:fs/promises";
import { hostname } from "node:os";
import { request as httpsRequest } from "node:https";
import type { IncomingMessage } from "node:http";
import { BlockList, isIP } from "node:net";
import { isAbsolute, join, resolve } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  PROFILE_IMAGE_REPOSITORY,
  PROFILE_LABELS,
  PROFILE_SECURITY_FLOOR,
  PROTOCOL,
  SANDBOX_IMAGE_LABELS,
  SANDBOX_SECURITY_FLOOR,
  canonicalProfileRecipe,
  compileProfile,
  isProfileName,
  isProfileScopeKey,
  parseProfileRecipe,
  profileCompilerDigest,
  profileDownloadUrlProblem,
  profileEntryId,
  type ProfileBuildResources,
  profileImageBuildArgs,
  profileImageTag,
  profilePackagesBuildArgs,
  profilePackagesTag,
  profileRecipeDigest,
  profileSupportsArchitecture,
  type ProfileRecipe,
  type ProfileScopeKey,
} from "@wolpertingerlabs/computer-use";
import {
  DockerError,
  SANDBOX_IMAGE,
  buildSandboxImage,
  imageId,
  inspectSandboxImage,
  runDockerBuild,
  sandboxBuildContext,
  sandboxBuilderImage,
  sandboxContentDigest,
  type DockerRunner,
} from "./sandbox-image.js";
import { contextEntries, tarStream, type TarEntry, type TarStreamed } from "./sandbox-build-context.js";
import { ProfileStore, currentRecipe, getProfileStore } from "./sandbox-profile-store.js";
import { BUILTIN_PROFILE_DIGESTS } from "./sandbox-builtin-digests.generated.js";

export type { ProfileScopeKey };

/**
 * Where a profile's recipe comes from. `builtin`: shipped with Callboard.
 * `agent`: proposed by an agent and approved by a human
 * (sandbox-profile-store.ts); only the approved version is an entry.
 */
export type ProfileSourceKind = "builtin" | "agent";

/** A recipe the registry knows, validated, with its identity and the image it builds. */
export interface ProfileEntry {
  /** `<scope>/<name>`. */
  id: string;
  scope: ProfileScopeKey;
  recipe: ProfileRecipe;
  /** {@link profileRecipeDigest}: what a consent is bound to. */
  digest: string;
  source: ProfileSourceKind;
  /** `<repository>:<name>` (global) or `<repository>:<scope>-<name>`. */
  image: string;
  /** Agent-built profiles: the approved version this entry is. */
  version?: number;
  /**
   * Built-ins only: whether the file's recipe is exactly the one shipped
   * with this Callboard (its digest is pinned in source,
   * sandbox-builtin-digests.generated.ts). Only a pinned built-in is trusted
   * ({@link isTrustedBuiltin}); any other is treated like a store-backed
   * profile: reviewed and digest-pinned before a build, unverified until then.
   */
  pinned?: boolean;
  /** Built-ins that are not pinned: `unknown` (no shipped recipe has this name) or `modified` (another recipe than the shipped one). */
  builtinProblem?: "unknown" | "modified";
}

/**
 * A built-in that is exactly what this Callboard shipped: the one kind of
 * profile that builds with one click and no review. Not "a file in the
 * built-ins' directory": that directory is user-writable in a source
 * checkout or a user-level npm install, so location proves nothing.
 */
export function isTrustedBuiltin(entry: Pick<ProfileEntry, "source" | "pinned">): boolean {
  return entry.source === "builtin" && entry.pinned === true;
}

/** Which chat is asking: where its work lives. */
export interface ProfileChatScope {
  workspaceId?: string;
  folder?: string;
}
/** @deprecated The old name of {@link ProfileChatScope}. */
export type ProfileScope = ProfileChatScope;

/** A set of recipes in one scope. A later change adds one per workspace, from the data directory. */
export interface ProfileSource {
  kind: ProfileSourceKind;
  scope: ProfileScopeKey;
  list(): ProfileEntry[];
}

const scopeHash = (basis: string): ProfileScopeKey => `w${createHash("sha256").update(`callboard-profile-scope\0${basis}`).digest("hex").slice(0, 12)}`;
/** The scope of a folder: a hash of its resolved absolute path (as the deliverables key a folder). Undefined for a relative path. */
export function folderScopeKey(folder: string | undefined): ProfileScopeKey | undefined {
  return folder && isAbsolute(folder) ? scopeHash(`folder\0${resolve(folder)}`) : undefined;
}
/**
 * The scope a profile proposed in this chat is stored under: its
 * workspace's when it has a `workspaceId`, else its folder's. Undefined
 * with neither. One-way: never parsed back.
 */
export function workspaceScopeKey(chat: ProfileChatScope): ProfileScopeKey | undefined {
  return chat.workspaceId ? scopeHash(`workspace\0${chat.workspaceId}`) : folderScopeKey(chat.folder);
}
/**
 * The scopes a chat may use profiles from, in precedence order: global, then
 * its workspace's, then its folder's. Both, not one or the other, as the
 * deliverables read both (`forChat`): a chat that gains a workspace record
 * after its folder already had profiles keeps seeing them. A name taken by
 * an earlier scope is never shadowed by a later one.
 */
export function scopesFor(chat: ProfileChatScope): ProfileScopeKey[] {
  const scopes: ProfileScopeKey[] = ["global"];
  for (const key of [chat.workspaceId ? scopeHash(`workspace\0${chat.workspaceId}`) : undefined, folderScopeKey(chat.folder)])
    if (key && !scopes.includes(key)) scopes.push(key);
  return scopes;
}

/** The repository profile images are tagged in (`CALLBOARD_SANDBOX_PROFILE_REPOSITORY` overrides it, for tests). */
export function profileRepository(): string {
  return process.env.CALLBOARD_SANDBOX_PROFILE_REPOSITORY?.trim() || PROFILE_IMAGE_REPOSITORY;
}

/** The built-in recipes' directory: `docker/profiles` in the shipped package. */
export function builtinProfilesDir(context = sandboxBuildContext()): string {
  return join(context, "docker", "profiles");
}

const builtinMemo = new Map<string, { entries: ProfileEntry[]; errors: string[] }>();
/**
 * The built-in recipes (global scope), validated, each checked against the
 * digest pinned for its name ({@link BUILTIN_PROFILE_DIGESTS}). A file that
 * does not validate is left out and reported in `errors`; one that validates
 * but is not the shipped recipe (an unknown name, or an edited one) is kept,
 * unpinned, so Settings can show it — and it is never trusted
 * ({@link isTrustedBuiltin}).
 *
 * Read once per process (per directory and repository), not live: a file
 * dropped in or edited after the daemon started is not picked up until it
 * restarts, and then it is checked against the pins like any other.
 */
export function loadBuiltinProfiles(
  dir = builtinProfilesDir(),
  repository = profileRepository(),
  pins: Readonly<Record<string, string>> = BUILTIN_PROFILE_DIGESTS,
): { entries: ProfileEntry[]; errors: string[] } {
  const key = `${dir}|${repository}|${pins === BUILTIN_PROFILE_DIGESTS ? "shipped" : JSON.stringify(pins)}`;
  const memo = builtinMemo.get(key);
  if (memo) return memo;
  let files: string[];
  try {
    files = readdirSync(dir)
      .filter((file) => file.endsWith(".json"))
      .sort();
  } catch {
    return { entries: [], errors: [] };
  }
  const entries: ProfileEntry[] = [];
  const errors: string[] = [];
  for (const file of files) {
    try {
      const recipe = parseProfileRecipe(readFileSync(join(dir, file), "utf8"));
      if (`${recipe.name}.json` !== file) throw new Error(`the file must be named ${recipe.name}.json`);
      const entry = makeEntry(recipe, "global", "builtin", repository);
      const pin = Object.hasOwn(pins, recipe.name) ? pins[recipe.name] : undefined;
      entries.push(pin === entry.digest ? { ...entry, pinned: true } : { ...entry, pinned: false, builtinProblem: pin === undefined ? "unknown" : "modified" });
    } catch (error) {
      errors.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const result = { entries, errors };
  builtinMemo.set(key, result);
  return result;
}
/** The canonical recipe of an entry: exactly what builds and what its digest covers (for `callboard sandbox build --show-recipe`). */
export function profileRecipeText(entry: ProfileEntry): string {
  return canonicalProfileRecipe(entry.recipe);
}
/** Tests: forget the built-ins read so far. */
export function reloadBuiltinProfilesForTest(): void {
  builtinMemo.clear();
}

export function makeEntry(recipe: ProfileRecipe, scope: ProfileScopeKey, source: ProfileSourceKind, repository = profileRepository()): ProfileEntry {
  return {
    id: profileEntryId(scope, recipe.name),
    scope,
    recipe,
    digest: profileRecipeDigest(recipe),
    source,
    image: profileImageTag(recipe.name, scope, repository),
  };
}

let builtinDirForTest: string | undefined;
/** Tests: read the built-ins from another directory (the pins still apply: a test directory grants no trust). */
export function setBuiltinProfilesDirForTest(dir?: string): void {
  builtinDirForTest = dir;
}
export const builtinSource = (dir?: string): ProfileSource => ({
  kind: "builtin",
  scope: "global",
  list: () => loadBuiltinProfiles(dir ?? builtinDirForTest).entries,
});
/**
 * One scope's agent-built profiles: each one's approved version, if it has
 * one. A stored draft is never an entry, so it can be neither built nor
 * started until a human approves it.
 */
export function storeSource(scope: ProfileScopeKey, store: ProfileStore = getProfileStore(), repository = profileRepository()): ProfileSource {
  return {
    kind: "agent",
    scope,
    list: () =>
      store.list(scope).flatMap((profile) => {
        const current = currentRecipe(profile);
        return current ? [{ ...makeEntry(current.recipe, scope, "agent", repository), version: current.version.version }] : [];
      }),
  };
}
/**
 * Every source this Callboard has: the built-ins, then each stored scope's
 * agent-built profiles. The built-ins come first, so a built-in name is
 * never shadowed by a promoted profile (promotion refuses one anyway).
 */
export const defaultSources = (store: ProfileStore = getProfileStore()): ProfileSource[] => [
  builtinSource(),
  ...[...new Set<ProfileScopeKey>(["global", ...store.scopes()])].map((scope) => storeSource(scope, store)),
];

/**
 * Every profile a chat may use: the global scope's, then its own workspace's,
 * a name taken by an earlier scope never shadowed by a later one.
 */
export function listProfiles(chat: ProfileChatScope = {}, sources: readonly ProfileSource[] = defaultSources()): ProfileEntry[] {
  const visible = new Set<string>(scopesFor(chat));
  const order = scopesFor(chat);
  const seen = new Set<string>();
  const out: ProfileEntry[] = [];
  for (const scope of order)
    for (const source of sources) {
      if (source.scope !== scope || !visible.has(scope)) continue;
      for (const entry of source.list()) {
        if (seen.has(entry.recipe.name)) continue;
        seen.add(entry.recipe.name);
        out.push(entry);
      }
    }
  return out;
}
/** Every profile in every scope this Callboard knows: for the operator (Settings, the CLI). */
export function listAllProfiles(sources: readonly ProfileSource[] = defaultSources()): ProfileEntry[] {
  return sources.flatMap((source) => source.list());
}

/** A profile by name, as a chat sees it. */
export function resolveProfile(name: string, chat: ProfileChatScope = {}, sources?: readonly ProfileSource[]): ProfileEntry | undefined {
  if (!isProfileName(name)) return undefined;
  return listProfiles(chat, sources).find((entry) => entry.recipe.name === name);
}
/** A profile by entry id (`global/blender`), whatever the chat: for the operator. */
export function resolveProfileId(id: string, sources: readonly ProfileSource[] = defaultSources()): ProfileEntry | undefined {
  return listAllProfiles(sources).find((entry) => entry.id === id);
}
/** An entry id from a request's `profile` and optional `scope` (default global). Undefined if either is malformed. */
export function entryIdOf(profile: unknown, scope: unknown = "global"): string | undefined {
  if (!isProfileName(profile) || !isProfileScopeKey(scope)) return undefined;
  return profileEntryId(scope, profile);
}

/**
 * What `docker image inspect` says about a profile image, judged against the
 * recipe, the compiler and the current base:
 * - `missing`: not built.
 * - `current`: built from this recipe, by this compiler, on the current base content.
 * - `outdated`: the base's content or the compiler changed since (`outdatedBy`).
 *   It still starts, but it runs the driver host and epilogue of the build it
 *   came from: rebuild it to pick up their fixes. Building the base (`callboard
 *   sandbox build`) from new files makes every profile out of date.
 * - `rebuild-required`: built from another recipe. Refused: a human consents
 *   to a recipe, and this image is not it.
 * - `unlabelled`: not labelled as this profile's image (not built by Callboard,
 *   or for another scope). Refused.
 * - `insecure`: below the base's or the profile compiler's security floor. Refused.
 * - `incompatible`: another protocol major. Refused.
 */
export type ProfileImageState = "missing" | "current" | "outdated" | "rebuild-required" | "unlabelled" | "insecure" | "incompatible";
/**
 * Set only by {@link relabelProfileImage}, the promote route's relabel of the
 * exact image a human tested: `<from scope>/<name>@v<version>`. It lives on
 * the image, in Docker, not in the data directory, so a hand-written store
 * file cannot fake it.
 */
export const PROFILE_PROMOTED_LABEL = "dev.callboard.computer-use.profile.promoted";

export interface ProfileImageInfo {
  /** The image's promotion label ({@link PROFILE_PROMOTED_LABEL}), when it was promoted by Callboard. */
  promoted?: string;
  state: ProfileImageState;
  outdatedBy?: ("base" | "compiler")[];
  detail?: string;
  id?: string;
  builtAt?: string;
  sizeBytes?: number;
  /** The recipe digest it was built from (its label). */
  recipe?: string;
}
/** States a session may start from. */
export const STARTABLE_PROFILE_STATES: readonly ProfileImageState[] = ["current", "outdated"];

/** The current base, to judge profile images by: the content digest a current base carries (and, for information, its image ID). */
export interface BaseIdentity {
  imageId?: string;
  content?: string;
}
export async function currentBase(docker: DockerRunner, image = SANDBOX_IMAGE, signal?: AbortSignal): Promise<BaseIdentity> {
  let content: string | undefined;
  try {
    content = sandboxContentDigest();
  } catch {
    content = undefined;
  }
  return { imageId: await imageId(docker, image, signal).catch(() => undefined), ...(content ? { content } : {}) };
}

/**
 * Read a profile image's labels and judge it ({@link ProfileImageState}).
 * Staleness compares the base's *content* digest and the security floors,
 * not the base's image ID: a base rebuilt from identical files (a new ID)
 * changes nothing a profile depends on, and must not flag every profile.
 */
export async function inspectProfileImage(docker: DockerRunner, entry: ProfileEntry, base: BaseIdentity, signal?: AbortSignal): Promise<ProfileImageInfo> {
  let raw: string;
  try {
    raw = await docker(["image", "inspect", "--format", "{{json .Config.Labels}}\t{{.Id}}\t{{.Created}}\t{{.Size}}", entry.image], {
      signal,
      timeoutMs: 15_000,
    });
  } catch (error) {
    if (error instanceof DockerError && error.reason === "failed" && /no such image|not found/i.test(error.stderr)) return { state: "missing" };
    throw error;
  }
  const [labelsJson = "null", id, created, size] = raw.trim().split("\t");
  let labels: Record<string, string> = {};
  try {
    labels = (JSON.parse(labelsJson) as Record<string, string> | null) ?? {};
  } catch {
    labels = {};
  }
  const recipe = labels[PROFILE_LABELS.recipe];
  const meta = {
    ...(id && /^sha256:[0-9a-f]{64}$/.test(id) ? { id } : {}),
    ...(created ? { builtAt: created } : {}),
    ...(size && /^\d+$/.test(size) ? { sizeBytes: Number(size) } : {}),
    ...(recipe ? { recipe } : {}),
    ...(/^(global|w[0-9a-f]{12})\/[a-z0-9-]{2,32}@v\d{1,6}$/.test(labels[PROFILE_PROMOTED_LABEL] ?? "") ? { promoted: labels[PROFILE_PROMOTED_LABEL] } : {}),
  };
  const protocol = labels[SANDBOX_IMAGE_LABELS.protocol];
  if (typeof protocol !== "string" || !/^\d+\.\d+$/.test(protocol) || Number(protocol.split(".")[0]) !== PROTOCOL.major)
    return { state: "incompatible", detail: `It speaks protocol ${protocol ?? "(unlabelled)"}; rebuild it.`, ...meta };
  // Images from before scope labels exist only in the global scope.
  const scope = labels[PROFILE_LABELS.scope] ?? "global";
  if (labels[PROFILE_LABELS.name] !== entry.recipe.name || scope !== entry.scope)
    return { state: "unlabelled", detail: "It is not labelled as this profile's image (not built by Callboard for this profile); rebuild it.", ...meta };
  const floor = (key: string) => (/^\d{1,6}$/.test(labels[key] ?? "") ? Number(labels[key]) : undefined);
  const baseFloor = floor(SANDBOX_IMAGE_LABELS.securityFloor);
  const profileFloor = floor(PROFILE_LABELS.floor);
  if (baseFloor === undefined || baseFloor < SANDBOX_SECURITY_FLOOR || profileFloor === undefined || profileFloor < PROFILE_SECURITY_FLOOR)
    return {
      state: "insecure",
      detail: `It has a known security issue (security level ${baseFloor ?? "unlabelled"}/${profileFloor ?? "unlabelled"}, at least ${SANDBOX_SECURITY_FLOOR}/${PROFILE_SECURITY_FLOOR} required); rebuild it.`,
      ...meta,
    };
  if (recipe !== entry.digest)
    return {
      state: "rebuild-required",
      detail: "It was built from another version of this recipe, so it cannot start for a consent to the current one; rebuild it.",
      ...meta,
    };
  const outdatedBy: ("base" | "compiler")[] = [];
  if (!base.content || labels[PROFILE_LABELS.baseContent] !== base.content) outdatedBy.push("base");
  if (labels[PROFILE_LABELS.compiler] !== profileCompilerDigest()) outdatedBy.push("compiler");
  if (outdatedBy.length)
    return {
      state: "outdated",
      outdatedBy,
      detail: `Built on ${outdatedBy.includes("base") ? "an older base image" : ""}${outdatedBy.length === 2 ? " and " : ""}${outdatedBy.includes("compiler") ? "an older profile compiler" : ""}: it still starts, but it runs the driver host and hardening of the build it came from. Rebuild it to pick up their fixes.`,
      ...meta,
    };
  return { state: "current", ...meta };
}

/** The Docker daemon's architecture (`amd64`, `arm64`, …), what a profile builds for. */
export async function hostArchitecture(docker: DockerRunner, signal?: AbortSignal): Promise<string> {
  return (await docker(["version", "--format", "{{.Server.Arch}}"], { signal, timeoutMs: 10_000 })).trim();
}
export function architectureProblem(entry: ProfileEntry, arch: string | undefined): string | undefined {
  if (!arch || profileSupportsArchitecture(entry.recipe, arch)) return undefined;
  return `Profile ${entry.recipe.name} builds only on ${entry.recipe.architectures.join(", ")}, and this Docker host is ${arch}.`;
}

// ── Downloads ───────────────────────────────────────────────────────────

/** A read size for hashing and streaming downloads. */
const READ_CHUNK = 1024 * 1024;

/** Per file. A profile's downloads together get {@link DOWNLOAD_TOTAL_LIMIT}. */
export const DOWNLOAD_FILE_LIMIT = 4 * 1024 ** 3;
export const DOWNLOAD_TOTAL_LIMIT = 8 * 1024 ** 3;
/** Redirects followed per download, each one checked as a fresh URL. */
export const DOWNLOAD_MAX_REDIRECTS = 5;

/**
 * Addresses a download may never connect to, whatever name resolved to them:
 * this machine, private and link-local networks, carrier-grade NAT, the
 * documentation, benchmarking and multicast ranges, and the IPv6 forms that
 * embed or tunnel an IPv4 address.
 */
const BLOCKED = (() => {
  const list = new BlockList();
  for (const [net, prefix] of [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.0.0.0", 24],
    ["192.0.2.0", 24],
    ["192.88.99.0", 24],
    ["192.168.0.0", 16],
    ["198.18.0.0", 15],
    ["198.51.100.0", 24],
    ["203.0.113.0", 24],
    ["224.0.0.0", 4],
    ["240.0.0.0", 4],
  ] as const)
    list.addSubnet(net, prefix, "ipv4");
  for (const [net, prefix] of [
    // IPv4-compatible (::a.b.c.d, deprecated), :: and ::1 among them.
    ["::", 96],
    // IPv4-translated (RFC 2765, ::ffff:0:a.b.c.d).
    ["::ffff:0:0:0", 96],
    // (No ::ffff:0:0/96 rule: BlockList matches every IPv4 address against it. A mapped address is judged as its IPv4 below.)
    ["64:ff9b::", 96],
    ["64:ff9b:1::", 48],
    ["100::", 64],
    ["2001::", 23],
    ["2001:db8::", 32],
    ["2002::", 16],
    ["fc00::", 7],
    ["fe80::", 10],
    ["fec0::", 10],
    ["ff00::", 8],
  ] as const)
    list.addSubnet(net, prefix, "ipv6");
  return list;
})();
const BLOCKED_MAPPED = (() => {
  const list = new BlockList();
  list.addSubnet("::ffff:0:0", 96, "ipv6");
  return list;
})();
/** Why a download may not connect to `address`, or undefined. */
export function addressProblem(address: string): string | undefined {
  const family = isIP(address);
  if (family === 0) return "is not an IP address";
  // IPv4-mapped (::ffff:0:0/96) is refused outright: no download needs it. It has a list of its
  // own, checked for IPv6 literals only: BLOCKED would match every IPv4 address against that range.
  if (family === 6 && BLOCKED_MAPPED.check(address, "ipv6")) return "is an IPv4-mapped IPv6 address";
  return BLOCKED.check(address, family === 4 ? "ipv4" : "ipv6") ? "is a loopback, private, link-local or reserved address" : undefined;
}

export interface FetchOptions {
  dataDir: string;
  signal?: AbortSignal;
  log?: (line: string) => void;
  /** Resolve a host name to all its addresses (default: the system resolver). */
  lookup?: (hostname: string) => Promise<{ address: string; family: number }[]>;
  /** Extra CA certificates to trust (tests). */
  ca?: string | Buffer;
  /** Whether a download may connect to `address` for `url` (default: {@link addressProblem} finds nothing). Tests only. */
  addressAllowed?: (address: string, url: URL) => boolean;
}

/**
 * A cached download, opened without following a symlink and without blocking
 * (a FIFO planted in the cache would otherwise hang the open, or the read),
 * then refused unless it is a regular file, before a byte is read. Undefined
 * if there is no such file.
 */
async function openCached(file: string, url: string): Promise<{ handle: FileHandle; size: number } | undefined> {
  let handle: FileHandle;
  try {
    handle = await open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    throw new Error(
      code === "ELOOP"
        ? `Download refused: the cached copy of ${url} is a symlink. Nothing was built.`
        : `Download refused: the cached copy of ${url} cannot be read (${code ?? String(error)}). Nothing was built.`,
    );
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error(`Download refused: the cached copy of ${url} is not a regular file. Nothing was built.`);
    if (stat.size > DOWNLOAD_FILE_LIMIT) throw new Error(`Download refused: ${url} is larger than ${DOWNLOAD_FILE_LIMIT / 1024 ** 3} GiB`);
    return { handle, size: stat.size };
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}
/** A SHA-256 of exactly the first `size` bytes behind `handle` (fewer: undefined). */
async function sha256Handle(handle: FileHandle, size: number): Promise<string | undefined> {
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK, Math.max(size, 1)));
  for (let position = 0; position < size; ) {
    const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, size - position), position);
    if (bytesRead === 0) return undefined;
    hash.update(chunk.subarray(0, bytesRead));
    position += bytesRead;
  }
  return hash.digest("hex");
}

/**
 * One https GET to an address checked beforehand: the request connects to
 * exactly that address (its `lookup` answers with it), so a name cannot
 * resolve to something else between the check and the connection. TLS still
 * verifies the certificate for the URL's host name.
 */
function getPinned(url: URL, address: string, family: number, options: FetchOptions): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const request = httpsRequest(
      {
        protocol: "https:",
        hostname: url.hostname,
        port: url.port || 443,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        servername: url.hostname,
        headers: { "user-agent": "callboard-sandbox-profile-build", accept: "*/*" },
        ...(options.ca ? { ca: options.ca } : {}),
        signal: options.signal,
        timeout: 60_000,
        lookup: ((_hostname: string, opts: { all?: boolean }, callback: (...args: unknown[]) => void) =>
          opts?.all ? callback(null, [{ address, family }]) : callback(null, address, family)) as never,
      },
      resolve,
    );
    request.on("timeout", () => request.destroy(new Error("the server stopped answering")));
    request.on("error", reject);
    request.end();
  });
}

/**
 * A recipe download, verified: from the cache (`<dataDir>/sandbox-desktop/profile-downloads/<sha256>`,
 * re-hashed before every use), else fetched and kept only if its SHA-256
 * matches. Never unpacked here: that happens inside the build, as the desktop user.
 *
 * The host does the fetch, so it is guarded against being pointed at this
 * machine or its network (SSRF): redirects are followed by hand, at most
 * {@link DOWNLOAD_MAX_REDIRECTS}, and every hop must pass the recipe's own URL
 * rules (https, a public host name); every hop's name is resolved here, every
 * address it resolves to must be public ({@link addressProblem}), and the
 * connection is pinned to the checked address.
 */
export async function fetchVerified(download: { url: string; sha256: string }, options: FetchOptions): Promise<string> {
  const dir = join(options.dataDir, "sandbox-desktop", "profile-downloads");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, download.sha256);
  const cached = await openCached(file, download.url);
  if (cached) {
    let digest: string | undefined;
    try {
      digest = await sha256Handle(cached.handle, cached.size);
    } finally {
      await cached.handle.close().catch(() => {});
    }
    if (digest === download.sha256) {
      options.log?.(`Using the cached ${download.url}\n`);
      return file;
    }
    await rm(file, { force: true });
  }
  options.log?.(`Downloading ${download.url} …\n`);
  const lookup = options.lookup ?? ((hostname: string) => dnsLookup(hostname, { all: true, verbatim: true }));
  const allowed = options.addressAllowed ?? ((address: string) => !addressProblem(address));
  let url = new URL(download.url);
  let response: IncomingMessage | undefined;
  for (let hop = 0; ; hop++) {
    const problem = profileDownloadUrlProblem(url.href);
    if (problem) throw new Error(`Download refused: ${hop ? "it redirected to a URL that" : "the URL"} ${problem}. Nothing was built.`);
    let addresses: { address: string; family: number }[];
    try {
      addresses = await lookup(url.hostname);
    } catch {
      throw new Error(`Download failed: ${url.hostname} does not resolve`);
    }
    if (!addresses.length) throw new Error(`Download failed: ${url.hostname} does not resolve`);
    // Every address, not just the one used: a name that also points inward is refused outright.
    if (addresses.some((a) => !allowed(a.address, url)))
      throw new Error(`Download refused: ${url.hostname} resolves to a loopback, private, link-local or reserved address. Nothing was built.`);
    const [{ address, family }] = addresses as [{ address: string; family: number }];
    const res = await getPinned(url, address, family, options);
    const status = res.statusCode ?? 0;
    if (status >= 300 && status < 400 && res.headers.location) {
      res.resume();
      if (hop >= DOWNLOAD_MAX_REDIRECTS) throw new Error(`Download refused: more than ${DOWNLOAD_MAX_REDIRECTS} redirects`);
      try {
        url = new URL(res.headers.location, url);
      } catch {
        throw new Error("Download refused: it redirected to an unparseable URL");
      }
      continue;
    }
    if (status !== 200) {
      res.resume();
      throw new Error(`Download failed: ${url.hostname} answered ${status}`);
    }
    response = res;
    break;
  }
  const declared = Number(response.headers["content-length"] ?? "0");
  if (declared > DOWNLOAD_FILE_LIMIT) {
    response.destroy();
    throw new Error(`Download refused: ${download.url} is larger than ${DOWNLOAD_FILE_LIMIT / 1024 ** 3} GiB`);
  }
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.part`;
  const hash = createHash("sha256");
  let bytes = 0;
  let reported = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > DOWNLOAD_FILE_LIMIT) return callback(new Error(`Download refused: ${download.url} is larger than ${DOWNLOAD_FILE_LIMIT / 1024 ** 3} GiB`));
      if (bytes - reported >= 50 * 1024 * 1024) {
        reported = bytes;
        options.log?.(`  ${Math.round(bytes / 1024 / 1024)} MiB\n`);
      }
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  try {
    await pipeline(response, meter, createWriteStream(temp, { mode: 0o600 }), { signal: options.signal });
    // Never the digest that arrived: a build log must not become an oracle for what a URL serves.
    if (hash.digest("hex") !== download.sha256) throw new Error(`Download refused: ${download.url} failed its checksum (sha256 mismatch). Nothing was built.`);
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
  options.log?.(`  verified, ${Math.round(bytes / 1024 / 1024)} MiB\n`);
  return file;
}

// ── Building ────────────────────────────────────────────────────────────

/**
 * A verified download as a build-context entry (`downloads/<index>`), read
 * once through one descriptor and hashed as it is sent. The file is opened
 * without following a symlink and must be a regular file within
 * {@link DOWNLOAD_FILE_LIMIT}; exactly the size it had when it was opened is
 * sent. Its last chunk is held back until the whole file has hashed to the
 * approved SHA-256: if it does not (it was changed after it was verified),
 * the entry fails unfinished, so the archive, and the build, fail with it.
 * Nothing Docker reads is ever a path someone else could rewrite.
 *
 * The descriptor is closed when the body finishes or fails; `close` closes it
 * if the body never ran.
 */
export async function verifiedDownloadEntry(
  file: string,
  download: { index: number; url: string; sha256: string },
): Promise<TarStreamed & { close: () => Promise<void> }> {
  const opened = await openCached(file, download.url).catch((error: Error) => {
    throw new Error(error.message.replace("the cached copy", "the verified copy"));
  });
  if (!opened) throw new Error(`Download refused: the verified copy of ${download.url} is gone. Nothing was built.`);
  const { handle, size } = opened;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await handle.close().catch(() => {});
  };
  const changed = () => new Error(`Download refused: ${download.url} changed after it was verified (sha256 mismatch). Nothing was built.`);
  async function* body(): AsyncGenerator<Buffer> {
    try {
      const hash = createHash("sha256");
      let position = 0;
      let held: Buffer | undefined;
      while (position < size) {
        const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK, size - position));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
        if (bytesRead === 0) throw changed();
        const read = bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead);
        hash.update(read);
        position += bytesRead;
        if (held) yield held;
        held = read;
      }
      if (hash.digest("hex") !== download.sha256) throw changed();
      if (held) yield held;
    } finally {
      await close();
    }
  }
  return { name: `downloads/${download.index}`, size, body: body(), close };
}

/** The whole of one profile build: downloads, both builds, everything (DS-05 / M-23). Each in-build step has its own, shorter deadline too. */
export const PROFILE_BUILD_DEADLINE_MS = 2 * 60 * 60 * 1000;
/** Free space a profile build needs on the Docker daemon's disk before it starts, when that disk is this machine's. */
export const PROFILE_BUILD_MIN_FREE_BYTES = 10 * 1024 ** 3;
/** Free space below which a running profile build is stopped, when Docker's disk is this machine's. */
export const PROFILE_BUILD_MIN_FREE_DURING_BYTES = 2 * 1024 ** 3;

/**
 * Why the Docker daemon's disk is too full for a profile build, or undefined.
 * Only when the daemon runs on this machine (its name is this host's) and its
 * data root can be `statfs`ed from here; for any other daemon (remote, Docker
 * Desktop's VM) this cannot see its disk, and says nothing.
 */
export async function dockerDiskProblem(docker: DockerRunner, minFreeBytes = PROFILE_BUILD_MIN_FREE_BYTES, signal?: AbortSignal): Promise<string | undefined> {
  const root = await localDockerRoot(docker, signal);
  const free = root ? await freeBytes(root) : undefined;
  if (!root || free === undefined || free >= minFreeBytes) return undefined;
  return `Docker's disk (${root}) has ${gib(free)} free; a profile build needs at least ${gib(minFreeBytes)}. Nothing was built.`;
}
const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
/** The Docker daemon's data root, when the daemon is this machine's (its name is this host's); else undefined. */
async function localDockerRoot(docker: DockerRunner, signal?: AbortSignal): Promise<string | undefined> {
  try {
    const [root, name] = (await docker(["info", "--format", "{{.DockerRootDir}}\t{{.Name}}"], { signal, timeoutMs: 15_000 })).trim().split("\t");
    return root && isAbsolute(root) && name === hostname() ? root : undefined;
  } catch {
    return undefined;
  }
}
async function freeBytes(path: string): Promise<number | undefined> {
  const fs = await statfs(path).catch(() => undefined);
  return fs ? fs.bavail * fs.bsize : undefined;
}

/**
 * What a failed legacy-builder build (`docker build` without BuildKit) left
 * behind, and its removal. The candidates come from Docker, not from the
 * build's output (which the recipe's own steps write to):
 *
 * 1. {@link begin} lists every image ID, dangling ones included;
 * 2. {@link removeCreated} lists them again: only IDs new since then count;
 * 3. of those, only one that is untagged and whose parent chain ends at one
 *    of the images the build started `FROM` (passing, after a cache hit,
 *    through layers that were already there; those are never candidates).
 *
 * The output's ` ---> <id>` lines only narrow that further (an ID must also
 * have been printed); a forged line can never add an image. Removal is
 * newest-first with `--no-prune` and never `-f`, so a parent, a tagged image
 * or anything in use (a container, a child) is left alone.
 *
 * Under BuildKit this is a no-op: it commits nothing outside its own build
 * cache (which `docker builder prune` manages) and prints no IDs. A narrow
 * race remains between two legacy builds on one daemon: a layer this removes
 * may have just been taken as a cache hit by another build that has not yet
 * started a container on it, which then fails (nothing is corrupted).
 */
export function buildLeftovers(docker: DockerRunner) {
  const printed = new Set<string>();
  let before: Set<string> | undefined;
  let pending = "";
  const list = async (signal?: AbortSignal) =>
    new Set(
      (await docker(["images", "-aq", "--no-trunc"], { signal, timeoutMs: 60_000 }))
        .split("\n")
        .map((line) => line.trim().replace(/^sha256:/, ""))
        .filter((id) => /^[0-9a-f]{64}$/.test(id)),
    );
  return {
    /** Note every image there now. Without it, nothing is ever removed. */
    async begin(signal?: AbortSignal): Promise<void> {
      before = await list(signal);
    },
    onOutput(text: string): void {
      const lines = (pending + text).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        const match = /^ ---> (?:sha256:)?([0-9a-f]{12,64})\s*$/.exec(line);
        if (match) printed.add(match[1]!);
      }
    },
    /**
     * Remove the leftovers of a build that started `FROM` the images `roots`
     * (IDs). Never throws; returns how many were removed.
     */
    async removeCreated(roots: readonly string[]): Promise<number> {
      if (!before) return 0;
      const rootIds = new Set(roots.map((id) => id.replace(/^sha256:/, "")));
      let fresh: string[];
      try {
        fresh = [...(await list())].filter((id) => !before!.has(id));
      } catch {
        return 0;
      }
      const info = new Map<string, { tags: number; parent: string } | undefined>();
      const inspect = async (id: string) => {
        if (!info.has(id)) {
          try {
            const [tags, parent] = (
              await docker(["image", "inspect", "--format", '{{len .RepoTags}}\t{{index . "Parent"}}', `sha256:${id}`], { timeoutMs: 15_000 })
            )
              .trim()
              .split("\t");
            info.set(id, { tags: Number(tags), parent: /^sha256:[0-9a-f]{64}$/.test(parent ?? "") ? parent!.slice(7) : "" });
          } catch {
            info.set(id, undefined); // Gone already.
          }
        }
        return info.get(id);
      };
      /**
       * How many images lie between `id` and one of the roots, or undefined if its chain does not
       * end at one. The chain may pass through images that were there before (a step taken from the
       * cache); only the candidates themselves must be new.
       */
      const depth = async (id: string): Promise<number | undefined> => {
        for (let at = id, n = 0; n < 1000; n++) {
          const parent = (await inspect(at))?.parent;
          if (!parent) return undefined;
          if (rootIds.has(parent)) return n;
          at = parent;
        }
        return undefined;
      };
      const wasPrinted = (id: string) => [...printed].some((short) => id.startsWith(short));
      const doomed: { id: string; depth: number }[] = [];
      for (const id of fresh) {
        if (!wasPrinted(id) || (await inspect(id))?.tags !== 0) continue;
        const n = await depth(id);
        if (n !== undefined) doomed.push({ id, depth: n });
      }
      doomed.sort((a, b) => b.depth - a.depth);
      let removed = 0;
      for (const { id } of doomed) {
        try {
          await docker(["rmi", "--no-prune", `sha256:${id}`], { timeoutMs: 60_000 });
          removed++;
        } catch {
          // Tagged since, or in use: left alone.
        }
      }
      return removed;
    },
  };
}

export interface ProfileBuildOptions {
  entry: ProfileEntry;
  docker: DockerRunner;
  dataDir: string;
  binary?: string;
  baseImage?: string;
  builderImage?: string;
  onOutput?: (chunk: string) => void;
  signal?: AbortSignal;
  stdio?: "inherit";
  /** For the downloads (tests: a resolver, a CA, an address policy). */
  fetch?: Pick<FetchOptions, "lookup" | "ca" | "addressAllowed">;
  /** The whole build's deadline (default {@link PROFILE_BUILD_DEADLINE_MS}). */
  deadlineMs?: number;
  /** Free space required on Docker's disk first (default {@link PROFILE_BUILD_MIN_FREE_BYTES}). */
  minFreeBytes?: number;
  /** Free space below which the running build is stopped (default {@link PROFILE_BUILD_MIN_FREE_DURING_BYTES}). */
  minFreeDuringBuildBytes?: number;
  /** How often that is checked (default 5s). */
  diskPollMs?: number;
  /** Each build step's cgroup and rlimit bounds (default PROFILE_BUILD_LIMITS). */
  resources?: ProfileBuildResources;
}

/**
 * Build one profile image, explicitly. In order:
 *
 * 0. The Docker host's architecture must be one the recipe lists (before
 *    anything is built or downloaded).
 * 1. The base and its builder stage must both be current (built from what
 *    this Callboard ships, and from the same files); otherwise they are
 *    built first, as `callboard sandbox build` would.
 * 2. Every download is fetched (or taken from the cache) and checked against
 *    its SHA-256 before anything is built.
 * 3. The package build (the recipe's Debian packages, root, with the network)
 *    and the profile build (`--network=none`: downloads unpacked and setup
 *    run as the desktop user, then Callboard's epilogue), both from image
 *    IDs, so a base rebuilt meanwhile cannot slip in.
 * 4. The intermediate package image's tag is removed.
 *
 * Neither build reads a directory. Each one's context is a tar on the docker
 * CLI's stdin (`docker build -`, sandbox-build-context.ts), made of the
 * compiled recipe's in-memory files and, for the profile build, each verified
 * download read once through a descriptor and hashed as it is sent
 * ({@link verifiedDownloadEntry}). So what Docker builds is exactly what the
 * recipe digest (and, for the downloads, the SHA-256s in it) covers, however
 * the cache is changed meanwhile; and the build checks the downloads' SHA-256s
 * again itself (`unpack.sh verify`) before it uses them.
 */
export async function buildProfileImage(options: ProfileBuildOptions): Promise<{ image: string; id?: string }> {
  const deadlineMs = options.deadlineMs ?? PROFILE_BUILD_DEADLINE_MS;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), deadlineMs);
  // Docker's own disk, watched from here while the build runs (when the daemon is local): whatever a
  // step does to it, written, sparse or unlinked-but-open, shows up as free space going.
  const disk = new AbortController();
  const floor = options.minFreeDuringBuildBytes ?? PROFILE_BUILD_MIN_FREE_DURING_BYTES;
  let low: number | undefined;
  let watch: NodeJS.Timeout | undefined;
  const signal = AbortSignal.any([deadline.signal, disk.signal, ...(options.signal ? [options.signal] : [])]);
  try {
    const root = await localDockerRoot(options.docker, signal);
    if (root)
      watch = setInterval(() => {
        void freeBytes(root).then((free) => {
          if (free !== undefined && free < floor && !disk.signal.aborted) {
            low = free;
            disk.abort();
          }
        });
      }, options.diskPollMs ?? 5_000);
    return await buildProfileImageWithin({ ...options, signal });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    if (disk.signal.aborted)
      throw new Error(`Docker's disk fell to ${gib(low ?? 0)} free during the profile build (the floor is ${gib(floor)}); it was stopped. Nothing was tagged.`);
    if (deadline.signal.aborted)
      throw new Error(
        `The profile build took longer than ${deadlineMs >= 60_000 ? `${Math.round(deadlineMs / 60_000)} min` : `${deadlineMs / 1000} s`} and was stopped. Nothing was tagged.`,
      );
    throw error;
  } finally {
    clearTimeout(timer);
    clearInterval(watch);
  }
}

async function buildProfileImageWithin(options: ProfileBuildOptions): Promise<{ image: string; id?: string }> {
  options.signal?.throwIfAborted();
  const { entry, docker } = options;
  const say = (line: string) => (options.stdio === "inherit" ? process.stdout.write(line) : options.onOutput?.(line));
  const arch = architectureProblem(entry, await hostArchitecture(docker, options.signal));
  if (arch) throw new Error(`${arch} Nothing was downloaded or built.`);
  const baseImage = options.baseImage ?? SANDBOX_IMAGE;
  const builderImage = options.builderImage ?? sandboxBuilderImage(baseImage);
  const [base, builder] = await Promise.all([
    inspectSandboxImage(docker, baseImage, options.signal),
    inspectSandboxImage(docker, builderImage, options.signal),
  ]);
  const ready = (info: typeof base) => info.present && info.compatible && info.secure && info.current;
  if (!ready(base) || !ready(builder) || base.content !== builder.content) {
    say(
      `The base image ${baseImage} and its builder ${builderImage} are not both current; building them first. (That makes every other profile out of date until it is rebuilt.)\n`,
    );
    await buildSandboxImage({
      binary: options.binary,
      image: baseImage,
      builderImage,
      onOutput: options.onOutput,
      signal: options.signal,
      stdio: options.stdio,
    });
  }
  const [baseId, builderId] = await Promise.all([imageId(docker, baseImage, options.signal), imageId(docker, builderImage, options.signal)]);
  if (!baseId || !builderId) throw new Error(`The base image ${baseImage} or its builder ${builderImage} is missing after building it.`);
  // The content label of the base actually built from (by ID), not a recomputation of the package directory:
  // the profile is labelled with what it was built on.
  const [baseInfo, builderInfo] = await Promise.all([
    inspectSandboxImage(docker, baseId, options.signal),
    inspectSandboxImage(docker, builderId, options.signal),
  ]);
  const baseContent = baseInfo.content;
  if (!baseContent || !/^[0-9a-f]{64}$/.test(baseContent) || builderInfo.content !== baseContent)
    throw new Error(`The base image ${baseImage} and its builder ${builderImage} do not carry the same content label; rebuild them.`);
  const compiled = compileProfile(entry.recipe);
  const repository = entry.image.slice(0, entry.image.lastIndexOf(":"));
  const intermediate = profilePackagesTag(entry.recipe.name, entry.scope, repository);
  // Every download first, before anything is built: a failure costs no build.
  const verified: string[] = [];
  let fetched = 0;
  for (const download of compiled.downloads) {
    const file = await fetchVerified(download, { dataDir: options.dataDir, signal: options.signal, log: say, ...options.fetch });
    fetched += (await stat(file)).size;
    if (fetched > DOWNLOAD_TOTAL_LIMIT) throw new Error(`The profile's downloads together exceed ${DOWNLOAD_TOTAL_LIMIT / 1024 ** 3} GiB`);
    verified.push(file);
  }
  const disk = await dockerDiskProblem(docker, options.minFreeBytes, options.signal);
  if (disk) throw new Error(disk);
  if (
    process.env.DOCKER_BUILDKIT !== "0" &&
    (await docker(["buildx", "version"], { signal: options.signal, timeoutMs: 15_000 }).then(
      () => true,
      () => false,
    ))
  )
    say(
      "Docker builds with BuildKit here: the build's memory and CPU limits apply only if its buildx and BuildKit are recent enough to forward them. Its process and file-size limits, deadlines and disk watches apply regardless.\n",
    );
  // What the two builds create, so that a failure can take back its own leftover layers, and nothing else.
  // One per build, each started just before it: a failed second build leaves the first one's layers alone.
  let leftovers = buildLeftovers(docker);
  let roots: string[] = [builderId];
  const onOutput = (chunk: string) => {
    leftovers.onOutput(chunk);
    if (options.stdio === "inherit") process.stdout.write(chunk);
    else options.onOutput?.(chunk);
  };
  const run = { binary: options.binary, onOutput, signal: options.signal };
  const opened: Awaited<ReturnType<typeof verifiedDownloadEntry>>[] = [];
  let succeeded = false;
  let packagesBuilt = false;
  try {
    await leftovers.begin(options.signal).catch(() => {});
    say(`Building the packages of profile ${entry.id} (${compiled.packagesContext["packages.txt"]!.split("\n").filter(Boolean).length} Debian packages) …\n`);
    await runDockerBuild(profilePackagesBuildArgs({ context: "-", builderImage: builderId, tag: intermediate, resources: options.resources }), {
      ...run,
      input: tarStream(contextEntries(compiled.packagesContext)),
    });
    const packagesId = await imageId(docker, intermediate, options.signal);
    if (!packagesId) throw new Error("The package build produced no image");
    packagesBuilt = true;
    // Opened now, after the long package build: whatever the cache holds now
    // is sent only if it still hashes to the recipe's SHA-256, as it is sent.
    let total = 0;
    for (const [i, download] of compiled.downloads.entries()) {
      const opening = await verifiedDownloadEntry(verified[i]!, download);
      opened.push(opening);
      total += opening.size;
      if (total > DOWNLOAD_TOTAL_LIMIT) throw new Error(`The profile's downloads together exceed ${DOWNLOAD_TOTAL_LIMIT / 1024 ** 3} GiB`);
    }
    say(`Building profile ${entry.id} (no network) …\n`);
    leftovers = buildLeftovers(docker);
    roots = [builderId, packagesId, baseId];
    await leftovers.begin(options.signal).catch(() => {});
    const context: TarEntry[] = [...contextEntries(compiled.profileContext), ...opened];
    await runDockerBuild(
      profileImageBuildArgs({
        context: "-",
        builderImage: builderId,
        packagesImage: packagesId,
        baseImage: baseId,
        baseContent,
        name: entry.recipe.name,
        scope: entry.scope,
        digest: compiled.digest,
        gl: compiled.gl,
        tag: entry.image,
        resources: options.resources,
      }),
      { ...run, input: tarStream(context) },
    );
    succeeded = true;
  } finally {
    await Promise.all(opened.map((opening) => opening.close()));
    // After a success, untags only: its layers stay as the profile image's parents (and the build cache).
    // After a failure past it, it keeps its tag, so a retry starts from its cache instead of running apt
    // again; the next successful build of this profile (or removing the profile) untags it.
    if (succeeded || !packagesBuilt) await docker(["rmi", intermediate], { timeoutMs: 60_000 }).catch(() => {});
    if (!succeeded) {
      const removed = await leftovers.removeCreated(roots);
      if (removed) say(`Removed ${removed} layer${removed === 1 ? "" : "s"} the failed build left behind.\n`);
    }
  }
  return { image: entry.image, id: await imageId(docker, entry.image).catch(() => undefined) };
}

/** A build directory an earlier Callboard made: `<scope>-<name>-<12 hex>` or `relabel-<name>-<12 hex>`. */
const LEFTOVER_BUILD_DIR = /^(?:global|w[0-9a-f]{12}|relabel)-[a-z][a-z0-9-]{0,30}[a-z0-9]-[0-9a-f]{12}$/;

/**
 * Build directories an older Callboard left in
 * `<data dir>/sandbox-desktop/profile-builds/` (builds no longer use one, so
 * only a crashed old build's can be there). Nothing is ever deleted
 * recursively: a recursive delete can be steered outside the folder by a
 * symlink swapped in while it runs. Instead:
 *
 * - an **empty** directory with a name Callboard gave one, directly inside
 *   the parent, is removed with `rmdir`, which removes only an empty
 *   directory and never follows a symlink (a symlink in its place fails, and
 *   is left alone); then the parent, if that left it empty;
 * - whatever remains is counted and reported once through `warn`, with the
 *   parent's path, for the operator to remove by hand.
 *
 * Nothing is done unless the parent is a plain directory (not a symlink)
 * that resolves to exactly `<real data dir>/sandbox-desktop/profile-builds`.
 * Never throws.
 */
export async function reportLeftoverProfileBuildDirs(dataDir: string, warn?: (line: string) => void): Promise<{ removed: string[]; remaining: number }> {
  const removed: string[] = [];
  const parent = join(dataDir, "sandbox-desktop", "profile-builds");
  try {
    const parentStat = await lstat(parent).catch(() => undefined);
    if (!parentStat) return { removed, remaining: 0 };
    if (!parentStat.isDirectory() || (await realpath(parent)) !== join(await realpath(dataDir), "sandbox-desktop", "profile-builds")) {
      warn?.(`${parent} is not a plain directory inside the data directory; left alone. Remove it by hand if nothing of yours is in it.`);
      return { removed, remaining: 1 };
    }
    for (const entry of await readdir(parent, { withFileTypes: true })) {
      if (!entry.isDirectory() || !LEFTOVER_BUILD_DIR.test(entry.name)) continue;
      // Non-recursive: fails on a non-empty directory (ENOTEMPTY) and on a symlink (ENOTDIR), removing nothing.
      if (
        await rmdir(join(parent, entry.name)).then(
          () => true,
          () => false,
        )
      )
        removed.push(entry.name);
    }
    const remaining = (await readdir(parent)).length;
    if (remaining === 0) await rmdir(parent).catch(() => {});
    else
      warn?.(
        `${remaining} leftover entr${remaining === 1 ? "y" : "ies"} in ${parent}, from profile builds an older Callboard did not finish. Nothing uses them now; you can remove them by hand.`,
      );
    return { removed, remaining };
  } catch (error) {
    warn?.(`Could not check ${parent} for leftover profile builds: ${error instanceof Error ? error.message : String(error)}`);
    return { removed, remaining: 0 };
  }
}

/** The relabel build's Dockerfile: a constant. The source is an image ID, passed as a build argument. */
export const PROFILE_RELABEL_DOCKERFILE = "ARG CALLBOARD_SOURCE\nFROM ${CALLBOARD_SOURCE}\n";

/**
 * Promotion: give the exact image a human tested in its scope the global
 * entry's labels and tag, without rebuilding it. A rebuild would install
 * packages again from mirrors that may have moved on, and could differ from
 * what was tested; this is a metadata-only build `FROM` that image's ID,
 * with no network, changing only the scope label and recording the
 * promotion ({@link PROFILE_PROMOTED_LABEL}). Every other label (name,
 * recipe digest, compiler, base content, floors) is inherited, so the global
 * entry judges it exactly as the scoped one was judged.
 */
export async function relabelProfileImage(options: {
  docker: DockerRunner;
  dataDir: string;
  sourceId: string;
  target: ProfileEntry;
  promotedFrom: { scope: ProfileScopeKey; version: number };
  binary?: string;
  signal?: AbortSignal;
}): Promise<{ image: string; id?: string }> {
  const { sourceId, target, promotedFrom } = options;
  if (!/^sha256:[0-9a-f]{64}$/.test(sourceId)) throw new Error("Invalid source image ID");
  if (!isProfileScopeKey(promotedFrom.scope) || !Number.isInteger(promotedFrom.version)) throw new Error("Invalid promotion");
  await runDockerBuild(
    [
      "build",
      "--network=none",
      "--build-arg",
      `CALLBOARD_SOURCE=${sourceId}`,
      "--label",
      `${PROFILE_LABELS.scope}=${target.scope}`,
      "--label",
      `${PROFILE_PROMOTED_LABEL}=${promotedFrom.scope}/${target.recipe.name}@v${promotedFrom.version}`,
      "-t",
      target.image,
      "-",
    ],
    { binary: options.binary, signal: options.signal, input: tarStream([{ name: "Dockerfile", data: PROFILE_RELABEL_DOCKERFILE }]) },
  );
  return { image: target.image, id: await imageId(options.docker, target.image).catch(() => undefined) };
}

/**
 * Remove a profile's image. Docker refuses while a container (a running or a
 * kept sandbox) uses it, and that refusal is passed on. False if there was none.
 */
export async function removeProfileImage(docker: DockerRunner, entry: ProfileEntry): Promise<boolean> {
  // A failed build's package image, kept for its retry: no longer wanted (and harmless if absent).
  const repository = entry.image.slice(0, entry.image.lastIndexOf(":"));
  await docker(["rmi", profilePackagesTag(entry.recipe.name, entry.scope, repository)], { timeoutMs: 60_000 }).catch(() => {});
  try {
    await docker(["rmi", entry.image], { timeoutMs: 60_000 });
    return true;
  } catch (error) {
    if (error instanceof DockerError && /no such image|not found/i.test(error.stderr)) return false;
    if (error instanceof DockerError && /being used|conflict/i.test(error.stderr))
      throw new Error(`Profile ${entry.id}'s image is in use by a sandbox container (running or kept for recovery); stop or discard it first.`);
    throw error;
  }
}

/**
 * The service variant a profile session is opened with:
 * `<scope>:<name>@<first 16 hex of the recipe digest>`. The manager resolves
 * the entry again at start, refuses a recipe whose digest no longer matches
 * what was consented to, and an image not built from exactly that recipe.
 */
export function profileVariant(entry: ProfileEntry): string {
  return `${entry.scope}:${entry.recipe.name}@${entry.digest.slice(0, 16)}`;
}
export function parseProfileVariant(variant: string): { scope: ProfileScopeKey; name: string; id: string; digest: string } | undefined {
  const match = /^(global|w[0-9a-f]{12}):([a-z][a-z0-9-]{0,30}[a-z0-9])@([0-9a-f]{16})$/.exec(variant);
  if (!match || !isProfileName(match[2])) return undefined;
  const scope = match[1] as ProfileScopeKey;
  return { scope, name: match[2]!, id: profileEntryId(scope, match[2]!), digest: match[3]! };
}
