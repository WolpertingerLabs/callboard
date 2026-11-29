/**
 * The instance name in the data directory's `.env`: what may be saved, how it
 * is written, and what the startup loader does with a file an older version
 * let an API key write extra assignments into.
 *
 * Runs against a temporary CALLBOARD_DATA_DIR — never a real one.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import dotenv from "dotenv";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-instance-name-"));
const savedDataDir = process.env.CALLBOARD_DATA_DIR;
process.env.CALLBOARD_DATA_DIR = tmpRoot;
const ENV = join(tmpRoot, ".env");

const { ensureInstanceName, getInstanceName, InvalidInstanceNameError, isValidInstanceName, saveInstanceName } = await import("./paths.js");
const { updateEnvFile } = await import("./env-writer.js");
const { loadCheckedEnvFile } = await import("./env-loader.js");
const { generateSalt, hashPassword, verifyPassword } = await import("./password.js");

const savedInstanceName = process.env.INSTANCE_NAME;

beforeEach(() => {
  writeFileSync(ENV, "# Callboard configuration\nAUTH_PASSWORD_HASH=realhash\nAUTH_PASSWORD_SALT=realsalt\n", { mode: 0o600 });
  delete process.env.INSTANCE_NAME;
});

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
  if (savedDataDir === undefined) delete process.env.CALLBOARD_DATA_DIR;
  else process.env.CALLBOARD_DATA_DIR = savedDataDir;
  if (savedInstanceName === undefined) delete process.env.INSTANCE_NAME;
  else process.env.INSTANCE_NAME = savedInstanceName;
});

const read = () => readFileSync(ENV, "utf-8");

describe("isValidInstanceName", () => {
  it.each(["otter-badger-hawk", "My Box", "café 東京", "👩‍💻 dev", 'it\'s "mine"', "Lab #2 (east)", "x".repeat(64)])("accepts %j", (name) => {
    expect(isValidInstanceName(name)).toBe(true);
  });

  it.each([
    ["LF", "display\nAUTH_PASSWORD_HASH=x"],
    ["CR", "display\rAUTH_PASSWORD_HASH=x"],
    ["NUL", "display\u0000x"],
    ["tab", "a\tb"],
    ["bidi override", "abc‮def"],
    ["zero-width space", "a​b"],
    ["line separator", "a b"],
    ["non-breaking space", "a b"],
    ["leading space", " a"],
    ["trailing space", "a "],
    ["empty", ""],
    ["too long", "x".repeat(65)],
    ["all three quotes", `a'b"c\`d`],
    ["not a string", 42],
  ])("refuses %s", (_label, name) => {
    expect(isValidInstanceName(name)).toBe(false);
  });
});

describe("saveInstanceName", () => {
  it.each([
    ["LF", "display\nAUTH_PASSWORD_HASH=injected\nAUTH_PASSWORD_SALT=injected"],
    ["CR", "display\rAUTH_PASSWORD_HASH=injected"],
    ["CRLF", "display\r\nAUTH_PASSWORD_HASH=injected"],
    ["NUL", "display\u0000AUTH_PASSWORD_HASH=injected"],
  ])("refuses %s injection and leaves the file untouched", (_label, name) => {
    const before = read();
    expect(() => saveInstanceName(name)).toThrow(InvalidInstanceNameError);
    expect(read()).toBe(before);
    expect(process.env.INSTANCE_NAME).toBeUndefined();
  });

  it.each([
    "display' AUTH_PASSWORD_HASH=injected",
    'display" AUTH_PASSWORD_HASH=injected',
    "display` AUTH_PASSWORD_HASH=injected",
    "display # AUTH_PASSWORD_HASH=injected",
  ])("quotes %j so it stays one value on one line", (name) => {
    saveInstanceName(name);
    const parsed = dotenv.parse(read());
    expect(parsed.INSTANCE_NAME).toBe(name);
    expect(parsed.AUTH_PASSWORD_HASH).toBe("realhash");
    expect(
      read()
        .split("\n")
        .filter((l) => l.startsWith("INSTANCE_NAME=")),
    ).toHaveLength(1);
  });

  it("round-trips a name with spaces and unicode through the file and the loader", () => {
    const name = "Ada's café — 東京 🚀";
    saveInstanceName(name);
    expect(dotenv.parse(read()).INSTANCE_NAME).toBe(name);
    const target: Record<string, string | undefined> = {};
    loadCheckedEnvFile(ENV, { target, warn: () => {} });
    expect(target.INSTANCE_NAME).toBe(name);
    delete process.env.INSTANCE_NAME;
    expect(ensureInstanceName()).toBe(name);
  });

  it("replaces an existing line in place, once", () => {
    writeFileSync(ENV, "A=1\nINSTANCE_NAME=old\nB=2\nINSTANCE_NAME=older\n");
    saveInstanceName("new one");
    expect(read()).toBe("A=1\nINSTANCE_NAME='new one'\nB=2\n");
  });
});

describe("existing names keep working", () => {
  it("an unquoted legacy name with spaces", () => {
    writeFileSync(ENV, "INSTANCE_NAME=my old box\n");
    expect(ensureInstanceName()).toBe("my old box");
  });

  it("a generated name is written unquoted, once", () => {
    const name = ensureInstanceName();
    expect(name).toMatch(/^[a-z]+-[a-z]+-[a-z]+$/);
    expect(read()).toContain(`INSTANCE_NAME=${name}`);
    expect(ensureInstanceName()).toBe(name);
  });
});

describe("startup re-validation", () => {
  it("ignores an invalid name on disk with a warning, without rewriting the file", () => {
    writeFileSync(ENV, 'INSTANCE_NAME="bad\\u202ename"\n'.replace("\\u202e", "‮"));
    const before = read();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const name = ensureInstanceName();
    expect(name).not.toContain("‮");
    expect(isValidInstanceName(name)).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/Ignoring invalid INSTANCE_NAME/));
    warn.mockRestore();
    expect(read()).toBe(before);
  });

  it("getInstanceName does not hand out an invalid process.env value", () => {
    writeFileSync(ENV, "INSTANCE_NAME=good-name\n");
    process.env.INSTANCE_NAME = "bad\nAUTH_PASSWORD_HASH=x";
    expect(getInstanceName()).toBe("good-name");
  });
});

/**
 * What the old `saveInstanceName` wrote: raw interpolation of the name. Used
 * only to build the "already injected" fixture a fixed daemon must cope with.
 */
