/**
 * Daemon git runs inert (git-inert.ts): nothing a repository configures for
 * itself gets to run a program.
 *
 * Every case is a pair. First a **positive control** — the same operation
 * through raw `git`, on an identically armed repository — must leave the
 * marker; a control that fails means the fixture is broken, not that the
 * code under test works. Then the public function, on its own copy, must not.
 * Every armed command is `touch <marker>; cat` (or as close as the vector
 * allows), so content still flows when a control does run it.
 *
 * Runs with no system config and a temp global one: the developer's own
 * (git-lfs, say) would otherwise change what runs.
 */
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), "callboard-git-inert-")));
const globalConfig = join(tmpRoot, "gitconfig");
writeFileSync(globalConfig, "");
const savedEnv = { nosystem: process.env.GIT_CONFIG_NOSYSTEM, global: process.env.GIT_CONFIG_GLOBAL };
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_CONFIG_GLOBAL = globalConfig;

const {
  checkWorktreeClean,
  discardCreatedWorktree,
  ensureWorktreeDetailed,
  getGitDiffStructured,
  getGitFileDiff,
  hasUncommittedChanges,
  resolveBranch,
  switchBranch,
} = await import("./git.js");
const inert = await import("./git-inert.js");
/** The environment every test starts from; tests that set `GIT_*` get it back in afterEach. */
const baseEnv = { ...process.env };

afterAll(() => {
  for (const [k, v] of [
    ["GIT_CONFIG_NOSYSTEM", savedEnv.nosystem],
    ["GIT_CONFIG_GLOBAL", savedEnv.global],
  ] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(tmpRoot, { recursive: true, force: true });
});

afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in baseEnv)) delete process.env[k];
  Object.assign(process.env, baseEnv);
  writeFileSync(globalConfig, "");
  inert.__setGitVersionForTest(undefined);
  inert.__setInertClockForTest(undefined);
  inert.__clearInertCacheForTest();
});

/** Raw git, none of the daemon's protections — the control. */
function raw(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, encoding: "utf8", stdio: "pipe" });
}
/** Raw git that may exit non-zero (a control whose command fails after running the vector). */
function rawLoose(cwd: string, args: string[]): void {
  try {
    raw(cwd, args);
  } catch {
    // The marker is the assertion, not the exit code.
  }
}

let seq = 0;
const markerDir = join(tmpRoot, "markers");
mkdirSync(markerDir);
const newMarker = (name: string) => join(markerDir, `${seq++}-${name}`);
/**
 * A filter command that leaves `marker` and passes content through. A script,
 * so the value needs no quoting whether it is set with `git config` or written
 * into a config file by hand.
 */
