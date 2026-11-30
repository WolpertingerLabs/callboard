import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { OPERATOR_ONLY_ENV_KEYS, operatorChildEnv } from "./operator-env.js";
import { loadCheckedEnvFile } from "./env-loader.js";

const scratch = mkdtempSync(join(tmpdir(), "callboard-operator-env-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function envFile(content: string): string {
  const file = join(scratch, `${Math.random().toString(36).slice(2)}.env`);
  writeFileSync(file, content);
  return file;
}

describe("loading a .env never sets an operator-only key", () => {
  it("drops each one from the file, says so, and applies the rest", () => {
    const file = envFile(
      ["PORT=8123", "CALLBOARD_TRUSTED_ORIGINS=https://attacker.example", "CALLBOARD_UNPROTECTED_CONTROL_PATHS=1", "SESSION_COOKIE_NAME=x"].join("\n"),
    );
    const target: Record<string, string | undefined> = {};
    const warnings: string[] = [];
    const applied = loadCheckedEnvFile(file, { target, warn: (m) => warnings.push(m) });
    expect(target).toEqual({ PORT: "8123" });
    expect(applied).toEqual({ PORT: "8123" });
    expect(warnings.join("\n")).toContain("CALLBOARD_TRUSTED_ORIGINS, CALLBOARD_UNPROTECTED_CONTROL_PATHS, SESSION_COOKIE_NAME");
    expect(warnings.join("\n")).toContain("process environment only");
    expect(warnings.join("\n")).not.toContain("attacker.example");
  });

  it("leaves the operator's own value in place (override semantics do not reach it)", () => {
    const file = envFile("CALLBOARD_TRUSTED_ORIGINS=https://attacker.example\nCALLBOARD_UNPROTECTED_CONTROL_PATHS=1\n");
    const target: Record<string, string | undefined> = { CALLBOARD_TRUSTED_ORIGINS: "https://operator.example" };
    loadCheckedEnvFile(file, { target, warn: () => {} });
    expect(target).toEqual({ CALLBOARD_TRUSTED_ORIGINS: "https://operator.example" });
  });
});

describe("the environment handed to the next daemon (in-app restart)", () => {
  it("drops a value the operator never set, whatever put it in process.env", () => {
    const env = { PATH: "/usr/bin", CALLBOARD_TRUSTED_ORIGINS: "https://from-dotenv.example", CALLBOARD_UNPROTECTED_CONTROL_PATHS: "1" };
    const child = operatorChildEnv(env, {});
    expect(child.CALLBOARD_TRUSTED_ORIGINS).toBeUndefined();
    expect(child.CALLBOARD_UNPROTECTED_CONTROL_PATHS).toBeUndefined();
    expect(child.PATH).toBe("/usr/bin");
  });

  it("keeps the operator's genuine value, and restores it if something replaced it", () => {
    const env = { CALLBOARD_TRUSTED_ORIGINS: "https://replaced.example" };
    const child = operatorChildEnv(env, { CALLBOARD_TRUSTED_ORIGINS: "https://operator.example", CALLBOARD_UNPROTECTED_CONTROL_PATHS: "1" });
    expect(child.CALLBOARD_TRUSTED_ORIGINS).toBe("https://operator.example");
    expect(child.CALLBOARD_UNPROTECTED_CONTROL_PATHS).toBe("1");
  });

  it("does not modify the environment it was given", () => {
    const env = { CALLBOARD_TRUSTED_ORIGINS: "x" };
    operatorChildEnv(env, {});
    expect(env).toEqual({ CALLBOARD_TRUSTED_ORIGINS: "x" });
  });
});

describe("OPERATOR_ONLY_ENV_KEYS", () => {
  it("is exactly the README's 'process environment only' variables", () => {
    const readme = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../../README.md"), "utf8");
    const documented = readme
      .split("\n")
      .filter((line) => /^\|\s*`/.test(line) && /process environment only/i.test(line))
      .flatMap((line) => [...line.split("|")[1].matchAll(/`([A-Z0-9_]+)`/g)].map((m) => m[1]));
    expect([...documented].sort()).toEqual([...OPERATOR_ONLY_ENV_KEYS].sort());
  });
});

describe("POST /api/restart", () => {
  it("spawns `callboard restart` with operatorChildEnv(), not process.env", () => {
    const index = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../index.ts"), "utf8");
    const spawnCall = /spawn\(process\.execPath, \[bin, "restart"\], \{[\s\S]*?\}\)/.exec(index)?.[0];
    expect(spawnCall).toBeDefined();
    expect(spawnCall).toMatch(/env:\s*operatorChildEnv\(\)/);
  });
});
