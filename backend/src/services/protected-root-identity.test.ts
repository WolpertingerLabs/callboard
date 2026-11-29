import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordProtectedRoots, resetProtectedRootRecords, verifyProtectedRoots } from "./protected-root-identity.js";

const scratch = mkdtempSync(join(tmpdir(), "root-identity-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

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

describe("protected root identity (#646 review B3)", () => {
  it("positive control: unchanged roots pass, repeatedly", () => {
    const { opts } = setup();
    recordProtectedRoots(opts);
    expect(verifyProtectedRoots(opts)).toEqual({ ok: true });
    expect(verifyProtectedRoots(opts)).toEqual({ ok: true });
  });

  it("a data dir renamed away is refused, with a clear reason; never collapsed", () => {
    const { data, opts } = setup();
    recordProtectedRoots(opts);
    renameSync(data, `${data}.moved`);
    const r = verifyProtectedRoots(opts);
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/have moved since the daemon started: protected folder .* is missing/) });
  });

  it("a data dir replaced by a new directory at the same path is refused", () => {
    const { data, opts } = setup();
    recordProtectedRoots(opts);
    renameSync(data, `${data}.moved`);
    mkdirSync(join(data, "operator"), { recursive: true });
    expect(verifyProtectedRoots(opts)).toMatchObject({ ok: false, reason: expect.stringMatching(/has been replaced/) });
  });

  it("an ancestor replaced (HOME moved and recreated, the data dir with it) is refused", () => {
    const { home, data, opts } = setup();
    recordProtectedRoots(opts);
    renameSync(home, `${home}.moved`);
    mkdirSync(home);
    symlinkSync(join(`${home}.moved`, ".callboard"), data); // even with a link back to the moved copy
    expect(verifyProtectedRoots(opts)).toMatchObject({ ok: false });
  });

  it("a symlinked data dir re-pointed elsewhere is refused", () => {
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

  it("a root that didn't exist at boot (~/.callboard-dev) passes, is recorded when it appears, and is checked from then on", () => {
    const { home, opts } = setup();
    recordProtectedRoots(opts);
    const dev = join(home, ".callboard-dev");
    expect(verifyProtectedRoots(opts)).toEqual({ ok: true });
    mkdirSync(join(dev, "operator"), { recursive: true });
    expect(verifyProtectedRoots(opts)).toEqual({ ok: true }); // first sight: recorded
    renameSync(dev, `${dev}.moved`);
    expect(verifyProtectedRoots(opts)).toMatchObject({ ok: false, reason: expect.stringContaining(dev) });
  });

  it("nothing recorded yet: the first check records, and passes", () => {
    const { opts } = setup();
    expect(verifyProtectedRoots(opts)).toEqual({ ok: true });
  });
});
