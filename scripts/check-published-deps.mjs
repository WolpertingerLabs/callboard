#!/usr/bin/env node

// ── Published dependency check ───────────────────────────────────────
// The npm tarball ships `backend/dist` but NOT `backend/package.json`
// (see the root `files` list), so the ROOT `dependencies` block is the
// only manifest a global install ever reads. Anything imported by
// shipped runtime code must be declared there, or `callboard start`
// dies at import time with ERR_MODULE_NOT_FOUND — which is exactly how
// @agentclientprotocol/sdk shipped broken in 1.0.0-alpha.43.
//
// Four checks:
//   1. Every bare import in shipped runtime code is in root dependencies.
//   2. Ranges shared with backend/package.json don't drift apart.
//   3. Version lockstep: every versioned package, both exact drawlatch pins
//      and both lockfiles carry the root version (scripts/versions.mjs), so a
//      callboard release names the drawlatch it was built and tested against.
//   4. computer-use's docker/package-lock.json (the sandbox image's `npm ci`)
//      records exactly computer-use's dependency ranges, and resolves each
//      runtime dependency at the version the root lockfile gives
//      computer-use, with no stray entries nothing depends on. Otherwise
//      every user's image rebuild fails, or ships versions callboard was
//      never tested with. Indirect dependencies are not compared: they
//      resolve on their own (hoisting differs, and a fresh resolve is newer).
//
// `--registry` runs a separate, network-dependent check instead (never in
// CI): the pinned drawlatch (= this release's version) must already be on npm. The workspace links
// drawlatch locally whether or not it is published, so nothing else notices;
// publishing callboard ahead of it would make every
// `npm install -g @wolpertingerlabs/callboard` fail with ETARGET.
//
//   npm run deps:check:registry   always checks (exit 0 iff the pin is on npm).
//   prepublishOnly                adds `--prepublish`, which honours
//                                 CALLBOARD_SKIP_REGISTRY_CHECK=1: the publish
//                                 workflow runs prepublishOnly before it has
//                                 published drawlatch, then runs
//                                 deps:check:registry itself before publishing
//                                 callboard. Manual publishes check by default.
//
// `--registry` needs only Node built-ins and `npm` on PATH: no node_modules,
// no build output. It never reaches the offline checks below.
// ─────────────────────────────────────────────────────────────────────

