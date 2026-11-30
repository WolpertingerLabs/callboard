#!/usr/bin/env node
/**
 * The publish workflow's last step (.github/workflows/publish.yml, job `bump`):
 * after a real release, bump main to the dispatcher's `next_version` and push
 * the commit straight to main.
 *
 *   node scripts/push-version-bump.mjs <next-version>
 *
 * - Works on main's current tip, fetched fresh, not the released commit: main
 *   may have moved during the release.
 * - Idempotent, so "Re-run failed jobs" can finish it: if main's root version
 *   is already >= <next-version> (an earlier attempt, or someone bumped by
 *   hand), it does nothing and says so.
 * - Bumps without node_modules: `npm version --ignore-scripts` (the `version`
 *   lifecycle script would run a full `npm install`), then syncVersions in
 *   lock-only mode, which writes every workspace version, the exact drawlatch
 *   pins and computer-use's Docker lockfile, and refreshes package-lock.json
 *   with `npm install --package-lock-only --ignore-scripts`. drawlatch is a
 *   workspace at the new version by then, so npm links the pin to it and never
 *   looks it up on the registry. No install scripts run, no gate or test: CI
 *   doesn't run on the commit either, since a GITHUB_TOKEN push triggers no
 *   workflows.
 * - Commits as github-actions[bot] and pushes to main. A rejected push (main
 *   moved again) re-fetches and starts over, a few times.
 *
 * Node built-ins, git and npm only.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compareSemver } from "./release-plan.mjs";
import { SEMVER_RE, syncVersions } from "./versions.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BOT_NAME = "github-actions[bot]";
const BOT_EMAIL = "41898282+github-actions[bot]@users.noreply.github.com";

export const bumpMessage = (version) => `chore: bump version to ${version}`;

/** "skip" if main is already at or past `next`, else "bump". Pure. */
export function bumpDecision(current, next) {
  return compareSemver(current, next) >= 0 ? "skip" : "bump";
}

/**
 * Bumps `branch` on `remote` to `next` from the git checkout in `cwd`.
 * Returns `{ action: "skip", current }` or `{ action: "bump", from, commit, attempts }`.
 * `beforePush` is a test hook (to race a push in); `sleep` waits between attempts.
 */
export function pushVersionBump({
  cwd = ROOT,
  next,
  remote = "origin",
  branch = "main",
  attempts = 5,
  log = () => {},
  beforePush = () => {},
  sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
}) {
  if (typeof next !== "string" || !SEMVER_RE.test(next)) throw new Error(`${JSON.stringify(next)} isn't a semver version`);
  const run = (cmd, args) => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const git = (...args) => run("git", args);

  for (let attempt = 1; attempt <= attempts; attempt++) {
    git("fetch", "--quiet", "--no-tags", remote, branch);
    git("checkout", "--quiet", "--force", "--detach", "FETCH_HEAD");
    const current = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")).version;
    if (bumpDecision(current, next) === "skip") return { action: "skip", current };

    run("npm", ["version", next, "--ignore-scripts", "--no-git-tag-version"]);
    const { errors } = syncVersions(cwd, { lockfile: "lock-only", log });
    if (errors.length) throw new Error(`still out of step after bumping to ${next}:\n${errors.map((e) => `  • ${e}`).join("\n")}`);
    git("add", "--update");
    git("-c", `user.name=${BOT_NAME}`, "-c", `user.email=${BOT_EMAIL}`, "commit", "--quiet", "--no-verify", "-m", bumpMessage(next));
    const commit = git("rev-parse", "HEAD");

    beforePush(attempt);
    try {
      git("push", "--quiet", remote, `HEAD:refs/heads/${branch}`);
      return { action: "bump", from: current, commit, attempts: attempt };
    } catch (err) {
      if (attempt === attempts) throw new Error(`pushing to ${branch} failed ${attempts} times; the last error:\n${err.stderr || err.message}`);
      log(`Push rejected (attempt ${attempt}/${attempts}); ${branch} probably moved. Fetching it again.\n${(err.stderr || "").trim()}`);
      sleep(2000 * attempt);
    }
  }
  throw new Error("unreachable");
}

function main(argv) {
  const next = (argv[0] ?? "").trim();
  const summary = (md) => process.env.GITHUB_STEP_SUMMARY && appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`);
  try {
    const result = pushVersionBump({ next, log: (m) => console.log(m) });
    if (result.action === "skip") {
      console.log(`::notice::main is already at ${result.current}, not below ${next}. Nothing to bump.`);
      summary(`## Version bump\n\nmain is already at \`${result.current}\`; no bump to \`${next}\` needed.`);
    } else {
      console.log(`Bumped main from ${result.from} to ${next}: ${result.commit}`);
      summary(`## Version bump\n\nBumped main from \`${result.from}\` to \`${next}\`: \`${result.commit.slice(0, 12)}\` (${bumpMessage(next)}).`);
    }
  } catch (err) {
    const message = `Bumping main to ${next} failed. The release itself is done; finish the bump with "Re-run failed jobs", or by hand (npm version ${next}, then a PR). ${err.message}`;
    console.log(`::error::${message.replace(/\n/g, "%0A")}`);
    summary(`## Version bump\n\n> [!CAUTION]\n> Bumping main to \`${next}\` failed. The release itself is done; "Re-run failed jobs" finishes the bump.`);
    process.exit(1);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
