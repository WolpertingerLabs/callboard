/**
 * The workflow action-pin check (scripts/check-action-pins.mjs), and the repo's
 * own workflows passing it.
 */
import { describe, it, expect } from "vitest";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fileErrors, findUses, pinError, repoErrors } from "./check-action-pins.mjs";

const SHA = "11d5960a326750d5838078e36cf38b85af677262";

describe("pinError", () => {
  it("accepts a full SHA with a version comment", () => {
    expect(pinError(`actions/checkout@${SHA}`, "v4.4.0")).toBeNull();
    expect(pinError(`github/codeql-action/init@${SHA}`, "v3.1.0")).toBeNull();
  });

  it("rejects mutable tags and branches", () => {
    expect(pinError("actions/checkout@v4", "")).toMatch(/40-character commit SHA/);
    expect(pinError("actions/checkout@v4.4.0", "")).toMatch(/40-character commit SHA/);
    expect(pinError("actions/checkout@main", "")).toMatch(/40-character commit SHA/);
  });

  it("rejects a short or uppercase SHA", () => {
    expect(pinError(`actions/checkout@${SHA.slice(0, 7)}`, "v4")).toMatch(/40-character/);
    expect(pinError(`actions/checkout@${SHA.toUpperCase()}`, "v4")).toMatch(/40-character/);
  });

  it("requires the version comment", () => {
    expect(pinError(`actions/checkout@${SHA}`, "")).toMatch(/comment/);
  });

  it("rejects a reference with no @", () => {
    expect(pinError("actions/checkout", "")).toMatch(/no @/);
  });

  it("exempts local actions", () => {
    expect(pinError("./.github/actions/setup", "")).toBeNull();
  });

  it("requires a digest on docker actions", () => {
    expect(pinError("docker://alpine:3.20", "")).toMatch(/sha256/);
    expect(pinError(`docker://alpine@sha256:${"a".repeat(64)}`, "")).toBeNull();
  });
});

describe("findUses", () => {
  it("finds step and job-level uses, quoted or not, with comments", () => {
    const yaml = [
      "jobs:",
      "  call:",
      `    uses: "org/repo/.github/workflows/x.yml@${SHA}" # v1.0.0`,
      "  a:",
      "    steps:",
      `      - uses: actions/checkout@${SHA} # v4.4.0`,
      "      - name: x",
      "        uses: 'actions/setup-node@v4'",
      "      - run: echo uses: nothing",
    ].join("\n");
    expect(findUses(yaml)).toEqual([
      { line: 3, ref: `org/repo/.github/workflows/x.yml@${SHA}`, comment: "v1.0.0" },
      { line: 6, ref: `actions/checkout@${SHA}`, comment: "v4.4.0" },
      { line: 8, ref: "actions/setup-node@v4", comment: "" },
    ]);
  });

  it("reports offenders with file and line", () => {
    expect(fileErrors("w.yml", "steps:\n  - uses: actions/checkout@v4\n")).toEqual([
      "w.yml:2: actions/checkout@v4 is not pinned to a full 40-character commit SHA",
    ]);
  });
});

describe("this repo's workflows", () => {
  it("pin every action to a commit SHA", () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), "..");
    expect(repoErrors(root)).toEqual([]);
  });
});
