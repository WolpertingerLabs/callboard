import { describe, expect, it } from "vitest";
import dotenv from "dotenv";
import { checkEnvContent, EnvValueError, formatEnvLine, formatEnvValue, parseEnvAssignments, setEnvAssignments } from "./dotenv-format.js";

const roundTrip = (value: string) => dotenv.parse(`${formatEnvLine("K", value)}\n`);

describe("formatEnvValue refuses what cannot be one line", () => {
  it.each([
    ["LF", "a\nB=1"],
    ["CR", "a\rB=1"],
    ["CRLF", "a\r\nB=1"],
    ["NUL", "a\u0000b"],
    ["tab", "a\tb"],
    ["ESC", "a\u001bb"],
    ["DEL", "a\u007fb"],
    ["C1 NEL", "a\u0085b"],
    ["line separator", "a\u2028b"],
    ["paragraph separator", "a\u2029b"],
    ["lone high surrogate", "a\ud800b"],
    ["lone low surrogate", "a\udc00b"],
  ])("%s", (_label, value) => {
    expect(() => formatEnvValue(value)).toThrow(EnvValueError);
  });

  it("a value with all three quote characters", () => {
    expect(() => formatEnvValue(`'"\``)).toThrow(EnvValueError);
  });

  it("an invalid key", () => {
    expect(() => formatEnvLine("A=B", "x")).toThrow(EnvValueError);
    expect(() => formatEnvLine("A\nB", "x")).toThrow(EnvValueError);
  });
});

describe("formatEnvValue round-trips", () => {
  it.each([
    "",
    "plain-name",
    "0123abcdef",
    "with spaces",
    "  padded  ",
    "has # hash",
    "#leading-hash",
    "it's",
    'say "hi"',
    "back`tick",
    'it\'s "both"',
    "'single-wrapped'",
    '"double-wrapped"',
    "trailing\\",
    "it's a \\n literal",
    "\\n",
    "$HOME ${PATH}",
    "a=b=c",
    "café 東京 🚀",
    "👩‍💻 dev box",
    "KEY: value",
    "x AUTH_PASSWORD_HASH=y",
  ])("%j", (value) => {
    const parsed = roundTrip(value);
    expect(parsed).toEqual({ K: value });
  });

  it("keeps simple values unquoted", () => {
    expect(formatEnvValue("ab12cd")).toBe("ab12cd");
    expect(formatEnvValue("otter-badger-hawk")).toBe("otter-badger-hawk");
  });

  it("never yields a second key, for any mix of awkward characters", () => {
    const pool = ["a", " ", "#", "'", '"', "`", "\\", "n", "=", "\n", "\r", "\u0000", "B", ":", "$", "é"];
    let seed = 12345;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    for (let i = 0; i < 5000; i++) {
      const len = 1 + Math.floor(rand() * 12);
      let value = "";
      for (let j = 0; j < len; j++) value += pool[Math.floor(rand() * pool.length)];
      let line: string;
      try {
        line = formatEnvLine("K", value);
      } catch (e) {
        expect(e).toBeInstanceOf(EnvValueError);
        continue;
      }
      expect(line).not.toMatch(/[\r\n]/);
      expect(dotenv.parse(`${line}\n`)).toEqual({ K: value });
    }
  });
});

describe("setEnvAssignments", () => {
  it("replaces the first line for a key, drops later duplicates and keeps the rest byte for byte", () => {
    const before = ["# comment", "A=1", "INSTANCE_NAME=old", "B=2", "export INSTANCE_NAME=dup", "C= 3 ", ""].join("\n");
    const after = setEnvAssignments(before, { INSTANCE_NAME: "new name" });
    expect(after).toBe(["# comment", "A=1", "INSTANCE_NAME='new name'", "B=2", "C= 3 ", ""].join("\n"));
  });

  it("appends a missing key before trailing blank lines", () => {
    expect(setEnvAssignments("A=1\n\n", { B: "2" })).toBe("A=1\nB=2\n\n");
  });

  it("removes keys entirely", () => {
    expect(setEnvAssignments("A=1\nAUTH_PASSWORD=x\nB=2", {}, ["AUTH_PASSWORD"])).toBe("A=1\nB=2");
  });

  it("refuses an unsafe value without producing output", () => {
    expect(() => setEnvAssignments("A=1", { INSTANCE_NAME: "x\nAUTH_PASSWORD_HASH=evil" })).toThrow(EnvValueError);
  });

  it("collapses duplicate credential lines to one (set-password repairs a tampered file)", () => {
    const tampered = "AUTH_PASSWORD_HASH=real\nAUTH_PASSWORD_SALT=realsalt\nINSTANCE_NAME=x\nAUTH_PASSWORD_HASH=evil\nAUTH_PASSWORD_SALT=evilsalt\n";
    const fixed = setEnvAssignments(tampered, { AUTH_PASSWORD_HASH: "fresh", AUTH_PASSWORD_SALT: "freshsalt" });
    expect(parseEnvAssignments(fixed).filter((a) => a.key.startsWith("AUTH_"))).toEqual([
      { key: "AUTH_PASSWORD_HASH", value: "fresh" },
      { key: "AUTH_PASSWORD_SALT", value: "freshsalt" },
    ]);
  });
});