import { execFileSync } from "node:child_process";
import { readdirSync, statSync, readFileSync } from "node:fs";
import { join, relative, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { builtinModules } from "node:module";
import { DEP_BLOCKS, DOCKER_LOCK, readVersionState, versionDriftErrors } from "./versions.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// Directories whose compiled output is published (root `files` entries).
const SHIPPED_ROOTS = ["backend/dist", "packages/computer-use/dist", "bin"];

// Mirrors the negations in root `files` — keep the two in sync.
const isExcluded = (path) => /\.d\.ts$/.test(path) || /\.test\.[cm]?js$/.test(path) || /(^|\/)__fixtures__\//.test(path) || /(^|\/)swagger\.js$/.test(path);

// Workspace-internal specifier: rewritten to a relative path at build time.
// computer-use is deliberately not exempt: a surviving bare workspace import is a broken artifact.
const INTERNAL = new Set(["shared"]);

const BUILTINS = new Set(builtinModules);

const IMPORT_RE =
  /(?:^|[;{}\n]\s*)(?:import|export)[^;\n]*?\bfrom\s*["']([^"'\n]+)["']|\bimport\s*\(\s*["']([^"'\n]+)["']\s*\)|\brequire\s*\(\s*["']([^"'\n]+)["']\s*\)/g;

/**
 * npm's package-name grammar, near enough: scope optional, lowercase, no path.
 * A second guard behind {@link blankComments} — a specifier that cannot name a
 * package cannot be a missing dependency, whatever it was written inside.
 */
const PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

/** Package name for a specifier: "@scope/pkg/sub" → "@scope/pkg", "pkg/sub" → "pkg". */
function packageName(specifier) {
  return specifier.startsWith("@") ? specifier.split("/").slice(0, 2).join("/") : specifier.split("/")[0];
}

/**
 * Replace every comment with equivalent whitespace, leaving offsets and line
 * breaks intact so {@link IMPORT_RE} still sees the statement boundaries it
 * anchors on.
 *
 * Why this is not optional: tsc emits JSDoc into the output it compiles, so a
 * doc comment explaining why the code does *not* `require("<pkg>/package.json")`
 * reads to a raw-text scan as a dependency on a package named `<pkg>`. That is
 * a publish blocked on prose. A comment naming a package that is genuinely
 * absent — `// we used to require("lodash")` — is the same bug wearing a name
 * that survives {@link PACKAGE_NAME_RE}.
 *
 * The scanner tracks strings, template literals and regex literals only so far
 * as it must to know where a comment can begin. Where a bare `/` is ambiguous
 * it resolves to division, which is the safe direction: mistaking a regex for
 * division scans a few literal characters as code and can at worst over-report,
 * while mistaking division for a regex would skip forward to the next `/` and
 * could swallow a real import. This check exists to catch a missing dependency
 * before npm does; it must never be the reason one gets through.
 */
export function blankComments(source) {
  let out = "";
  let i = 0;

  /** Whitespace of the same length, so offsets and line numbers do not move. */
  const blank = (text) => text.replace(/[^\n]/g, " ");

  /** Does a `/` here open a regex literal, or divide? Ambiguity resolves to divide. */
  const regexCanStartHere = () => {
    const before = out.replace(/\s+$/, "");
    if (before === "") return true;
    if ("(,=:[!&|?{};+-*%~^<>".includes(before[before.length - 1])) return true;
    return /\b(return|typeof|instanceof|in|of|do|else|case|void|delete|yield|await|new)$/.test(before);
  };

  /** Index just past a literal opened at `start` and closed by an unescaped `quote`. */
  const endOfLiteral = (start, quote) => {
    for (let j = start + 1; j < source.length; j++) {
      if (source[j] === "\\") {
        j++;
        continue;
      }
      // A regex's terminator cannot be on another line; an unterminated one is
      // a lexing error we do not need to model, so stop and treat it as text.
      if (quote === "/" && source[j] === "\n") return start + 1;
      if (source[j] === quote) return j + 1;
    }
    return source.length;
  };

  while (i < source.length) {
    const two = source.slice(i, i + 2);

    if (two === "//") {
      const end = source.indexOf("\n", i);
      const stop = end === -1 ? source.length : end;
      out += blank(source.slice(i, stop));
      i = stop;
      continue;
    }
    if (two === "/*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end === -1 ? source.length : end + 2;
      out += blank(source.slice(i, stop));
      i = stop;
      continue;
    }

    const ch = source[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      // Template literals are copied whole, `${...}` included. An import inside
      // an interpolation is not a static specifier, and a comment inside one is
      // too rare to be worth a nesting stack.
      const stop = endOfLiteral(i, ch);
      out += source.slice(i, stop);
      i = stop;
      continue;
    }
    if (ch === "/" && regexCanStartHere()) {
      const stop = endOfLiteral(i, "/");
      out += source.slice(i, stop);
      i = stop;
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

/** Bare package names imported by `source`, comments and non-packages excluded. */
export function importedPackages(source) {
  const names = new Set();
  for (const match of blankComments(source).matchAll(IMPORT_RE)) {
    const specifier = match[1] || match[2] || match[3];
    if (!specifier || specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("node:")) continue;
    const name = packageName(specifier);
    if (BUILTINS.has(name) || INTERNAL.has(name)) continue;
    if (!PACKAGE_NAME_RE.test(name)) continue;
    names.add(name);
  }
  return names;
}

/** Map of package name → sorted list of shipped files importing it. */
function collectImports() {
  const found = new Map();

  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir);
    } catch {
      return; // not built yet — reported by the caller
    }
    for (const entry of entries) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) {
        if (entry !== "node_modules") walk(path);
        continue;
      }
      if (!/\.[cm]?js$/.test(path)) continue;
      const rel = relative(ROOT, path);
      if (isExcluded(rel)) continue;

      for (const name of importedPackages(readFileSync(path, "utf-8"))) {
        if (!found.has(name)) found.set(name, new Set());
        found.get(name).add(rel);
      }
    }
  };

  for (const dir of SHIPPED_ROOTS) walk(join(ROOT, dir));
  return found;
}