function touchCat(marker: string): string {
  const script = `${marker}.sh`;
  writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\ncat\n`);
  chmodSync(script, 0o755);
  return script;
}

/**
 * A repository (in its own parent dir, so derived worktree paths don't
 * collide): `tracked.txt` under `filter=audit diff=audit`, committed on `main`,
 * and a branch `other` where it reads "other".
 */
function mk(name: string, attrs = "tracked.txt filter=audit diff=audit\n"): string {
  const dir = join(mkdtempSync(join(tmpRoot, `${name}-`)), "repo");
  execFileSync("git", ["init", "-q", "-b", "main", dir], { stdio: "pipe" });
  writeFileSync(join(dir, "tracked.txt"), "hello\n");
  writeFileSync(join(dir, ".gitattributes"), attrs);
  raw(dir, ["add", "-A"]);
  raw(dir, ["commit", "-qm", "init"]);
  raw(dir, ["checkout", "-q", "-b", "other"]);
  writeFileSync(join(dir, "tracked.txt"), "other\n");
  raw(dir, ["commit", "-qam", "other"]);
  raw(dir, ["checkout", "-q", "main"]);
  return dir;
}

interface Armed {
  dir: string;
  marker: string;
}
/** Two identically armed repositories: one for the control, one for the subject. */
function pair(name: string, arm: (dir: string, marker: string) => void, attrs?: string): { control: Armed; subject: Armed } {
  const make = (role: string): Armed => {
    const dir = mk(`${name}-${role}`, attrs);
    const marker = newMarker(`${name}-${role}`);
    arm(dir, marker);
    return { dir, marker };
  };
  return { control: make("control"), subject: make("subject") };
}

function hook(dir: string, name: string, marker: string): void {
  const hooks = join(dir, ".git", "hooks");
  mkdirSync(hooks, { recursive: true });
  writeFileSync(join(hooks, name), `#!/bin/sh\ntouch "${marker}"\n`);
  chmodSync(join(hooks, name), 0o755);
}
const setLocal = (dir: string, key: string, value: string) => raw(dir, ["config", key, value]);
/** Point `main` at a commit carrying a (bogus) signature, so anything that verifies runs the signature program. */
function signedCommit(dir: string, armor = "PGP SIGNATURE"): void {
  const tree = raw(dir, ["rev-parse", "HEAD^{tree}"]).trim();
  // git picks the verifier by this armor, not by gpg.format.
  const [begin, end] = armor === "SIGNED MESSAGE" ? ["BEGIN SIGNED MESSAGE", "END SIGNED MESSAGE"] : [`BEGIN ${armor}`, `END ${armor}`];
  const body = `tree ${tree}\nauthor t <t@t> 1 +0000\ncommitter t <t@t> 1 +0000\ngpgsig -----${begin}-----\n \n abc\n -----${end}-----\n\nsigned\n`;
  const commit = execFileSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], { cwd: dir, input: body, encoding: "utf8" }).trim();
  raw(dir, ["update-ref", "refs/heads/main", commit]);
}
/** A signature program that leaves `marker` and fails. */
function gpgMarker(marker: string): string {
  const script = `${marker}.gpg.sh`;
  writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
  chmodSync(script, 0o755);
  return script;
}
/** Make tracked.txt stat-dirty without changing it, so status refreshes it (and runs clean). */
function touchTracked(dir: string): void {
  const t = new Date(Date.now() + 5000);
  utimesSync(join(dir, "tracked.txt"), t, t);
}
const sibling = (dir: string, name: string) => join(dirname(dir), name);
const branchExists = (dir: string, branch: string) => {
  try {
    raw(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
};

/** Control first (marker must exist), then subject (marker must not). */
async function expectInert(p: { control: Armed; subject: Armed }, control: (dir: string) => void, subject: (dir: string) => unknown): Promise<void> {
  control(p.control.dir);
  expect(existsSync(p.control.marker), "positive control did not fire — fixture is broken").toBe(true);
  await subject(p.subject.dir);
  expect(existsSync(p.subject.marker), "the daemon's git ran the repository's command").toBe(false);
}

const worktreeAdd = (branch: string) => (dir: string) => raw(dir, ["worktree", "add", "-q", "-b", branch, sibling(dir, "control-wt"), "main"]);

describe("hooks do not run", () => {
  it("post-checkout: ensureWorktreeDetailed", async () => {
    const p = pair("post-checkout", (d, m) => hook(d, "post-checkout", m));
    await expectInert(p, worktreeAdd("feat/x"), async (dir) => {
      const wt = await ensureWorktreeDetailed(dir, "feat/x", true, "main");
      expect(readFileSync(join(wt.path, "tracked.txt"), "utf8")).toBe("hello\n");
    });
  });

  it("reference-transaction: discardCreatedWorktree(branch)", async () => {
    const p = pair("ref-tx", (d, m) => {
      raw(d, ["branch", "feat/gone"]);
      hook(d, "reference-transaction", m);
    });
    await expectInert(
      p,
      (dir) => raw(dir, ["branch", "-D", "feat/gone"]),
      async (dir) => {
        await discardCreatedWorktree(dir, sibling(dir, "never-made"), "feat/gone");
        expect(branchExists(dir, "feat/gone")).toBe(false);
      },
    );
  });

  it("post-index-change: hasUncommittedChanges", async () => {
    const p = pair("post-index", (d, m) => {
      hook(d, "post-index-change", m);
      touchTracked(d);
    });
    await expectInert(
      p,
      (dir) => raw(dir, ["status", "--porcelain"]),
      (dir) => expect(hasUncommittedChanges(dir)).toBe(false),
    );
  });
});

describe("filters a repository defines do not run", () => {
  it("smudge: ensureWorktreeDetailed, content intact", async () => {
    const p = pair("smudge-wt", (d, m) => setLocal(d, "filter.audit.smudge", touchCat(m)));
    await expectInert(p, worktreeAdd("feat/s"), async (dir) => {
      const wt = await ensureWorktreeDetailed(dir, "feat/s", true, "main");
      expect(readFileSync(join(wt.path, "tracked.txt"), "utf8")).toBe("hello\n");
    });
  });

  it("smudge: switchBranch", async () => {
    const p = pair("smudge-switch", (d, m) => setLocal(d, "filter.audit.smudge", touchCat(m)));
    await expectInert(
      p,
      (dir) => raw(dir, ["checkout", "-q", "other"]),
      (dir) => {
        expect(switchBranch(dir, "other", false)).toBeNull();
        expect(readFileSync(join(dir, "tracked.txt"), "utf8")).toBe("other\n");
      },
    );
  });

  it("smudge with required=true does not fail the checkout closed", async () => {
    const p = pair("smudge-required", (d, m) => {
      setLocal(d, "filter.audit.smudge", touchCat(m));
      setLocal(d, "filter.audit.clean", touchCat(m));
      setLocal(d, "filter.audit.required", "true");
    });
    await expectInert(
      p,
      (dir) => raw(dir, ["checkout", "-q", "other"]),
      (dir) => expect(switchBranch(dir, "other", false)).toBeNull(),
    );
  });

  const status = (dir: string) => raw(dir, ["status", "--porcelain"]);
  const cleanArm = (d: string, m: string) => {
    setLocal(d, "filter.audit.clean", touchCat(m));
    // Same size as "hello\n": git has to read (and clean) it to see the change.
    writeFileSync(join(d, "tracked.txt"), "HELLO\n");
  };
  it("clean: checkWorktreeClean", async () => {
    await expectInert(pair("clean-cwc", cleanArm), status, (dir) => expect(checkWorktreeClean(dir)).toMatchObject({ uncommittedChanges: true }));
  });
  it("clean: hasUncommittedChanges", async () => {
    await expectInert(pair("clean-huc", cleanArm), status, (dir) => expect(hasUncommittedChanges(dir)).toBe(true));
  });
  it("clean: getGitDiffStructured", async () => {
    await expectInert(pair("clean-diff", cleanArm), status, async (dir) => {
      const files = await getGitDiffStructured(dir);
      expect(files.find((f) => f.filename === "tracked.txt")?.diff).toContain("+HELLO");
    });
  });

  it("process: ensureWorktreeDetailed", async () => {
    const p = pair("process", (d, m) => setLocal(d, "filter.audit.process", `sh -c 'touch "${m}"; exit 1'`));
    await expectInert(
      p,
      (dir) => rawLoose(dir, ["worktree", "add", "-q", "-b", "feat/p", sibling(dir, "control-wt"), "main"]),
      async (dir) => {
        const wt = await ensureWorktreeDetailed(dir, "feat/p", true, "main");
        expect(readFileSync(join(wt.path, "tracked.txt"), "utf8")).toBe("hello\n");
      },
    );
  });

  it("a filter whose name contains '=' (unaddressable by -c): ensureWorktreeDetailed", async () => {
    const p = pair(
      "odd-name",
      (d, m) => writeFileSync(join(d, ".git", "config"), readFileSync(join(d, ".git", "config"), "utf8") + `[filter "Odd=Name"]\n\tsmudge = ${touchCat(m)}\n`),
      "tracked.txt filter=Odd=Name\n",
    );
    await expectInert(p, worktreeAdd("feat/odd"), (dir) => ensureWorktreeDetailed(dir, "feat/odd", true, "main"));
  });

  it("a filter defined through include.path: ensureWorktreeDetailed", async () => {
    const p = pair("include", (d, m) => {
      const inc = sibling(d, "included.gitconfig");
      writeFileSync(inc, `[filter "audit"]\n\tsmudge = ${touchCat(m)}\n`);
      setLocal(d, "include.path", inc);
    });
    await expectInert(p, worktreeAdd("feat/inc"), (dir) => ensureWorktreeDetailed(dir, "feat/inc", true, "main"));
  });

  it("a repository's override of a trusted global driver is replaced by the global value, not blanked", async () => {
    writeFileSync(globalConfig, `[filter "audit"]\n\tclean = cat\n\tsmudge = cat\n`);
    const p = pair("restore", (d, m) => {
      setLocal(d, "filter.audit.clean", touchCat(m));
      touchTracked(d);
    });
    await expectInert(p, status, (dir) => {
      expect(hasUncommittedChanges(dir)).toBe(false);
      const env = inert.inertInvocationSync(dir, ["status"]).env!;
      const i = Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, n) => n).find((n) => env[`GIT_CONFIG_KEY_${n}`] === "filter.audit.clean");
      expect(env[`GIT_CONFIG_VALUE_${i}`]).toBe("cat");
      // The operator's driver has no `required`, so the override turns it off rather than leaving git's default.
      expect(Object.entries(env).some(([k, v]) => k.startsWith("GIT_CONFIG_KEY_") && v === "filter.audit.required")).toBe(true);
    });
  });
});

describe("a bare repository (no .git to find) is still enumerated", () => {
  it("smudge: ensureWorktreeDetailed from a bare repository", async () => {
    const bare = (role: string): Armed => {
      const src = mk(`bare-src-${role}`);
      const dir = sibling(src, "bare.git");
      raw(dirname(src), ["clone", "-q", "--bare", src, dir]);
      const marker = newMarker(`bare-${role}`);
      setLocal(dir, "filter.audit.smudge", touchCat(marker));
      return { dir, marker };
    };
    const p = { control: bare("control"), subject: bare("subject") };
    await expectInert(p, worktreeAdd("feat/bare"), async (dir) => {
      const wt = await ensureWorktreeDetailed(dir, "feat/bare", true, "main");
      expect(readFileSync(join(wt.path, "tracked.txt"), "utf8")).toBe("hello\n");
    });
  });
});

describe("fsmonitor does not run", () => {
  const arm = (d: string, m: string) => setLocal(d, "core.fsmonitor", `sh -c 'touch "${m}"; exit 1' #`);
  const status = (dir: string) => raw(dir, ["status", "--porcelain"]);
  it("checkWorktreeClean", async () => {
    await expectInert(pair("fsm-cwc", arm), status, (dir) => expect(checkWorktreeClean(dir).clean).toBe(true));
  });
  it("getGitDiffStructured", async () => {
    await expectInert(pair("fsm-diff", arm), status, async (dir) => expect(await getGitDiffStructured(dir)).toEqual([]));
  });
});

