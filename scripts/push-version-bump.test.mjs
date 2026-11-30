/**
 * The publish workflow's bump job (scripts/push-version-bump.mjs), against a
 * real git remote (a bare repo) and a tiny repo with this one's shape. npm's
 * registry is pointed at a closed port throughout, so the lock-only refresh
 * has to resolve the new drawlatch pins to the workspace, not the registry
 * (npm would look up backend's pin there if the workspace didn't satisfy it).
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { bumpDecision, bumpMessage, escapeCommandData, pushVersionBump } from "./push-version-bump.mjs";
import { DOCKER_LOCK, DRAWLATCH, readVersionState, versionDriftErrors } from "./versions.mjs";

const CU = "@wolpertingerlabs/computer-use";

describe("escapeCommandData", () => {
  it("escapes %, CR and LF the way the runner unescapes them", () => {
    expect(escapeCommandData("100% done\r\nnext\nline %0A")).toBe("100%25 done%0D%0Anext%0Aline %250A");
  });
});

describe("bumpDecision", () => {
  it("bumps only when main is below the next version", () => {
    expect(bumpDecision("1.0.71", "1.0.72")).toBe("bump");
    expect(bumpDecision("1.0.0-alpha.70", "1.0.0")).toBe("bump");
    expect(bumpDecision("1.0.72", "1.0.72")).toBe("skip");
    expect(bumpDecision("1.0.73", "1.0.72")).toBe("skip");
    expect(bumpDecision("1.0.72", "1.0.72-rc.1")).toBe("skip");
  });
});

// An unreachable registry, so any lookup fails fast instead of passing by luck.
const NPM_ENV = { npm_config_registry: "http://127.0.0.1:9/", npm_config_fetch_retries: "0", npm_config_audit: "false", npm_config_fund: "false" };
const savedEnv = {};
beforeAll(() => {
  for (const [k, v] of Object.entries(NPM_ENV)) [savedEnv[k], process.env[k]] = [process.env[k], v];
});
afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv))
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
});

const dirs = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const sh = (cwd, cmd, args) => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const gitIn =
  (cwd) =>
  (...args) =>
    sh(cwd, "git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args]);

/** A bare `origin` whose main holds a repo shaped like this one at `from`, and a clone of it (the job's checkout). */
function fixture(from = "1.0.71") {
  const base = mkdtempSync(join(tmpdir(), "cb-bump-"));
  dirs.push(base);
  const origin = join(base, "origin.git");
  const seed = join(base, "seed");
  sh(base, "git", ["init", "-q", "--bare", "-b", "main", origin]);
  const files = {
    ".npmrc": "git-tag-version=false\n",
    "package.json": {
      name: "@wolpertingerlabs/callboard",
      version: from,
      private: true,
      workspaces: ["shared", "backend", "packages/computer-use", "packages/drawlatch"],
      scripts: { version: "echo the version lifecycle script must not run && exit 1" },
      dependencies: { [DRAWLATCH]: from },
    },
    "backend/package.json": { name: "callboard-backend", private: true, dependencies: { [CU]: "*", [DRAWLATCH]: from, shared: "*" } },
    "shared/package.json": { name: "shared", private: true },
    "packages/computer-use/package.json": { name: CU, version: from },
    "packages/drawlatch/package.json": { name: DRAWLATCH, version: from },
    [DOCKER_LOCK]: { name: CU, version: from, lockfileVersion: 3, requires: true, packages: { "": { name: CU, version: from } } },
    "README.md": "untouched\n",
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(seed, path)), { recursive: true });
    writeFileSync(join(seed, path), typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`);
  }
  sh(seed, "npm", ["install", "--package-lock-only", "--ignore-scripts"]);
  const git = gitIn(seed);
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "fixture");
  git("remote", "add", "origin", origin);
  git("push", "-q", "origin", "main");
  const work = join(base, "work");
  sh(base, "git", ["clone", "-q", origin, work]);
  return { base, origin, seed, work };
}

const bump = (work, next, opts = {}) => pushVersionBump({ cwd: work, next, sleep: () => {}, ...opts });
const show = (origin, path) => JSON.parse(sh(origin, "git", ["show", `main:${path}`]));

describe("pushVersionBump", () => {
  it("bumps main everywhere, offline, touching only the manifests and lockfiles", () => {
    const { origin, work } = fixture();
    const before = sh(origin, "git", ["rev-parse", "main"]);

    const result = bump(work, "1.0.72");

    expect(result).toMatchObject({ action: "bump", from: "1.0.71", to: "1.0.72", attempts: 1 });
    expect(sh(origin, "git", ["rev-parse", "main"])).toBe(result.commit);
    expect(sh(origin, "git", ["rev-parse", "main^"])).toBe(before);
    expect(sh(origin, "git", ["log", "-1", "--format=%an <%ae>%n%s", "main"])).toBe(
      `github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com>\n${bumpMessage("1.0.72")}`,
    );
    expect(sh(origin, "git", ["diff", "--name-only", "main^", "main"]).split("\n").sort()).toEqual(
      [
        "backend/package.json",
        DOCKER_LOCK,
        "package-lock.json",
        "package.json",
        "packages/computer-use/package.json",
        "packages/drawlatch/package.json",
      ].sort(),
    );

    // Everything at 1.0.72, as deps:check would see it.
    const state = readVersionState(work);
    expect(state.version).toBe("1.0.72");
    expect(versionDriftErrors(state)).toEqual([]);
    // Both pins resolve to the workspace (one hoisted link), not a registry
    // tarball. The registry is unreachable here, and npm does go to it for a
    // workspace's (backend's) pin that the drawlatch workspace doesn't satisfy,
    // so this only passes because syncVersions moved the workspace first.
    const lock = show(origin, "package-lock.json");
    expect(lock.packages[`node_modules/${DRAWLATCH}`]).toEqual({ resolved: "packages/drawlatch", link: true });
    expect(lock.packages[`backend/node_modules/${DRAWLATCH}`]).toBeUndefined();
    expect(lock.packages["packages/drawlatch"].version).toBe("1.0.72");
    expect(lock.packages.backend.dependencies[DRAWLATCH]).toBe("1.0.72");
    expect(JSON.stringify(lock)).not.toMatch(/registry|127\.0\.0\.1/);
    expect(sh(origin, "git", ["tag"])).toBe("");
  }, 60_000);

  it("names the commit after the version npm wrote, not the raw input", () => {
    // The release plan refuses these; this is the belt to its braces.
    const { origin, work } = fixture();
    const result = bump(work, "1.0.73+build.5");
    expect(result).toMatchObject({ action: "bump", from: "1.0.71", to: "1.0.73" });
    expect(sh(origin, "git", ["log", "-1", "--format=%s", "main"])).toBe(bumpMessage("1.0.73"));
    expect(show(origin, "package.json").version).toBe("1.0.73");
    expect(versionDriftErrors(readVersionState(work))).toEqual([]);
  }, 60_000);

  it("is idempotent: a second run, or main already past the next version, skips", () => {
    const { origin, work } = fixture();
    bump(work, "1.0.72");
    const tip = sh(origin, "git", ["rev-parse", "main"]);
    expect(bump(work, "1.0.72")).toEqual({ action: "skip", current: "1.0.72" });
    expect(bump(work, "1.0.72-rc.1")).toEqual({ action: "skip", current: "1.0.72" });
    expect(sh(origin, "git", ["rev-parse", "main"])).toBe(tip);
  }, 60_000);

  it("bumps main's current tip, not the commit the job checked out", () => {
    const { origin, seed, work } = fixture();
    const git = gitIn(seed);
    writeFileSync(join(seed, "README.md"), "moved on\n");
    git("commit", "-qam", "later work");
    git("push", "-q", "origin", "main");
    const moved = sh(origin, "git", ["rev-parse", "main"]);

    const result = bump(work, "1.0.72");
    expect(result.attempts).toBe(1);
    expect(sh(origin, "git", ["rev-parse", "main^"])).toBe(moved);
    expect(sh(origin, "git", ["show", "main:README.md"])).toBe("moved on");
  }, 60_000);

  it("retries when main moves between its fetch and its push", () => {
    const { origin, seed, work } = fixture();
    const git = gitIn(seed);
    let racer;
    const result = bump(work, "1.0.72", {
      beforePush: (attempt) => {
        if (attempt !== 1) return;
        writeFileSync(join(seed, "README.md"), "raced\n");
        git("commit", "-qam", "racing commit");
        git("push", "-q", "origin", "main");
        racer = git("rev-parse", "HEAD");
      },
    });
    expect(result).toMatchObject({ action: "bump", attempts: 2 });
    expect(sh(origin, "git", ["rev-parse", "main"])).toBe(result.commit);
    expect(sh(origin, "git", ["rev-parse", "main^"])).toBe(racer);
    expect(sh(origin, "git", ["show", "main:README.md"])).toBe("raced");
    expect(show(origin, "package.json").version).toBe("1.0.72");
  }, 60_000);

  it("gives up after the last attempt, leaving main alone", () => {
    const { origin, seed, work } = fixture();
    const git = gitIn(seed);
    const result = () =>
      bump(work, "1.0.72", {
        attempts: 2,
        beforePush: (attempt) => {
          writeFileSync(join(seed, "README.md"), `race ${attempt}\n`);
          git("commit", "-qam", `race ${attempt}`);
          git("push", "-q", "origin", "main");
        },
      });
    expect(result).toThrow(/pushing to main failed 2 times/);
    expect(show(origin, "package.json").version).toBe("1.0.71");
  }, 60_000);

  it("refuses a next version that isn't semver", () => {
    expect(() => pushVersionBump({ cwd: "/nonexistent", next: "v1.0.72" })).toThrow(/isn't a semver version/);
  });
});
