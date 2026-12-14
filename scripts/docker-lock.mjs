#!/usr/bin/env node

// ── Regenerate computer-use's docker/package-lock.json ────────────────
// The sandbox image installs computer-use's runtime dependencies with
// `npm ci` from docker/package-lock.json (the root lockfile covers the whole
// workspace and can't be used there). This writes that lockfile the one way
// it is meant to be made: a fresh `npm install --package-lock-only` of
// computer-use's package.json, alone in a scratch directory, so it resolves
// exactly what the Dockerfile's `npm ci` will see. Then it runs deps:check's
// docker-lockfile check (each runtime dependency at the version the root
// lockfile gives computer-use).
//
//   npm run deps:docker-lock
//
// Run it after any change to computer-use's dependency ranges, and after the
// root lockfile moves one of them. `npm run version:sync` keeps only its
// `version` in step.
// ─────────────────────────────────────────────────────────────────────

import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DOCKER_LOCK, readVersionState } from "./versions.mjs";
import { dockerLockErrors } from "./check-published-deps.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const scratch = mkdtempSync(join(tmpdir(), "cb-docker-lock-"));
try {
  copyFileSync(join(ROOT, "packages/computer-use/package.json"), join(scratch, "package.json"));
  execFileSync("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], {
    cwd: scratch,
    stdio: ["ignore", "ignore", "inherit"],
  });
  copyFileSync(join(scratch, "package-lock.json"), join(ROOT, DOCKER_LOCK));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
const errors = dockerLockErrors(readVersionState(ROOT));
if (errors.length) {
  console.error(`Wrote ${DOCKER_LOCK}, but it still disagrees with the root lockfile:\n${errors.map((e) => `  • ${e}`).join("\n")}`);
  process.exit(1);
}
console.log(`Wrote ${DOCKER_LOCK}.`);