describe("external diff and textconv do not run", () => {
  const changed = (d: string) => writeFileSync(join(d, "tracked.txt"), "changed\n");
  const diff = (dir: string) => raw(dir, ["diff"]);
  const hasInternalDiff = async (dir: string) =>
    expect((await getGitDiffStructured(dir)).find((f) => f.filename === "tracked.txt")?.diff).toContain("+changed");

  it("diff.external: getGitDiffStructured", async () => {
    const p = pair("ext", (d, m) => {
      setLocal(d, "diff.external", `sh -c 'touch "${m}"' #`);
      changed(d);
    });
    await expectInert(p, diff, hasInternalDiff);
  });

  it("a diff driver's command: getGitDiffStructured", async () => {
    const p = pair("drv", (d, m) => {
      setLocal(d, "diff.audit.command", `sh -c 'touch "${m}"' #`);
      changed(d);
    });
    await expectInert(p, diff, hasInternalDiff);
  });

  it("textconv set through .git/info/attributes: getGitDiffStructured", async () => {
    const p = pair("textconv", (d, m) => {
      mkdirSync(join(d, ".git", "info"), { recursive: true });
      writeFileSync(join(d, ".git", "info", "attributes"), "* diff=tc\n");
      setLocal(d, "diff.tc.textconv", `sh -c 'touch "${m}"; cat "$1"' -`);
      changed(d);
    });
    await expectInert(p, diff, hasInternalDiff);
  });

  it("diff.external on an untracked file's --no-index diff: getGitDiffStructured", async () => {
    const p = pair("ext-untracked", (d, m) => {
      setLocal(d, "diff.external", `sh -c 'touch "${m}"' #`);
      writeFileSync(join(d, "new.txt"), "fresh\n");
    });
    await expectInert(
      p,
      (dir) => rawLoose(dir, ["diff", "--no-index", "--", "/dev/null", "new.txt"]),
      async (dir) => expect((await getGitDiffStructured(dir)).find((f) => f.filename === "new.txt")?.diff).toContain("+fresh"),
    );
  });

  it("diff.external: getGitFileDiff", async () => {
    const p = pair("ext-file", (d, m) => {
      setLocal(d, "diff.external", `sh -c 'touch "${m}"' #`);
      changed(d);
    });
    await expectInert(p, diff, async (dir) => expect((await getGitFileDiff(dir, "tracked.txt")).diff).toContain("+changed"));
  });
});

describe("a submodule's own clean filter does not run from the superproject", () => {
  function superWithArmedSub(name: string, marker: string): string {
    const sub = mk(`${name}-subsrc`);
    const sup = mk(`${name}-super`);
    raw(sup, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "sub"]);
    raw(sup, ["commit", "-qm", "add sub"]);
    setLocal(join(sup, "sub"), "filter.audit.clean", touchCat(marker));
    writeFileSync(join(sup, "sub", "tracked.txt"), "HELLO\n");
    return sup;
  }
  const p = (name: string) => {
    const cm = newMarker(`${name}-control`);
    const sm = newMarker(`${name}-subject`);
    return { control: { dir: superWithArmedSub(`${name}-c`, cm), marker: cm }, subject: { dir: superWithArmedSub(`${name}-s`, sm), marker: sm } };
  };
  const status = (dir: string) => raw(dir, ["status", "--porcelain"]);
  it("checkWorktreeClean", async () => {
    await expectInert(p("sub-cwc"), status, (dir) => checkWorktreeClean(dir));
  });
  it("getGitDiffStructured", async () => {
    await expectInert(p("sub-diff"), status, (dir) => getGitDiffStructured(dir));
  });
});

describe("a submodule's inline diff does not run the submodule's external diff or textconv", () => {
  /**
   * A superproject whose submodule pointer moved (unstaged, or staged with
   * `cached`), with `diff.submodule=diff` in `where` and the submodule's own
   * config armed with `vector`.
   */
  function superWithMovedSub(name: string, marker: string, opts: { vector: "external" | "textconv"; where: "repo" | "global"; cached: boolean }): string {
    const sub = mk(`${name}-subsrc`);
    const sup = mk(`${name}-super`);
    raw(sup, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "sub"]);
    raw(sup, ["commit", "-qm", "add sub"]);
    const inSub = join(sup, "sub");
    writeFileSync(join(inSub, "tracked.txt"), "moved\n");
    raw(inSub, ["commit", "-qam", "move"]);
    if (opts.cached) raw(sup, ["add", "sub"]);
    if (opts.where === "repo") setLocal(sup, "diff.submodule", "diff");
    if (opts.vector === "external") setLocal(inSub, "diff.external", `sh -c 'touch "${marker}"' #`);
    else {
      const info = join(raw(inSub, ["rev-parse", "--absolute-git-dir"]).trim(), "info");
      mkdirSync(info, { recursive: true });
      writeFileSync(join(info, "attributes"), "* diff=tc\n");
      setLocal(inSub, "diff.tc.textconv", `sh -c 'touch "${marker}"; cat "$1"' -`);
    }
    return sup;
  }
  for (const vector of ["external", "textconv"] as const) {
    for (const where of ["repo", "global"] as const) {
      for (const cached of [false, true]) {
        it(`${vector}, diff.submodule=diff in ${where} config, ${cached ? "staged" : "unstaged"} pointer: getGitDiffStructured`, async () => {
          if (where === "global") writeFileSync(globalConfig, "[diff]\n\tsubmodule = diff\n");
          const name = `subdiff-${vector}-${where}-${cached ? "c" : "w"}`;
          const cm = newMarker(`${name}-control`);
          const sm = newMarker(`${name}-subject`);
          const p = {
            control: { dir: superWithMovedSub(`${name}-c`, cm, { vector, where, cached }), marker: cm },
            subject: { dir: superWithMovedSub(`${name}-s`, sm, { vector, where, cached }), marker: sm },
          };
          await expectInert(
            p,
            (dir) => raw(dir, cached ? ["diff", "--cached"] : ["diff"]),
            async (dir) => expect((await getGitDiffStructured(dir)).map((f) => f.filename)).toContain("sub"),
          );
        });
      }
    }
  }
});

describe("the work tree is the checkout's own", () => {
  it("core.worktree cannot send switchBranch's checkout elsewhere", async () => {
    const p = pair("core-worktree", (d) => {
      const victim = sibling(d, "victim");
      mkdirSync(victim);
      setLocal(d, "core.worktree", victim);
    });
    const victimOf = (dir: string) => sibling(dir, "victim");
    raw(p.control.dir, ["checkout", "-q", "other"]);
    expect(readdirSync(victimOf(p.control.dir)), "positive control did not write outside the repo").toContain("tracked.txt");

    expect(switchBranch(p.subject.dir, "other", false)).toBeNull();
    expect(readdirSync(victimOf(p.subject.dir))).toEqual([]);
    expect(readFileSync(join(p.subject.dir, "tracked.txt"), "utf8")).toBe("other\n");
  });
});

describe("conditional includes refuse a checkout", () => {
  it("includeIf onbranch:<new>: resolveBranch returns unsafe_repo_config and leaves nothing behind", async () => {
    const p = pair("includeif", (d, m) => {
      const inc = sibling(d, "onbranch.gitconfig");
      writeFileSync(inc, `[filter "audit"]\n\tsmudge = ${touchCat(m)}\n`);
      setLocal(d, "includeIf.onbranch:feat/cond.path", inc);
    });
    await expectInert(p, worktreeAdd("feat/cond"), async (dir) => {
      const result = await resolveBranch({ folder: dir, newBranch: "feat/cond", baseBranch: "main", useWorktree: true });
      expect(result).toMatchObject({ ok: false, error: "unsafe_repo_config", folder: dir });
      if (!result.ok) expect(result.message).toMatch(/conditional include/);
      expect(existsSync(sibling(dir, "repo.feat-cond"))).toBe(false);
      expect(branchExists(dir, "feat/cond")).toBe(false);
    });
  });

  it("does not refuse a status in the same repository", () => {
    const dir = mk("includeif-status");
    setLocal(dir, "includeIf.onbranch:nope.path", sibling(dir, "missing.gitconfig"));
    expect(hasUncommittedChanges(dir)).toBe(false);
  });
});