const DRAWLATCH = "@wolpertingerlabs/drawlatch";

/**
 * Check 3: every way the repo disagrees with the root version (see
 * scripts/versions.mjs, which owns the rules), labelled for this report.
 * `state` is `readVersionState()`'s shape, so the wiring is unit-tested on fixtures.
 */
export function lockstepErrors(state) {
  return versionDriftErrors(state).map((error) => `version lockstep: ${error}`);
}

/** {@link lockstepErrors} for the repo at `root`; a file it can't read (a missing workspace manifest) is reported, not thrown. */
export function repoLockstepErrors(root) {
  let state;
  try {
    state = readVersionState(root);
  } catch (err) {
    return [`version lockstep: ${err.message}`];
  }
  return lockstepErrors(state);
}

const DOCKER_LOCK_FIX =
  "Run `npm run deps:docker-lock` (if the root lockfile then holds an older version than a fresh resolve, `npm update <name>` at the root first).";
const sameRanges = (a = {}, b = {}) => {
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && a[k] === b[k]);
};

/**
 * Check 4: computer-use's standalone lockfile against its manifest and the
 * root lockfile. `state` is `readVersionState()`'s shape. A missing docker
 * lockfile is check 3's to report.
 */
export function dockerLockErrors(state) {
  const { manifests, lock, dockerLock } = state;
  const ws = state.workspaces.find((w) => w.dir === "packages/computer-use");
  if (!ws || !dockerLock) return [];
  const manifest = manifests[`${ws.dir}/package.json`] ?? {};
  const lockRoot = dockerLock.packages?.[""] ?? {};
  const errors = [];
  for (const block of DEP_BLOCKS)
    if (!sameRanges(manifest[block], lockRoot[block]))
      errors.push(
        `${DOCKER_LOCK} packages[""].${block} is ${JSON.stringify(lockRoot[block] ?? {})}, but ${ws.dir}/package.json has ${JSON.stringify(manifest[block] ?? {})}, so the image's \`npm ci\` fails. ${DOCKER_LOCK_FIX}`,
      );
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    const inDocker = dockerLock.packages?.[`node_modules/${name}`]?.version;
    const inRoot = (lock?.packages?.[`${ws.dir}/node_modules/${name}`] ?? lock?.packages?.[`node_modules/${name}`])?.version;
    if (!inDocker) errors.push(`${DOCKER_LOCK} doesn't resolve ${name}. ${DOCKER_LOCK_FIX}`);
    else if (inRoot && inDocker !== inRoot)
      errors.push(`${DOCKER_LOCK} resolves ${name} at ${inDocker}, but callboard runs computer-use with ${inRoot} (package-lock.json). ${DOCKER_LOCK_FIX}`);
  }
  for (const key of unreachableLockEntries(dockerLock))
    errors.push(`${DOCKER_LOCK} has a stray entry "${key}" that nothing depends on, which \`npm ci\` would install. ${DOCKER_LOCK_FIX}`);
  return errors.map((error) => `docker lockfile: ${error}`);
}

/**
 * The `node_modules/...` entries of a v3 lockfile that no dependency reaches
 * from the root (every dependency block, optional and peer ones included),
 * resolving each name as Node does: the dependent's own node_modules first,
 * then each enclosing one up to the top.
 */