function legacyRawSave(contents: string, name: string): string {
  return /^INSTANCE_NAME=.+$/m.test(contents) ? contents.replace(/^INSTANCE_NAME=.+$/m, `INSTANCE_NAME=${name}`) : `${contents}\nINSTANCE_NAME=${name}\n`;
}

describe("an already-injected .env does not change auth after a restart", () => {
  const REAL = "the real operator password";
  const ATTACKER = "attacker chosen password";

  async function injectedFile(credsFirst: boolean) {
    const realSalt = generateSalt();
    const realHash = await hashPassword(REAL, realSalt);
    const evilSalt = generateSalt();
    const evilHash = await hashPassword(ATTACKER, evilSalt);
    const creds = `AUTH_PASSWORD_HASH=${realHash}\nAUTH_PASSWORD_SALT=${realSalt}\n`;
    const base = credsFirst ? `${creds}INSTANCE_NAME=box\n` : `INSTANCE_NAME=box\n${creds}`;
    return { file: legacyRawSave(base, `box\nAUTH_PASSWORD_HASH=${evilHash}\nAUTH_PASSWORD_SALT=${evilSalt}`), realHash, evilHash };
  }

  /** "Restart": a fresh environment loaded the way index.ts loads it. */
  function restart(): Record<string, string | undefined> {
    const target: Record<string, string | undefined> = {};
    loadCheckedEnvFile(ENV, { target, warn: () => {} });
    return target;
  }

  const canLogIn = (env: Record<string, string | undefined>, pw: string) =>
    env.AUTH_PASSWORD_HASH ? verifyPassword(pw, env.AUTH_PASSWORD_HASH, env.AUTH_PASSWORD_SALT ?? "") : Promise.resolve(false);

  it.each([
    ["credentials before the name", true],
    ["credentials after the name", false],
  ])("positive control (%s): plain dotenv would let the attacker in when the injected lines come last", async (_l, credsFirst) => {
    const { file, evilHash, realHash } = await injectedFile(credsFirst);
    const plain = dotenv.parse(file);
    expect(plain.AUTH_PASSWORD_HASH).toBe(credsFirst ? evilHash : realHash);
    if (credsFirst) expect(await canLogIn(plain, ATTACKER)).toBe(true);
  });

  it.each([
    ["credentials before the name", true],
    ["credentials after the name", false],
  ])("the checked loader refuses the attacker's password (%s)", async (_l, credsFirst) => {
    const { file } = await injectedFile(credsFirst);
    writeFileSync(ENV, file);
    const env = restart();
    expect(await canLogIn(env, ATTACKER)).toBe(false);
    // Fail closed: neither set of credentials is trusted from a file whose
    // credential lines disagree.
    expect(env.AUTH_PASSWORD_HASH).toBeUndefined();
    expect(env.AUTH_PASSWORD_SALT).toBeUndefined();
  });

  it("warns about it at startup", async () => {
    writeFileSync(ENV, (await injectedFile(true)).file);
    const warnings: string[] = [];
    loadCheckedEnvFile(ENV, { target: {}, warn: (m) => warnings.push(m) });
    expect(warnings.join("\n")).toMatch(/AUTH_PASSWORD_HASH\/AUTH_PASSWORD_SALT is assigned more than once/);
  });

  it("set-password repairs the file, and the real login works again", async () => {
    writeFileSync(ENV, (await injectedFile(true)).file);
    const salt = generateSalt();
    updateEnvFile({ AUTH_PASSWORD_HASH: await hashPassword(REAL, salt), AUTH_PASSWORD_SALT: salt });
    const env = restart();
    expect(await canLogIn(env, REAL)).toBe(true);
    expect(await canLogIn(env, ATTACKER)).toBe(false);
  });

  it("a clean file still loads its password (positive control)", async () => {
    const salt = generateSalt();
    writeFileSync(ENV, `AUTH_PASSWORD_HASH=${await hashPassword(REAL, salt)}\nAUTH_PASSWORD_SALT=${salt}\nINSTANCE_NAME=box\n`);
    expect(await canLogIn(restart(), REAL)).toBe(true);
  });
});