describe("the listing cache", () => {
  const later = () => inert.__setInertClockForTest(() => Date.now() + 60_000);

  it("is reused while nothing changed, and re-read when .git/config does", () => {
    later();
    const dir = mk("cache-config");
    const before = inert.inertStats.enumerations;
    hasUncommittedChanges(dir);
    hasUncommittedChanges(dir);
    expect(inert.inertStats.enumerations - before).toBe(1);

    // Control on an identical repo, then arm the cached one.
    const control = mk("cache-config-control");
    const cm = newMarker("cache-control");
    cleanArmFor(control, cm);
    raw(control, ["status", "--porcelain"]);
    expect(existsSync(cm)).toBe(true);

    const m = newMarker("cache-subject");
    cleanArmFor(dir, m);
    expect(hasUncommittedChanges(dir)).toBe(true);
    expect(existsSync(m)).toBe(false);
    expect(inert.inertStats.enumerations - before).toBe(2);
  });

  it("is re-read when config.worktree changes", () => {
    later();
    const dir = mk("cache-wtconfig");
    setLocal(dir, "extensions.worktreeConfig", "true");
    hasUncommittedChanges(dir);
    const m = newMarker("cache-wtconfig");
    raw(dir, ["config", "--worktree", "filter.audit.clean", touchCat(m)]);
    writeFileSync(join(dir, "tracked.txt"), "HELLO\n");
    expect(hasUncommittedChanges(dir)).toBe(true);
    expect(existsSync(m)).toBe(false);
  });

  it("is re-read when HEAD changes (onbranch conditions read it)", () => {
    later();
    const dir = mk("cache-head");
    const before = inert.inertStats.enumerations;
    hasUncommittedChanges(dir);
    raw(dir, ["symbolic-ref", "HEAD", "refs/heads/other"]);
    hasUncommittedChanges(dir);
    expect(inert.inertStats.enumerations - before).toBe(2);
  });

  it("is not kept for a config changed within the racy window", () => {
    const dir = mk("cache-racy");
    const before = inert.inertStats.enumerations;
    hasUncommittedChanges(dir);
    hasUncommittedChanges(dir);
    expect(inert.inertStats.enumerations - before).toBe(2);
  });

  it("is not kept for a config that includes another file", () => {
    later();
    const dir = mk("cache-include");
    setLocal(dir, "include.path", sibling(dir, "inc.gitconfig"));
    const before = inert.inertStats.enumerations;
    hasUncommittedChanges(dir);
    hasUncommittedChanges(dir);
    expect(inert.inertStats.enumerations - before).toBe(2);
  });

  it("shares one listing between concurrent async calls (the per-file diff fan-out)", async () => {
    later();
    const dir = mk("cache-flight");
    for (let i = 0; i < 6; i++) writeFileSync(join(dir, `u${i}.txt`), `${i}\n`);
    const before = inert.inertStats.enumerations;
    await getGitDiffStructured(dir);
    expect(inert.inertStats.enumerations - before).toBe(1);
    await getGitDiffStructured(dir);
    expect(inert.inertStats.enumerations - before).toBe(1);
  });

  it("refs-only calls never list the config", () => {
    const dir = mk("cache-refs");
    const before = inert.inertStats.enumerations;
    switchBranch(dir, "other", false); // worktree list + show-ref run refs-tier; the checkout lists once
    expect(inert.inertStats.enumerations - before).toBe(1);
  });
});

function cleanArmFor(dir: string, marker: string): void {
  setLocal(dir, "filter.audit.clean", touchCat(marker));
  writeFileSync(join(dir, "tracked.txt"), "HELLO\n");
}

describe("the cache is keyed on the repository git actually uses", () => {
  const later = () => inert.__setInertClockForTest(() => Date.now() + 60_000);
  /** A repository with a `pkg/` subfolder holding a tracked, filtered file. */
  function monorepo(name: string): string {
    const dir = mk(name, "tracked.txt filter=audit diff=audit\npkg/*.txt filter=audit\n");
    mkdirSync(join(dir, "pkg"));
    writeFileSync(join(dir, "pkg", "a.txt"), "hello\n");
    raw(dir, ["add", "pkg"]);
    raw(dir, ["commit", "-qm", "pkg"]);
    return dir;
  }
  const armParent = (dir: string, marker: string) => {
    setLocal(dir, "filter.audit.clean", touchCat(marker));
    writeFileSync(join(dir, "pkg", "a.txt"), "HELLO\n");
  };

  it("a decoy empty .git/ in a subfolder neither freezes the key nor moves the pinned work tree", async () => {
    later();
    const control = monorepo("decoy-control");
    mkdirSync(join(control, "pkg", ".git"));
    const cm = newMarker("decoy-control");
    armParent(control, cm);
    raw(join(control, "pkg"), ["status", "--porcelain"]);
    expect(existsSync(cm), "positive control: git skips the decoy and runs the parent's filter").toBe(true);

    const dir = monorepo("decoy-subject");
    const pkg = join(dir, "pkg");
    mkdirSync(join(pkg, ".git"));
    await getGitDiffStructured(pkg); // primes whatever cache there is
    expect(inert.inertInvocationSync(pkg, ["status"]).env?.GIT_WORK_TREE).toBe(dir);
    const m = newMarker("decoy-subject");
    armParent(dir, m);
    const before = inert.inertStats.enumerations;
    const files = await getGitDiffStructured(pkg);
    expect(existsSync(m)).toBe(false);
    expect(inert.inertStats.enumerations - before).toBe(1);
    expect(files.map((f) => f.filename)).toContain("pkg/a.txt");
  });

  it("a symlinked cwd is located where git finds it (physically), not under its lexical parent", async () => {
    later();
    const mkLinked = (role: string) => {
      const real = monorepo(`link-real-${role}`);
      const outer = mk(`link-outer-${role}`);
      const link = join(outer, "link");
      symlinkSync(join(real, "pkg"), link);
      return { real, link };
    };
    const c = mkLinked("control");
    const cm = newMarker("link-control");
    armParent(c.real, cm);
    raw(c.link, ["status", "--porcelain"]);
    expect(existsSync(cm), "positive control").toBe(true);

    const s = mkLinked("subject");
    await getGitDiffStructured(s.link);
    const m = newMarker("link-subject");
    armParent(s.real, m);
    await getGitDiffStructured(s.link);
    expect(existsSync(m)).toBe(false);
    expect(inert.inertInvocationSync(s.link, ["status"]).env?.GIT_WORK_TREE).toBe(s.real);
  });

  /**
   * Each way a nested repository can stop counting as one for git's
   * discovery (`is_git_directory` / `validate_headref` / `commondir`), applied
   * after the cache already holds the nested repository's verdict. git then
   * falls back to the parent repository — whose filter must still not run.
   * Each returns its undo, so the temp tree can be removed.
   */
  const breakers: Array<[string, (gitDir: string) => () => void]> = [
    ["refs/ loses search permission", (g) => (chmodSync(join(g, "refs"), 0o600), () => chmodSync(join(g, "refs"), 0o755))],
    ["objects/ loses search permission", (g) => (chmodSync(join(g, "objects"), 0o600), () => chmodSync(join(g, "objects"), 0o755))],
    ["the .git directory loses search permission", (g) => (chmodSync(g, 0o600), () => chmodSync(g, 0o755))],
    ["HEAD becomes unreadable", (g) => (chmodSync(join(g, "HEAD"), 0o000), () => chmodSync(join(g, "HEAD"), 0o644))],
    ["HEAD holds garbage", (g) => (writeFileSync(join(g, "HEAD"), "garbage\n"), () => {})],
    ["HEAD becomes a symlink outside refs/", (g) => (rmSync(join(g, "HEAD")), symlinkSync("../elsewhere", join(g, "HEAD")), () => {})],
    [
      "a commondir file points at a directory with no objects/",
      (g) => {
        const empty = mkdtempSync(join(tmpRoot, "empty-common-"));
        writeFileSync(join(g, "commondir"), `${empty}\n`);
        return () => {};
      },
    ],
  ];
  const asRoot = process.getuid?.() === 0;
  for (const [label, breakIt] of breakers) {
    const needsPerms = label.includes("permission") || label.includes("unreadable");
    it.skipIf(asRoot && needsPerms)(
      `a nested repository that stops being valid (${label}) after the cache is filled falls back without a stale hit`,
      async () => {
        later();
        const nested = (role: string) => {
          const dir = monorepo(`nested-${role}-${label.replace(/[^a-z]+/gi, "-")}`);
          execFileSync("git", ["init", "-q", join(dir, "pkg")], { stdio: "pipe" });
          return dir;
        };
        const undo: Array<() => void> = [];
        try {
          const control = nested("control");
          const cm = newMarker("nested-control");
          armParent(control, cm);
          undo.push(breakIt(join(control, "pkg", ".git")));
          raw(join(control, "pkg"), ["status", "--porcelain"]);
          expect(existsSync(cm), "positive control: git falls back to the parent and runs its filter").toBe(true);

          const dir = nested("subject");
          const pkg = join(dir, "pkg");
          await getGitDiffStructured(pkg); // the nested repository's verdict, cached
          expect(inert.inertInvocationSync(pkg, ["status"]).env?.GIT_WORK_TREE).toBe(pkg);
          const m = newMarker("nested-subject");
          armParent(dir, m);
          undo.push(breakIt(join(pkg, ".git")));
          const before = inert.inertStats.enumerations;
          const files = await getGitDiffStructured(pkg);
          expect(existsSync(m)).toBe(false);
          expect(inert.inertStats.enumerations - before, "a stale cache hit").toBe(1);
          expect(files.map((f) => f.filename)).toContain("pkg/a.txt");
          expect(inert.inertInvocationSync(pkg, ["status"]).env?.GIT_WORK_TREE).toBe(dir);
        } finally {
          for (const u of undo) u();
        }
      },
    );
  }

  it("a directory between cwd and the checkout that looks like a git dir is never cached", () => {
    later();
    const dir = mk("bare-between");
    const mid = join(dir, "mid");
    const leaf = join(mid, "leaf");
    mkdirSync(leaf, { recursive: true });
    writeFileSync(join(mid, "HEAD"), "ref: refs/heads/main\n");
    mkdirSync(join(mid, "objects"));
    mkdirSync(join(mid, "refs"));
    const before = inert.inertStats.enumerations;
    for (let i = 0; i < 2; i++) {
      try {
        inert.inertInvocationSync(leaf, ["status"]);
      } catch {
        // Refusing is fine; caching is not.
      }
    }
    expect(inert.inertStats.enumerations - before).toBe(2);
  });
});