export function unreachableLockEntries(lockfile) {
  const packages = lockfile?.packages ?? {};
  const reached = new Set([""]);
  const queue = [""];
  const resolve = (from, name) => {
    for (let dir = from; ; dir = dir.includes("/node_modules/") ? dir.slice(0, dir.lastIndexOf("/node_modules/")) : "") {
      const key = dir ? `${dir}/node_modules/${name}` : `node_modules/${name}`;
      if (key in packages) return key;
      if (!dir) return undefined;
    }
  };
  while (queue.length) {
    const from = queue.shift();
    for (const block of DEP_BLOCKS)
      for (const name of Object.keys(packages[from]?.[block] ?? {})) {
        const key = resolve(from, name);
        if (key && !reached.has(key)) {
          reached.add(key);
          queue.push(key);
        }
      }
  }
  return Object.keys(packages).filter((key) => key !== "" && !reached.has(key));
}

/** {@link dockerLockErrors} for the repo at `root`; an unreadable file is check 3's to report. */
export function repoDockerLockErrors(root) {
  try {
    return dockerLockErrors(readVersionState(root));
  } catch {
    return [];
  }
}

/**
 * Errors for a callboard publish whose drawlatch pin is not on npm. `published`
 * is the `version` of the pin's registry manifest ({@link publishedVersionFromManifest}),
 * empty when there is none, and must equal the pin exactly.
 */
export function drawlatchRegistryErrors(pin, published) {
  if (!pin) return [`package.json does not depend on ${DRAWLATCH}`];
  if (String(published ?? "").trim() === pin) return [];
  return [`drawlatch ${pin} is not on npm — publish it first via the publish workflow`];
}

/**
 * The registry URL of one version's manifest: `<registry>/<scope>%2f<name>/<version>`.
 *
 * A publish becomes visible in two stages, and this endpoint skips the second:
 * 1. npm processes a publish asynchronously. `npm publish` gets `202` ("being
 *    processed and may take a few minutes") and the version exists nowhere
 *    until processing ends: about two minutes for 1.0.0-alpha.69, which is
 *    what outlasted the publish workflow's old two-minute retry budget. No
 *    endpoint can see it sooner; the workflow's retry budget covers this.
 * 2. The registry's CDN caches the packument that `npm view` reads for up to
 *    five more minutes (`cache-control: public, max-age=300`), and
 *    `npm publish` fetches the packument just before uploading, so the edge
 *    holds a copy without the new version. This documented per-version
 *    endpoint (`GET /{package}/{version}`) is served uncached from the origin
 *    (`cf-cache-status: DYNAMIC`), so it sees the version as soon as stage 1
 *    ends.
 *
 * The pin is exact (version lockstep), which is all this endpoint resolves. No
 * credentials are sent: drawlatch is public, and a registry that demands auth
 * answers 401/403, which fails the check closed.
 */
export function versionManifestUrl(registry, name, version) {
  const base = String(registry).replace(/\/+$/, "");
  return `${base}/${name.replace("/", "%2f")}/${encodeURIComponent(version)}`;
}

/**
 * The version the registry reported for a {@link versionManifestUrl} request:
 * "" for 404 (no such version), and a thrown Error for anything else (auth, a
 * registry fault, a malformed body), so a publish never goes ahead blind.
 */
export function publishedVersionFromManifest(status, body) {
  if (status === 404) return "";
  if (status !== 200) throw new Error(`registry answered HTTP ${status}`);
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error(`unexpected registry response: ${String(body).trim().slice(0, 200) || "(empty)"}`);
  }
  if (typeof parsed?.version !== "string") throw new Error("registry response has no version");
  return parsed.version;
}

/**
 * The registry npm would use for `name`, from `npm config get` output: the
 * scope's own registry (`@scope:registry=` in .npmrc) when one is set, else the
 * default `registry`. npm prints "undefined" for an unset key.
 */
export function registryFor(scopedRegistry, defaultRegistry) {
  const scoped = String(scopedRegistry ?? "").trim();
  return scoped && scoped !== "undefined" ? scoped : String(defaultRegistry).trim();
}