describe("a name ending in a backslash", () => {
  it("is refused, leaving the file and the auth keys intact even with a later line ending in a quote", () => {
    writeFileSync(ENV, "INSTANCE_NAME=box\nAUTH_PASSWORD_HASH=realhash\nAUTH_PASSWORD_SALT=realsalt\nNOTE='done'\n");
    const before = read();
    for (const name of ["box\\", "it's box\\"]) {
      expect(isValidInstanceName(name)).toBe(false);
      expect(() => saveInstanceName(name)).toThrow(InvalidInstanceNameError);
    }
    expect(read()).toBe(before);
    expect(dotenv.parse(read())).toMatchObject({ AUTH_PASSWORD_HASH: "realhash", AUTH_PASSWORD_SALT: "realsalt", NOTE: "done" });
  });

  it("a backslash elsewhere in the name still works", () => {
    writeFileSync(ENV, "INSTANCE_NAME=box\nAUTH_PASSWORD_HASH=realhash\nNOTE='done'\n");
    saveInstanceName("a\\b box");
    expect(dotenv.parse(read())).toEqual({ INSTANCE_NAME: "a\\b box", AUTH_PASSWORD_HASH: "realhash", NOTE: "done" });
  });
});

describe("an empty INSTANCE_NAME=", () => {
  it("is filled in once, through the safe writer, and kept on the next start", () => {
    writeFileSync(ENV, "INSTANCE_NAME=\nAUTH_PASSWORD_HASH=realhash\n");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const target: Record<string, string | undefined> = {};
    const warnings: string[] = [];
    loadCheckedEnvFile(ENV, { target, warn: (m) => warnings.push(m) });
    expect(warnings).toEqual([]);
    const first = ensureInstanceName();
    expect(isValidInstanceName(first)).toBe(true);
    expect(read()).toBe(`INSTANCE_NAME=${first}\nAUTH_PASSWORD_HASH=realhash\n`);
    delete process.env.INSTANCE_NAME;
    expect(ensureInstanceName()).toBe(first);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("updateEnvFile", () => {
  it("refuses a value with a line break and writes nothing", () => {
    const before = read();
    expect(() => updateEnvFile({ AUTH_PASSWORD_HASH: "x\nINSTANCE_NAME=y" })).toThrow();
    expect(read()).toBe(before);
  });
});