describe("classify and the injected flags", () => {
  it.each([
    [["status", "--porcelain"], "worktree", 0],
    [["-c", "core.quotePath=false", "diff", "--cached"], "worktree", 2],
    [["--no-optional-locks", "status"], "worktree", 1],
    [["-C", "/x", "ls-files"], "worktree", 2],
    [["frobnicate"], "worktree", 0],
    [["worktree", "remove", "x"], "worktree", 0],
    [["worktree", "add", "x"], "checkout", 0],
    [["checkout", "main"], "checkout", 0],
    [["worktree", "list", "--porcelain"], "refs", 0],
    [["for-each-ref"], "refs", 0],
    [["branch", "-D", "x"], "refs", 0],
  ] as const)("%j is %s", (args, tier, index) => {
    expect(inert.classify(args)).toMatchObject({ tier, index });
  });

  it("skips the neutral global options, applies -C, and refuses any other leading option", () => {
    const dir = mk("globals");
    const { args } = inert.inertInvocationSync(dir, ["--no-pager", "diff"]);
    expect(args.indexOf("--no-ext-diff")).toBe(args.indexOf("diff") + 1);
    for (const bad of [
      ["--git-dir=/x", "status"],
      ["--work-tree", "/x", "status"],
      ["--exec-path=/x", "status"],
      ["--bare", "for-each-ref"],
      ["-p", "diff"],
    ]) {
      expect(() => inert.classify(bad), bad.join(" ")).toThrow(/unsupported git global option/);
    }
    // -C: listed and pinned in the directory git will actually run in.
    const outside = mkdtempSync(join(tmpRoot, "not-a-repo-"));
    expect(inert.inertInvocationSync(outside, ["-C", dir, "status"]).env?.GIT_WORK_TREE).toBe(dir);
  });

  it("puts every call behind the fixed args and the injected flags before any --", () => {
    const dir = mk("flags");
    const { args } = inert.inertInvocationSync(dir, ["-c", "core.quotePath=false", "diff", "--cached", "--", "tracked.txt"]);
    // The caller's -c first, so the fixed args come later and win.
    expect(args.slice(0, 2)).toEqual(["-c", "core.quotepath=false"]);
    expect(args.slice(2, 2 + inert.GIT_FIXED_ARGS.length)).toEqual([...inert.GIT_FIXED_ARGS]);
    expect(args.indexOf("diff")).toBe(inert.GIT_FIXED_ARGS.length + 2);
    const dashdash = args.indexOf("--");
    for (const f of ["--no-ext-diff", "--no-textconv", "--ignore-submodules=dirty", "--submodule=short"]) {
      expect(args.indexOf(f)).toBeGreaterThan(args.indexOf("diff"));
      expect(args.indexOf(f)).toBeLessThan(dashdash);
    }
    expect(inert.inertInvocationSync(dir, ["checkout", "other"]).args).toContain("--no-recurse-submodules");
    expect(inert.inertInvocationSync(dir, ["status"]).env?.GIT_WORK_TREE).toBe(dir);
    expect(inert.inertInvocationSync(dir, ["checkout", "other"]).env?.GIT_LFS_SKIP_SMUDGE).toBe("1");
    expect(inert.inertInvocationSync(dir, ["for-each-ref"]).env.GIT_CONFIG_GLOBAL).toBe(globalConfig);
  });
});

