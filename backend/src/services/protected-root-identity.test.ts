import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import {
  protectedRootStatus,
  rebaselineProtectedRoots,
  recordProtectedRoots,
  resetProtectedRootRecords,
  verifyProtectedRoots,
} from "./protected-root-identity.js";

const scratch = mkdtempSync(join(tmpdir(), "root-identity-"));
afterAll(() => {
  resetProtectedRootRecords();
  rmSync(scratch, { recursive: true, force: true });
});

let n = 0;
/** A fresh home with a data dir, and the options that point the inventory at them. */
function setup() {
  const home = join(scratch, `h${++n}`);
  const data = join(home, ".callboard");
  mkdirSync(join(data, "operator"), { recursive: true });
  const opts = { dataDir: data, home, settings: null, env: {} };
  return { home, data, opts };
}

beforeEach(() => resetProtectedRootRecords());

const linux = process.platform === "linux";

describe("protected root identity (#646 B3, and the review's availability fix)", () => {
  it("positive control: unchanged roots pass, repeatedly", () => {
    const { opts } = setup();
    recordProtectedRoots(opts);
    expect(verifyProtectedRoots(opts)).toEqual({ ok: true });
    expect(verifyProtectedRoots(opts)).toEqual({ ok: true });
  });

  it("moved: refused, never collapsed; on Linux the reason names the new location", () => {
    const { data, opts } = setup();
    recordProtectedRoots(opts);
    renameSync(data, `${data}.moved`);
    const r = verifyProtectedRoots(opts);
    expect(r).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/have moved since they were recorded: protected folder .* (has been moved|is missing)/),
    });
    if (linux) expect((r as { reason: string }).reason).toContain(`${data}.moved`);
    expect(protectedRootStatus(opts).find((s) => s.path === data)?.state).toBe("moved");
  });

  it("replaced (moved away, a new directory at the path): refused", () => {
    const { data, opts } = setup();
    recordProtectedRoots(opts);
    renameSync(data, `${data}.moved`);
    mkdirSync(join(data, "operator"), { recursive: true });
    expect(verifyProtectedRoots(opts)).toMatchObject({ ok: false, reason: expect.stringMatching(/has been replaced/) });
  });

  it("a symlinked data dir re-pointed elsewhere: refused", () => {
    const { home, opts } = setup();
    const real1 = join(scratch, `real-a-${n}`);
    const real2 = join(scratch, `real-b-${n}`);
    for (const d of [real1, real2]) mkdirSync(join(d, "operator"), { recursive: true });
    const linked = join(home, "linked-data");
    symlinkSync(real1, linked);
    const o = { ...opts, dataDir: linked };
    recordProtectedRoots(o);
    expect(verifyProtectedRoots(o)).toEqual({ ok: true });
    rmSync(linked);
    symlinkSync(real2, linked);
    expect(verifyProtectedRoots(o)).toMatchObject({ ok: false });
  });

  it("a root that didn't exist at boot passes, is recorded when it appears, and is checked from then on", () => {
    const { home, opts } = setup();
    recordProtectedRoots(opts);
    const dev = join(home, ".callboard-dev");
    expect(verifyProtectedRoots(opts)).toEqual({ ok: true });
    mkdirSync(join(dev, "operator"), { recursive: true });
    expect(verifyProtectedRoots(opts)).toEqual({ ok: true });
    renameSync(dev, `${dev}.moved`);
    expect(verifyProtectedRoots(opts)).toMatchObject({ ok: false, reason: expect.stringContaining(dev) });
  });

  it("re-record: after the operator checks the layout, the moved state is the new baseline", () => {
    const { data, opts } = setup();
    recordProtectedRoots(opts);
    renameSync(data, `${data}.moved`);
    expect(verifyProtectedRoots(opts).ok).toBe(false);
    const status = rebaselineProtectedRoots(opts);
    expect(status.find((s) => s.path === data)?.state).toBe("absent"); // nothing at the path now, and that is the baseline
    expect(verifyProtectedRoots(opts)).toEqual({ ok: true });
    // And it is watched again from the new baseline.
    mkdirSync(join(data, "operator"), { recursive: true });
    expect(verifyProtectedRoots(opts)).toEqual({ ok: true }); // appears: recorded
    renameSync(data, `${data}.moved-again`);
    expect(verifyProtectedRoots(opts).ok).toBe(false);
  });

  describe.runIf(linux)("Linux: deleted is not moved", () => {
    it("deleted (a dev reset): allowed, logged, and re-recorded when it comes back; then a move is refused", () => {
      const { home, opts } = setup();
      const dev = join(home, ".callboard-dev");
      mkdirSync(join(dev, "operator"), { recursive: true });
      recordProtectedRoots(opts);
      rmSync(dev, { recursive: true, force: true });
      expect(verifyProtectedRoots(opts)).toEqual({ ok: true });
      expect(protectedRootStatus(opts).find((s) => s.path === dev)?.state).toBe("absent");
      mkdirSync(join(dev, "operator"), { recursive: true });
      expect(verifyProtectedRoots(opts)).toEqual({ ok: true });
      renameSync(dev, `${dev}.moved`);
      expect(verifyProtectedRoots(opts).ok).toBe(false);
    });

    it("deleted then recreated at once (where a filesystem could reuse the inode): always reads as deleted, never as replaced", () => {
      const { data, opts } = setup();
      recordProtectedRoots(opts);
      const before = statSync(data).ino;
      for (let i = 0; i < 5; i++) {
        rmSync(data, { recursive: true, force: true });
        mkdirSync(join(data, "operator"), { recursive: true });
        // The held fd keeps the old inode alive, so the new one can't reuse it.
        if (i === 0) expect(statSync(data).ino).not.toBe(before);
        expect(verifyProtectedRoots(opts), `round ${i}`).toEqual({ ok: true });
      }
    });
  });

  it("nothing recorded yet: the first check records, and passes", () => {
    const { opts } = setup();
    expect(verifyProtectedRoots(opts)).toEqual({ ok: true });
  });
});

