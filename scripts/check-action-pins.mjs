#!/usr/bin/env node
/**
 * Fails if any GitHub Actions `uses:` in .github/workflows/ (or a local
 * composite action under .github/actions/) names a third-party action by a
 * mutable ref instead of a full commit SHA.
 *
 * A tag such as `@v4` can be moved by whoever controls the action's repo, and
 * the next run executes the new code with no diff here. The release workflow's
 * jobs hold an OIDC token and a token that can push, so every action is pinned
 * to a 40-character commit SHA, with the release it came from as a trailing
 * comment (`uses: actions/checkout@<sha> # v4.4.0`). Dependabot
 * (.github/dependabot.yml) proposes updates to both.
 *
 * Allowed:
 * - `owner/repo[/path]@<40 hex> # <version>`
 * - `./local/action` (it is this repo's code, at this commit)
 * - `docker://image@sha256:<64 hex>`
 *
 *   node scripts/check-action-pins.mjs     # exit 1 and list offenders
 *
 * Node built-ins only.
 */
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { join, relative, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const SHA = /^[0-9a-f]{40}$/;
const DOCKER_DIGEST = /@sha256:[0-9a-f]{64}$/;

/**
 * Checks one `uses:` value (unquoted, comment split off). Returns an error
 * message, or null if it is pinned.
 */
export function pinError(ref, comment) {
  if (ref.startsWith("./")) return null;
  if (ref.startsWith("docker://")) {
    return DOCKER_DIGEST.test(ref) ? null : `${ref} is not pinned to an @sha256: digest`;
  }
  const at = ref.lastIndexOf("@");
  if (at <= 0) return `${ref} has no @<ref>`;
  const name = ref.slice(0, at);
  const version = ref.slice(at + 1);
  if (!/^[\w.-]+\/[\w.-]+(\/[\w./-]+)?$/.test(name)) return `${ref} is not an owner/repo action`;
  if (!SHA.test(version)) return `${ref} is not pinned to a full 40-character commit SHA`;
  if (!comment || !/\S/.test(comment)) return `${ref} has no trailing "# <version>" comment`;
  return null;
}

/**
 * Every `uses:` in a workflow or action YAML file, with its 1-based line.
 * Line-based on purpose: `uses:` only ever takes a scalar, and a YAML parser
 * would drop the comments this check requires.
 */
export function findUses(text) {
  const out = [];
  text.split("\n").forEach((line, i) => {
    const m = /^\s*(?:-\s+)?uses:\s*(.*)$/.exec(line);
    if (!m) return;
    let rest = m[1];
    let comment = "";
    const hash = rest.search(/\s#/);
    if (hash !== -1) {
      comment = rest.slice(hash).replace(/^\s*#/, "").trim();
      rest = rest.slice(0, hash);
    }
    const ref = rest.trim().replace(/^(["'])(.*)\1$/, "$2");
    out.push({ line: i + 1, ref, comment });
  });
  return out;
}

/** Errors for one file's text, as `<file>:<line>: <message>`. */
export function fileErrors(file, text) {
  return findUses(text).flatMap(({ line, ref, comment }) => {
    const err = pinError(ref, comment);
    return err ? [`${file}:${line}: ${err}`] : [];
  });
}

function yamlFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((entry) => {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) return yamlFiles(p);
    return /\.ya?ml$/.test(entry) ? [p] : [];
  });
}

/** Errors across the repo's workflows and local actions. */
export function repoErrors(root) {
  const files = [...yamlFiles(join(root, ".github", "workflows")), ...yamlFiles(join(root, ".github", "actions"))];
  return files.flatMap((f) => fileErrors(relative(root, f), readFileSync(f, "utf8")));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const errors = repoErrors(root);
  if (errors.length) {
    for (const e of errors) console.error(e);
    console.error(`\n${errors.length} action reference(s) not pinned to a commit SHA. See scripts/check-action-pins.mjs.`);
    process.exit(1);
  }
  console.log("All GitHub Actions references are pinned to commit SHAs.");
}