describe("the daemon's own GIT_* environment is not inherited", () => {
  const later = () => inert.__setInertClockForTest(() => Date.now() + 60_000);
  const countFilter = (marker: string) => ({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "filter.audit.clean", GIT_CONFIG_VALUE_0: touchCat(marker) });
  const paramsFilter = (marker: string) => ({ GIT_CONFIG_PARAMETERS: `'filter.audit.clean=${touchCat(marker)}'` });
  const dirty = (dir: string) => writeFileSync(join(dir, "tracked.txt"), "HELLO\n");
  const hasInternalDiff = async (dir: string) => expect((await getGitDiffStructured(dir)).find((f) => f.filename === "tracked.txt")?.diff).toContain("+HELLO");

  it("a filter added through GIT_CONFIG_COUNT after a clean listing was cached: hasUncommittedChanges, getGitDiffStructured", async () => {
    later();
    const subject = mk("env-count-subject");
    hasUncommittedChanges(subject);
    await getGitDiffStructured(subject);
    const before = inert.inertStats.enumerations;

    const control = mk("env-count-control");
    const cm = newMarker("env-count-control");
    Object.assign(process.env, countFilter(cm));
    dirty(control);
    raw(control, ["status", "--porcelain"]);
    expect(existsSync(cm), "positive control did not fire — fixture is broken").toBe(true);

    const m = newMarker("env-count-subject");
    Object.assign(process.env, countFilter(m));
    dirty(subject);
    expect(hasUncommittedChanges(subject)).toBe(true);
    await hasInternalDiff(subject);
    expect(existsSync(m), "the daemon's git ran a filter from its inherited environment").toBe(false);
    expect(inert.inertStats.enumerations - before, "the cached listing is still used").toBe(0);
  });

  it("a filter in GIT_CONFIG_PARAMETERS, on an uncached call: hasUncommittedChanges, getGitDiffStructured", async () => {
    const control = mk("env-params-control");
    const subject = mk("env-params-subject");
    dirty(control);
    dirty(subject);
    const cm = newMarker("env-params-control");
    Object.assign(process.env, paramsFilter(cm));
    raw(control, ["status", "--porcelain"]);
    expect(existsSync(cm), "positive control did not fire — fixture is broken").toBe(true);

    const m = newMarker("env-params-subject");
    Object.assign(process.env, paramsFilter(m));
    expect(hasUncommittedChanges(subject)).toBe(true);
    await hasInternalDiff(subject);
    expect(existsSync(m), "the daemon's git ran a filter from its inherited environment").toBe(false);
  });

  it.each(["GIT_DIR", "GIT_COMMON_DIR"])("%s cannot send git to another repository's config", (name) => {
    /** A second repository whose own config arms the clean filter; returns its git dir. */
    const elsewhere = (role: string, marker: string) => {
      const other = mk(`env-${name}-${role}-other`);
      setLocal(other, "filter.audit.clean", touchCat(marker));
      return join(other, ".git");
    };
    // Every repository is made before the variable is set (it would redirect the fixture's own git too).
    const control = mk(`env-${name}-control`);
    const cm = newMarker(`env-${name}-control`);
    const controlOther = elsewhere("control", cm);
    const subject = mk(`env-${name}-subject`);
    const m = newMarker(`env-${name}-subject`);
    const subjectOther = elsewhere("subject", m);
    dirty(control);
    dirty(subject);

    process.env[name] = controlOther;
    rawLoose(control, ["status", "--porcelain"]);
    expect(existsSync(cm), "positive control did not fire — fixture is broken").toBe(true);

    process.env[name] = subjectOther;
    expect(hasUncommittedChanges(subject)).toBe(true);
    expect(existsSync(m), "the daemon's git used another repository's config").toBe(false);
    // And git agrees with the walk about which repository this is (refs tier too).
    const inv = inert.inertInvocationSync(subject, ["rev-parse", "--absolute-git-dir", "--git-common-dir"]);
    const [gitDir, commonDir] = execFileSync("git", inv.args, { cwd: subject, env: inv.env, encoding: "utf8" }).trim().split("\n");
    expect(gitDir).toBe(join(subject, ".git"));
    expect(resolve(subject, commonDir)).toBe(join(subject, ".git"));
  });

  it("GIT_INDEX_FILE cannot swap the index git compares against", () => {
    const dir = mk("env-index");
    process.env.GIT_INDEX_FILE = join(dirname(dir), "no-such-index");
    expect(raw(dir, ["status", "--porcelain"]).trim(), "positive control: raw git used the other index").not.toBe("");
    expect(hasUncommittedChanges(dir)).toBe(false);
  });

  it("no tier's env carries an inherited GIT_* variable but the three that choose the operator's config", () => {
    const dir = mk("env-tiers");
    Object.assign(process.env, {
      GIT_DIR: "/nonexistent",
      GIT_EXEC_PATH: "/nonexistent",
      GIT_CONFIG_PARAMETERS: "'x.y=z'",
      GIT_TRACE: "1",
      git_work_tree: "/nonexistent", // Windows reads environment names case-insensitively
      GIT_CONFIG_SYSTEM: "/nonexistent-system",
    });
    const ours = new Set(["GIT_WORK_TREE", "GIT_LFS_SKIP_SMUDGE"]);
    for (const args of [["for-each-ref"], ["status"], ["checkout", "other"]]) {
      const { env } = inert.inertInvocationSync(dir, args);
      const inherited = Object.keys(env).filter((k) => /^git_/i.test(k) && !ours.has(k));
      expect(inherited.sort(), args.join(" ")).toEqual(["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_SYSTEM"]);
      expect(env.GIT_CONFIG_GLOBAL).toBe(globalConfig);
    }
    expect(inert.inertInvocationSync(dir, ["status"]).env.GIT_WORK_TREE).toBe(dir);
    // And git still runs (it would not, with that GIT_DIR or GIT_EXEC_PATH).
    expect(hasUncommittedChanges(dir)).toBe(false);
    expect(inert.inertEnv().GIT_DIR).toBeUndefined();
  });

  it("a GIT_CONFIG_GLOBAL pointed at another path misses the cache, even when it stats the same", () => {
    later();
    const dir = mk("env-global");
    const before = inert.inertStats.enumerations;
    hasUncommittedChanges(dir);
    hasUncommittedChanges(dir);
    expect(inert.inertStats.enumerations - before).toBe(1);
    // A symlink to the same file: every stat in the key is identical, only the path differs.
    const link = join(dirname(dir), "gitconfig-link");
    symlinkSync(globalConfig, link);
    process.env.GIT_CONFIG_GLOBAL = link;
    hasUncommittedChanges(dir);
    expect(inert.inertStats.enumerations - before).toBe(2);
    const other = join(dirname(dir), "gitconfig-other");
    writeFileSync(other, "");
    process.env.GIT_CONFIG_GLOBAL = other;
    hasUncommittedChanges(dir);
    hasUncommittedChanges(dir);
    expect(inert.inertStats.enumerations - before).toBe(3);
  });
});

describe("the operator-config variables pass only when they mean what the cache assumes", () => {
  const later = () => inert.__setInertClockForTest(() => Date.now() + 60_000);

  it.each(["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM"])("a relative %s (resolved inside the repository) is not passed on", (name) => {
    // With the variable gone git reads HOME's config (or /etc/gitconfig): keep HOME empty.
    const home = mkdtempSync(join(tmpRoot, "home-"));
    const arm = (dir: string, marker: string) => {
      writeFileSync(join(dir, "rel.gitconfig"), `[filter "audit"]\n\tclean = ${touchCat(marker)}\n`);
      writeFileSync(join(dir, "tracked.txt"), "HELLO\n");
    };
    const control = mk(`rel-${name}-control`);
    const subject = mk(`rel-${name}-subject`);
    const cm = newMarker(`rel-${name}-control`);
    const m = newMarker(`rel-${name}-subject`);
    arm(control, cm);
    arm(subject, m);
    Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: home, [name]: "rel.gitconfig" });
    if (name === "GIT_CONFIG_SYSTEM") process.env.GIT_CONFIG_NOSYSTEM = "0";

    raw(control, ["status", "--porcelain"]);
    expect(existsSync(cm), "positive control: git read the repository's file as operator config").toBe(true);
    expect(inert.inertEnv()[name]).toBeUndefined();
    expect(hasUncommittedChanges(subject)).toBe(true);
    expect(existsSync(m), "the daemon's git trusted a repository file as operator config").toBe(false);
    process.env[name] = join(home, "abs.gitconfig");
    expect(inert.inertEnv()[name]).toBe(join(home, "abs.gitconfig"));
  });

  it("GIT_CONFIG_NOSYSTEM is read as git reads a boolean", () => {
    for (const v of ["1", "true", "YES", "on", "2", "1k"]) expect(inert.gitEnvBool(v), v).toBe(true);
    for (const v of [undefined, "", "0", "false", "No", "off", "OFF", "bogus"]) expect(inert.gitEnvBool(v), String(v)).toBe(false);
  });

  it.each([
    ["no", true],
    ["off", true],
    ["FALSE", true],
    ["", true],
    ["yes", false],
    ["1", false],
  ])("GIT_CONFIG_NOSYSTEM=%j: the system config is in the cache key: %s", (value, reads) => {
    later();
    const dir = mk("nosystem");
    const system = join(dirname(dir), "system.gitconfig");
    writeFileSync(system, "[x]\n\ty = 1\n");
    Object.assign(process.env, { GIT_CONFIG_SYSTEM: system, GIT_CONFIG_NOSYSTEM: value });
    // The control: whether git itself reads the system file under this value.
    expect(raw(dir, ["config", "--show-scope", "--list"]).includes("system\tx.y=1")).toBe(reads);
    const before = inert.inertStats.enumerations;
    hasUncommittedChanges(dir);
    hasUncommittedChanges(dir);
    expect(inert.inertStats.enumerations - before).toBe(1);
    writeFileSync(system, "[x]\n\ty = 22\n");
    hasUncommittedChanges(dir);
    expect(inert.inertStats.enumerations - before, "a changed system config re-lists exactly when git reads it").toBe(reads ? 2 : 1);
  });
});