describe("parseEnvAssignments matches dotenv", () => {
  it.each(["A=1\nB=2\nA=3\n", "export A=1\nA : 2\n", "A='multi\nline'\nB=\"x\\ny\"\nA=`z`\n", "# c\nA=1 # trailing\n\nB=\n", "A=1\r\nB=2\r\n"])(
    "last assignment of each key equals dotenv.parse for %j",
    (src) => {
      const last: Record<string, string> = {};
      for (const { key, value } of parseEnvAssignments(src)) last[key] = value;
      expect(last).toEqual(dotenv.parse(src));
    },
  );
});

describe("checkEnvContent", () => {
  const injected = "AUTH_PASSWORD_HASH=real\nAUTH_PASSWORD_SALT=realsalt\nINSTANCE_NAME=display\nAUTH_PASSWORD_HASH=evil\nAUTH_PASSWORD_SALT=evilsalt\n";

  it("positive control: plain dotenv lets the later injected credentials win", () => {
    expect(dotenv.parse(injected).AUTH_PASSWORD_HASH).toBe("evil");
  });

  it("drops the whole credential group when its assignments disagree", () => {
    const { parsed, warnings, droppedAuthKeys } = checkEnvContent(injected, ".env");
    expect(parsed.AUTH_PASSWORD_HASH).toBeUndefined();
    expect(parsed.AUTH_PASSWORD_SALT).toBeUndefined();
    expect(parsed.INSTANCE_NAME).toBe("display");
    expect(droppedAuthKeys.sort()).toEqual(["AUTH_PASSWORD_HASH", "AUTH_PASSWORD_SALT"]);
    expect(warnings.join("\n")).toMatch(/AUTH_PASSWORD_HASH\/AUTH_PASSWORD_SALT/);
  });

  it("drops the pair when only the salt disagrees", () => {
    const { parsed } = checkEnvContent("AUTH_PASSWORD_HASH=h\nAUTH_PASSWORD_SALT=s1\nAUTH_PASSWORD_SALT=s2\n", ".env");
    expect(parsed).toEqual({});
  });

  it("keeps identical duplicates and a clean file as dotenv would", () => {
    const same = "AUTH_PASSWORD_HASH=h\nAUTH_PASSWORD_SALT=s\nAUTH_PASSWORD_HASH=h\n";
    expect(checkEnvContent(same, ".env")).toEqual({ parsed: dotenv.parse(same), warnings: [], droppedAuthKeys: [] });
    const clean = "AUTH_PASSWORD_HASH=h\nAUTH_PASSWORD_SALT=s\nPORT=8000\n";
    expect(checkEnvContent(clean, ".env").parsed).toEqual(dotenv.parse(clean));
  });

  it("warns but keeps last-wins for other disagreeing keys", () => {
    const { parsed, warnings } = checkEnvContent("PORT=1\nPORT=2\n", ".env");
    expect(parsed.PORT).toBe("2");
    expect(warnings).toHaveLength(1);
  });

  it("drops a value its validator refuses", () => {
    const { parsed, warnings } = checkEnvContent("INSTANCE_NAME=bad\nPORT=1\n", ".env", { INSTANCE_NAME: () => false });
    expect(parsed).toEqual({ PORT: "1" });
    expect(warnings).toHaveLength(1);
  });
});
