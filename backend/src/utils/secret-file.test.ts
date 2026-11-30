/**
 * Credential files and directories are 0600/0700 whatever the umask, a rewrite
 * of a loose file ends 0600, and the startup repair tightens modes without
 * following links (utils/secret-file.ts, services/secret-inventory.ts).
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Every writer below captures DATA_DIR at load; point it at a fresh, not yet
// existing dir so the writers create it themselves.
const root = mkdtempSync(join(tmpdir(), "cb-secret-modes-"));
const DATA = join(root, "data");
process.env.CALLBOARD_DATA_DIR = DATA;

const { ensureSecretDirSync, repairSecretModes, writeSecretFileSync, writeSecretFileInPlaceSync } = await import("./secret-file.js");

const mode = (p: string) => statSync(p).mode & 0o777;
const quietLog = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

let previousUmask: number;
beforeEach(() => {
  // pm2's and systemd's default, and a group-writable one: neither may leak.
  previousUmask = process.umask(0o002);
});
afterEach(() => {
  process.umask(previousUmask);
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("every inventory item is created owner-only under a permissive umask", () => {
  it("data dir, .env, sessions, API keys, agent settings, contact, trusted folders, grant store and seal key", async () => {
    const paths = await import("./paths.js");
    paths.ensureDataDir();
    expect(mode(DATA)).toBe(0o700);

    paths.ensureEnvFile();
    paths.writeEnvAssignments({ CALLBOARD_TEST_SECRET: "x" });

    const { createSession } = await import("../services/sessions.js");
    createSession(Date.now() + 60_000);
    const { createApiKey } = await import("../services/api-keys.js");
    createApiKey("k", "", null);
    const { updateAgentSettings } = await import("../services/agent-settings.js");
    updateAgentSettings({ codexModel: "m" });
    const { saveUserContact } = await import("../services/user-contact.js");
    saveUserContact({});
    const { trustFolder } = await import("../services/repo-config-trust.js");
    trustFolder(root);
    const { setCallerGrant } = await import("../services/caller-grants.js");
    setCallerGrant("agent-a", "local", "default");

    const { SECRET_FILES } = await import("../services/secret-inventory.js");
    for (const name of SECRET_FILES) expect([name, mode(join(DATA, name))]).toEqual([name, 0o600]);
    expect(mode(join(DATA, "operator"))).toBe(0o700);
    const operatorFiles = ["caller-grants.json", "caller-grants.key"].map((f) => join(DATA, "operator", f)).filter(existsSync);
    expect(operatorFiles.length).toBeGreaterThan(0);
    for (const f of operatorFiles) expect(mode(f)).toBe(0o600);
  });

  it("creates every missing parent directory 0700", () => {
    const deep = join(root, "fresh", "a", "b");
    ensureSecretDirSync(deep);
    for (const d of [join(root, "fresh"), join(root, "fresh", "a"), deep]) expect(mode(d)).toBe(0o700);
  });
});

describe("writeSecretFileSync", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(root, "w-"));
  });

  it("ends a rewrite of a 0644 file at 0600", () => {
    const f = join(dir, "secret.json");
    writeFileSync(f, "old");
    chmodSync(f, 0o644);
    writeSecretFileSync(f, "new");
    expect(readFileSync(f, "utf8")).toBe("new");
    expect(mode(f)).toBe(0o600);
  });

  it("ignores even a umask of 0", () => {
    process.umask(0);
    const f = join(dir, "zero.json");
    writeSecretFileSync(f, "x");
    expect(mode(f)).toBe(0o600);
  });

  it("replaces a symlink by default rather than writing through it", () => {
    const outside = join(dir, "outside");
    writeFileSync(outside, "untouched");
    const f = join(dir, "link.json");
    symlinkSync(outside, f);
    writeSecretFileSync(f, "secret");
    expect(lstatSync(f).isSymbolicLink()).toBe(false);
    expect(readFileSync(outside, "utf8")).toBe("untouched");
    expect(mode(f)).toBe(0o600);
  });

  it("writes through a symlink when asked, keeping the link and tightening the real file", () => {
    const real = join(dir, "real.env");
    writeFileSync(real, "A=1\n");
    chmodSync(real, 0o644);
    const f = join(dir, ".env");
    symlinkSync(real, f);
    writeSecretFileSync(f, "A=2\n", { throughSymlink: true });
    expect(lstatSync(f).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, "utf8")).toBe("A=2\n");
    expect(mode(real)).toBe(0o600);
  });

  it("in place: a hard-linked 0644 file ends 0600 and stays linked", () => {
    const f = join(dir, "linked.json");
    writeFileSync(f, "old");
    chmodSync(f, 0o644);
    writeSecretFileInPlaceSync(f, "new");
    expect(readFileSync(f, "utf8")).toBe("new");
    expect(mode(f)).toBe(0o600);
  });
});

describe("startup repair", () => {
  let data: string;
  beforeEach(() => {
    data = mkdtempSync(join(root, "repair-"));
  });

  it("tightens loose files and directories across the inventory, logging paths but never contents", async () => {
    const { repairDataDirSecretModes } = await import("../services/secret-inventory.js");
    chmodSync(data, 0o755);
    writeFileSync(join(data, ".env"), "AUTH_PASSWORD_HASH=supersecretvalue\n");
    chmodSync(join(data, ".env"), 0o644);
    writeFileSync(join(data, "agent-settings.json"), '{"openRouterApiKey":"sk-or-supersecretvalue"}');
    chmodSync(join(data, "agent-settings.json"), 0o664);
    mkdirSync(join(data, "chats"), { mode: 0o755 });
    chmodSync(join(data, "chats"), 0o755);
    const keys = join(data, ".drawlatch.local", "keys", "callers", "default");
    mkdirSync(keys, { recursive: true });
    chmodSync(keys, 0o755);
    writeFileSync(join(keys, "signing.key.pem"), "PRIVATE");
    chmodSync(join(keys, "signing.key.pem"), 0o644);
    writeFileSync(join(keys, "signing.pub.pem"), "PUBLIC");
    chmodSync(join(keys, "signing.pub.pem"), 0o644);

    const log = quietLog();
    const report = repairDataDirSecretModes(log, data);

    expect(mode(data)).toBe(0o700);
    expect(mode(join(data, ".env"))).toBe(0o600);
    expect(mode(join(data, "agent-settings.json"))).toBe(0o600);
    expect(mode(join(data, "chats"))).toBe(0o700);
    expect(mode(keys)).toBe(0o700);
    expect(mode(join(keys, "signing.key.pem"))).toBe(0o600);
    // Public keys are not secrets.
    expect(mode(join(keys, "signing.pub.pem"))).toBe(0o644);
    expect(report.repaired).toEqual(expect.arrayContaining([data, join(data, ".env"), join(keys, "signing.key.pem")]));

    const logged = JSON.stringify([log.info.mock.calls, log.warn.mock.calls, log.error.mock.calls]);
    expect(logged).toContain(join(data, ".env"));
    expect(logged).not.toContain("supersecretvalue");
    expect(logged).not.toContain("PRIVATE");

    // A second pass has nothing to do.
    expect(repairDataDirSecretModes(quietLog(), data).repaired).toEqual([]);
  });

  it("never follows a symlink: skips it with a warning and leaves its target alone", () => {
    const outside = mkdtempSync(join(root, "outside-"));
    const target = join(outside, "not-ours.txt");
    writeFileSync(target, "x");
    chmodSync(target, 0o644);
    chmodSync(outside, 0o755);
    symlinkSync(target, join(data, ".env"));
    const tree = join(data, "operator");
    mkdirSync(tree);
    symlinkSync(outside, join(tree, "linked-dir"));

    const log = quietLog();
    const report = repairSecretModes(
      [
        { path: join(data, ".env"), kind: "file" },
        { path: tree, kind: "tree" },
      ],
      log,
    );

    expect(mode(target)).toBe(0o644);
    expect(mode(outside)).toBe(0o755);
    expect(report.symlinks).toEqual([join(data, ".env"), join(tree, "linked-dir")]);
    expect(log.warn.mock.calls.flat().join("\n")).toContain("symlink");
  });

  it("ignores missing entries and never throws", () => {
    const log = quietLog();
    expect(repairSecretModes([{ path: join(data, "nope"), kind: "file" }], log)).toEqual({ repaired: [], symlinks: [], foreign: [], failed: [] });
    expect(log.error).not.toHaveBeenCalled();
  });

  it("reports, and does not chmod or descend into, an entry owned by another user", () => {
    const f = join(data, ".env");
    writeFileSync(f, "x");
    chmodSync(f, 0o644);
    const tree = join(data, "operator");
    mkdirSync(tree);
    chmodSync(tree, 0o755);
    writeFileSync(join(tree, "inner"), "x");
    chmodSync(join(tree, "inner"), 0o644);
    const log = quietLog();
    // Stand in for "another account": a uid that owns none of these.
    const other = (process.getuid?.() ?? 0) + 4242;
    const report = repairSecretModes(
      [
        { path: f, kind: "file" },
        { path: tree, kind: "tree" },
      ],
      log,
      { uid: other },
    );
    expect(report.foreign).toEqual([f, tree]);
    expect(report.repaired).toEqual([]);
    expect(mode(f)).toBe(0o644);
    expect(mode(join(tree, "inner"))).toBe(0o644);
    expect(log.error.mock.calls.flat().join("\n")).toMatch(/SECURITY: .*owned by uid/);
  });
});