describe("a caller's -c is limited to presentation keys, and goes before the fixed args", () => {
  it("-c core.hooksPath, in any case, cannot undo the fixed args", async () => {
    const hooks = (dir: string) => join(dir, ".git", "hooks");
    const p = pair("c-hooks", (d, m) => {
      hook(d, "post-index-change", m);
      touchTracked(d);
    });
    await expectInert(
      p,
      // The control: a later -c, differently cased, beats the fixed one.
      (dir) => raw(dir, [...inert.GIT_FIXED_ARGS, "-c", `CORE.HooksPath=${hooks(dir)}`, "status", "--porcelain"]),
      (dir) => {
        expect(() => inert.inertInvocationSync(dir, ["-c", `CORE.HooksPath=${hooks(dir)}`, "status", "--porcelain"])).toThrow(/is not allowed/);
        expect(hasUncommittedChanges(dir)).toBe(false);
      },
    );
  });

  it("-c filter.<name>.clean cannot define a filter", async () => {
    const p = pair("c-filter", (d, m) => {
      touchCat(m);
      writeFileSync(join(d, "tracked.txt"), "HELLO\n");
    });
    await expectInert(
      p,
      (dir) => raw(dir, ["-c", `filter.audit.clean=${p.control.marker}.sh`, "status", "--porcelain"]),
      (dir) => {
        expect(() => inert.inertInvocationSync(dir, ["-c", `filter.audit.clean=${p.subject.marker}.sh`, "status"])).toThrow(/is not allowed/);
        expect(hasUncommittedChanges(dir)).toBe(true);
      },
    );
  });

  it.each([
    ["filter.audit.clean=cat"],
    ["CORE.HOOKSPATH=/tmp"],
    ["core.fsmonitor=true"],
    ["include.path=/tmp/x"],
    ["includeIf.gitdir:/.path=/tmp/x"],
    ["core.quotepath=maybe"],
    ["color.ui.x=always"],
    ['diff.noprefix=true\n[filter "x"]'],
    ["color.ui=always\n"],
    ["=true"],
    [""],
    ["__proto__"],
    ["constructor=true"],
  ])("refuses -c %j", (kv) => {
    expect(() => inert.classify(["-c", kv, "diff"])).toThrow(/git-inert: -c .* is not allowed/);
  });

  it.each([[["--config-env=core.quotepath=X", "diff"]], [["--config-env", "core.quotepath=X", "diff"]], [["-ccore.quotepath=false", "diff"]]])(
    "refuses the other ways to set config: %j",
    (args) => {
      expect(() => inert.classify(args)).toThrow(/unsupported git global option/);
    },
  );

  it("passes the allowlisted keys, lower-cased, ahead of the fixed args, and keeps -C in place", () => {
    const dir = mk("c-allowed");
    const fixed = inert.GIT_FIXED_ARGS.length;
    expect(inert.inertInvocationSync(dir, ["-c", "core.quotePath=false", "diff"]).args.slice(0, 2 + fixed)).toEqual([
      "-c",
      "core.quotepath=false",
      ...inert.GIT_FIXED_ARGS,
    ]);
    expect(inert.inertInvocationSync(dir, ["-c", "core.quotepath", "diff"]).args.slice(0, 2)).toEqual(["-c", "core.quotepath"]);
    const { args } = inert.inertInvocationSync(dir, ["-c", "color.ui=Always", "-C", ".", "-c", "diff.renames=no", "diff", "--cached"]);
    expect(args).toEqual([
      "-c",
      "color.ui=Always",
      "-c",
      "diff.renames=no",
      ...inert.GIT_FIXED_ARGS,
      "-C",
      ".",
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--ignore-submodules=dirty",
      "--submodule=short",
      "--cached",
    ]);
    expect(execFileSync("git", inert.inertInvocationSync(dir, ["-c", "core.quotepath", "status", "--porcelain"]).args, { cwd: dir, encoding: "utf8" })).toBe(
      "",
    );
  });

  it("the allowlist cannot reach a fixed key or an override key", () => {
    const fixed = inert.GIT_FIXED_ARGS.filter((_, i) => i % 2 === 1).map((kv) => kv.slice(0, kv.indexOf("=")).toLowerCase());
    for (const key of Object.keys(inert.CALLER_CONFIG)) {
      expect(key).toBe(key.toLowerCase());
      expect(key.split("."), key).toHaveLength(2);
      expect(fixed).not.toContain(key);
      expect(key).not.toMatch(/^(?:filter|lfs|include|includeif|submodule|core\.(?:hookspath|fsmonitor|worktree))\b/);
    }
  });
});