describe("fallback without held fds (non-Linux): every change refuses", () => {
  it("deleted and moved are both refused, until re-recorded", async () => {
    vi.resetModules();
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "darwin" });
    try {
      const m = await import("./protected-root-identity.js");
      const { data, opts } = setup();
      m.recordProtectedRoots(opts);
      rmSync(data, { recursive: true, force: true });
      expect(m.verifyProtectedRoots(opts)).toMatchObject({ ok: false, reason: expect.stringMatching(/is missing/) });
      m.rebaselineProtectedRoots(opts);
      expect(m.verifyProtectedRoots(opts)).toEqual({ ok: true });
      m.resetProtectedRootRecords();
    } finally {
      Object.defineProperty(process, "platform", platform);
      vi.resetModules();
    }
  });
});

describe("re-record is operator-only", () => {
  it("only the session-authenticated engines route imports rebaselineProtectedRoots: no agent tool can reach it", () => {
    const srcRoot = resolve(__dirname, "..");
    const users: string[] = [];
    const walk = (d: string) => {
      for (const name of readdirSync(d)) {
        const p = join(d, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.ts$/.test(name) && !/\.test\.ts$/.test(name) && /rebaselineProtectedRoots/.test(readFileSync(p, "utf-8"))) users.push(relative(srcRoot, p));
      }
    };
    walk(srcRoot);
    expect(users.sort()).toEqual(["routes/engines.ts", "services/protected-root-identity.ts"]);
    const route = readFileSync(join(srcRoot, "routes", "engines.ts"), "utf-8");
    expect(route).toMatch(/enginesRouter\.post\("\/protected-roots\/rebaseline", requireSessionAuth,/);
    expect(route).toMatch(/controlOriginError\(req\)/);
  });
});