/** `npm config get <key>`, honouring .npmrc and npm_config_* (needs no node_modules). */
function npmConfigGet(key) {
  return execFileSync("npm", ["config", "get", key], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

async function fetchPublishedVersion(pin) {
  const scope = DRAWLATCH.split("/")[0];
  const url = versionManifestUrl(registryFor(npmConfigGet(`${scope}:registry`), npmConfigGet("registry")), DRAWLATCH, pin);
  const res = await fetch(url, { headers: { accept: "application/json" }, cache: "no-store", signal: AbortSignal.timeout(30_000) });
  return publishedVersionFromManifest(res.status, await res.text());
}

const SKIP_ENV = "CALLBOARD_SKIP_REGISTRY_CHECK";

/**
 * Whether this run skips the registry check: only in `--prepublish` mode (what
 * prepublishOnly passes) and only when CALLBOARD_SKIP_REGISTRY_CHECK is "1".
 * `deps:check:registry` itself never skips, whatever the environment.
 */
export function registryCheckSkipped(argv, env) {
  return argv.includes("--prepublish") && env[SKIP_ENV] === "1";
}

async function registryMain() {
  if (registryCheckSkipped(process.argv.slice(2), process.env)) {
    console.log(`Registry check skipped (${SKIP_ENV}=1) — the publish workflow runs deps:check:registry after publishing drawlatch.`);
    return;
  }
  const rootPkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8"));
  const pin = rootPkg.dependencies?.[DRAWLATCH];
  let published = "";
  if (pin) {
    try {
      published = await fetchPublishedVersion(pin);
    } catch (err) {
      console.error(`Could not query the npm registry for ${DRAWLATCH}@${pin}: ${err.message}`);
      process.exit(1);
    }
  }
  const errors = drawlatchRegistryErrors(pin, published);
  if (errors.length > 0) {
    for (const error of errors) console.error(error);
    process.exit(1);
  }
  console.log(`Registry check passed — ${DRAWLATCH}@${pin} is on npm.`);
}

function main() {
  const rootPkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8"));
  const backendPkg = JSON.parse(readFileSync(join(ROOT, "backend/package.json"), "utf-8"));
  const declared = { ...rootPkg.dependencies, ...rootPkg.optionalDependencies };
  const backendDeps = backendPkg.dependencies ?? {};

  const errors = [];

  if (!readdirSync(join(ROOT, "backend")).includes("dist")) {
    console.error("backend/dist not found — run `npm run build` before checking published deps.");
    process.exit(1);
  }

  // ── 1. Undeclared runtime imports ────────────────────────────────────
  const imports = collectImports();
  const undeclared = [...imports.entries()].filter(([name]) => !declared[name]).sort(([a], [b]) => a.localeCompare(b));

  for (const [name, files] of undeclared) {
    const hint = backendDeps[name] ? ` (backend/package.json has "${backendDeps[name]}")` : "";
    errors.push(`missing from root "dependencies": ${name}${hint}\n    imported by ${[...files].sort().join(", ")}`);
  }

  // ── 2. Range drift against the backend workspace ─────────────────────
  for (const [name, range] of Object.entries(backendDeps)) {
    if (INTERNAL.has(name)) continue;
    if (declared[name] && declared[name] !== range) {
      errors.push(`version drift: ${name} is "${declared[name]}" at root but "${range}" in backend/package.json`);
    }
  }

  // ── 3. Version lockstep ──────────────────────────────────────────────
  const dependencyErrors = errors.length;
  errors.push(...repoLockstepErrors(ROOT));

  // ── 4. The sandbox image's lockfile ──────────────────────────────────
  errors.push(...repoDockerLockErrors(ROOT));

  if (errors.length > 0) {
    console.error(`\nPublished dependency check failed (${errors.length} problem${errors.length === 1 ? "" : "s"}):\n`);
    for (const error of errors) console.error(`  • ${error}\n`);
    if (dependencyErrors > 0)
      console.error("The tarball ships backend/dist without backend/package.json, so root\n" + '"dependencies" must list everything shipped code imports.\n');
    process.exit(1);
  }

  console.log(`Published dependency check passed — ${imports.size} runtime imports, all declared.`);
}

// Importing this file must not run the check or exit the process — the scanner
// above is unit-tested, and `backend/dist` need not even exist for that.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--registry")) await registryMain();
  else main();
}