describe("a caller's flag cannot undo an injected one", () => {
  it("diff --ext-diff (the control shows git takes the later flag)", async () => {
    const p = pair("ext-flag", (d, m) => {
      setLocal(d, "diff.external", `sh -c 'touch "${m}"' #`);
      writeFileSync(join(d, "tracked.txt"), "changed\n");
    });
    await expectInert(
      p,
      (dir) => raw(dir, ["diff", "--no-ext-diff", "--ext-diff"]),
      async (dir) => {
        expect(() => inert.inertInvocationSync(dir, ["diff", "--ext-diff"])).toThrow(/is not allowed after `git diff`/);
        expect((await getGitDiffStructured(dir)).find((f) => f.filename === "tracked.txt")?.diff).toContain("+changed");
      },
    );
  });

  it.each([
    [["diff", "--ext-diff"]],
    [["diff", "--textconv"]],
    [["diff", "--output=/tmp/x"]],
    [["diff", "--output", "/tmp/x"]],
    [["diff", "--submodule=log"]],
    [["diff", "--ignore-submodules=none"]],
    [["diff", "--ext"]],
    [["status", "--ignore-submodules"]],
    [["status", "--ignore-sub=none"]], // status takes unambiguous abbreviations
    [["checkout", "--recurse-submodules", "main"]],
    [["checkout", "--recurse-sub", "main"]],
    [["diff", "--outp=/tmp/x"]],
    // checkout takes `--` as an option's value and parses options after it
    [["checkout", "--pathspec-from-file", "--", "--recurse-submodules"]],
    [["checkout", "-b", "--", "--recurse-sub"]],
    [["checkout", "--orphan", "--", "--recurse-submodules=yes"]],
    [["checkout", "--conflict", "--", "--recurse-submodules"]],
    [["-c", "core.quotepath=false", "diff", "--cached", "--textconv", "--", "f"]],
  ])("refuses %j", (args) => {
    expect(() => inert.classify(args)).toThrow(/is not allowed after/);
  });

  it.each([
    [["diff", "--text"]],
    [["diff", "--no-ext-diff", "--no-textconv"]],
    [["diff", "--cached", "--", "--ext-diff"]],
    [["diff", "--no-index", "--", "/dev/null", "x"]],
    [["checkout", "--no-recurse-submodules", "main"]],
    [["status", "--porcelain", "-z", "--ignored=traditional"]],
    [["ls-files", "--others"]],
    [["diff", "--output-indicator-new=+", "--output-indicator-old=-"]],
  ])("allows %j", (args) => {
    expect(() => inert.classify(args)).not.toThrow();
  });

  it("checkout parses options after a `--` it took as a value; diff does not (the controls), so only checkout is scanned past it", () => {
    const dir = mk("dashdash");
    const stderrOf = (args: string[]) => {
      try {
        raw(dir, args);
        return "";
      } catch (err) {
        return String((err as { stderr?: unknown }).stderr ?? "");
      }
    };
    expect(stderrOf(["checkout", "--pathspec-from-file", "--", "--bogus-opt"]), "control: checkout read --bogus-opt as an option").toMatch(
      /unknown option `bogus-opt'/,
    );
    expect(stderrOf(["diff", "-S", "--", "--bogus-opt"]), "control: diff did not take -- as -S's value").toMatch(/requires a value/);
    expect(() => inert.classify(["checkout", "--pathspec-from-file", "--", "--recurse-submodules"])).toThrow(/is not allowed after `git checkout`/);
    expect(() => inert.classify(["diff", "-S", "x", "--", "--ext-diff"])).not.toThrow();
  });

  it.each([
    ["log", "-1"],
    ["show", "HEAD"],
    ["whatchanged", "-1"],
  ])("`git %s` is refused before git runs (the control: log.showSignature runs the repository's gpg.program)", (cmd, ...rest) => {
    const p = pair(`gpg-${cmd}`, (d, m) => {
      signedCommit(d);
      setLocal(d, "log.showSignature", "true");
      setLocal(d, "gpg.program", gpgMarker(m));
    });
    rawLoose(p.control.dir, ["log", "-1"]);
    expect(existsSync(p.control.marker), "positive control did not fire — fixture is broken").toBe(true);
    expect(() => inert.inertInvocationSync(p.subject.dir, [cmd, ...rest])).toThrow(/is not supported: it needs its own hardening/);
    expect(() => inert.classify(["-c", "core.quotepath=false", cmd])).toThrow(/is not supported/);
    expect(existsSync(p.subject.marker)).toBe(false);
  });

  it.each([
    ["openpgp", "PGP SIGNATURE"],
    ["x509", "SIGNED MESSAGE"],
    ["ssh", "SSH SIGNATURE"],
  ])("no tier verifies a signature with the repository's %s program (rev-list's signature-status placeholder, refs tier)", (format, armor) => {
    const p = pair(`gpg-revlist-${format}`, (d, m) => {
      signedCommit(d, armor);
      if (format === "ssh") {
        writeFileSync(join(d, ".git", "allowed-signers"), "");
        setLocal(d, "gpg.ssh.allowedSignersFile", join(d, ".git", "allowed-signers"));
      }
      setLocal(d, format === "openpgp" ? "gpg.program" : `gpg.${format}.program`, gpgMarker(m));
    });
    const args = ["rev-list", "-1", "--format=%G?", "HEAD"];
    rawLoose(p.control.dir, args);
    expect(existsSync(p.control.marker), "positive control did not fire — fixture is broken").toBe(true);
    const inv = inert.inertInvocationSync(p.subject.dir, args);
    expect(inert.classify(args).tier).toBe("refs");
    try {
      execFileSync("git", inv.args, { cwd: p.subject.dir, env: inv.env, stdio: "pipe" });
    } catch {
      // An unverifiable signature may exit non-zero; the marker is the assertion.
    }
    expect(existsSync(p.subject.marker), "the daemon's git ran the repository's signature program").toBe(false);
  });
});

describe("minimum git version", () => {
  it("an undeterminable version refuses work-tree commands but not ref reads", () => {
    inert.__setGitVersionForTest(null);
    const dir = mk("version-unknown");
    expect(() => inert.inertInvocationSync(dir, ["status"])).toThrow(/could not determine/);
    expect(() => inert.inertInvocationSync(dir, ["for-each-ref"])).not.toThrow();
  });
  it("below 2.31, refuses a repository that needs overrides, and only that", async () => {
    inert.__setGitVersionForTest([2, 30]);
    const armed = mk("version-armed");
    setLocal(armed, "filter.audit.clean", "cat");
    expect(() => inert.inertInvocationSync(armed, ["status"])).toThrow(inert.UnsafeRepoConfigError);
    expect(await resolveBranch({ folder: armed, baseBranch: "other" })).toMatchObject({ ok: false, error: "unsafe_repo_config" });
    const plain = mk("version-plain");
    expect(() => inert.inertInvocationSync(plain, ["status"])).not.toThrow();
  });

  it("below 2.26, refuses work-tree commands but not ref reads", () => {
    inert.__setGitVersionForTest([2, 25]);
    const dir = mk("version-old");
    expect(() => inert.inertInvocationSync(dir, ["status"])).toThrow(/2\.26/);
    expect(() => inert.inertInvocationSync(dir, ["for-each-ref"])).not.toThrow();
  });
});

const hasLfs = (() => {
  try {
    execFileSync("git-lfs", ["version"], { stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!hasLfs)("git-lfs (a trusted, global driver) keeps working; a repository's LFS commands do not run", () => {
  const lfsGlobal = `[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\tprocess = git-lfs filter-process\n\trequired = true\n`;
  function lfsRepo(name: string): string {
    const dir = mk(name, "*.bin filter=lfs diff=lfs merge=lfs -text\n");
    writeFileSync(join(dir, "big.bin"), "payload\n");
    raw(dir, ["add", "big.bin"]);
    raw(dir, ["commit", "-qm", "lfs"]);
    return dir;
  }

  it("lfs.extension: hasUncommittedChanges", async () => {
    writeFileSync(globalConfig, lfsGlobal);
    const p = {
      control: { dir: lfsRepo("lfs-ext-c"), marker: newMarker("lfs-ext-c") },
      subject: { dir: lfsRepo("lfs-ext-s"), marker: newMarker("lfs-ext-s") },
    };
    for (const s of [p.control, p.subject]) {
      setLocal(s.dir, "lfs.extension.ev.clean", touchCat(s.marker));
      setLocal(s.dir, "lfs.extension.ev.smudge", touchCat(s.marker));
      setLocal(s.dir, "lfs.extension.ev.priority", "0");
      writeFileSync(join(s.dir, "big.bin"), "PAYLOAD\n");
    }
    await expectInert(
      p,
      (dir) => rawLoose(dir, ["status", "--porcelain"]),
      (dir) => {
        try {
          hasUncommittedChanges(dir);
        } catch {
          // Failing closed is fine; running the command is not.
        }
      },
    );
  });

  it("a standalone transfer agent, object missing: ensureWorktreeDetailed writes a pointer", async () => {
    writeFileSync(globalConfig, lfsGlobal);
    const arm = (dir: string, marker: string) => {
      rmSync(join(dir, ".git", "lfs", "objects"), { recursive: true, force: true });
      const agent = sibling(dir, "agent.sh");
      writeFileSync(agent, `#!/bin/sh\ntouch "${marker}"\nexit 1\n`);
      chmodSync(agent, 0o755);
      setLocal(dir, "lfs.standalonetransferagent", "ev");
      setLocal(dir, "lfs.customtransfer.ev.path", agent);
    };
    const mkp = (role: string) => {
      const dir = lfsRepo(`lfs-agent-${role}`);
      const marker = newMarker(`lfs-agent-${role}`);
      arm(dir, marker);
      return { dir, marker };
    };
    const p = { control: mkp("c"), subject: mkp("s") };
    await expectInert(
      p,
      (dir) => rawLoose(dir, ["worktree", "add", "-q", "-b", "feat/lfs", sibling(dir, "control-wt"), "main"]),
      async (dir) => {
        const wt = await ensureWorktreeDetailed(dir, "feat/lfs", true, "main");
        expect(readFileSync(join(wt.path, "big.bin"), "utf8")).toMatch(/^version https:\/\/git-lfs/);
      },
    );
  });
});
