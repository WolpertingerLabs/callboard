/**
 * unlinkKnownFile / removeEmptyDir: one exact name in one expected directory,
 * never through a symlink, never a directory tree — with the /proc descriptor
 * path (Linux) and with the path-based fallback (macOS).
 */
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPlainName, removeEmptyDir, setSafeUnlinkProcFdForTests, unlinkKnownFile } from "./safe-unlink.js";

const root = mkdtempSync(join(tmpdir(), "callboard-safe-unlink-"));

afterEach(() => setSafeUnlinkProcFdForTests(undefined));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe.each([
  ["descriptor-pinned", undefined],
  ["path-checked", false],
] as const)("%s", (label, procFd) => {
  const data = join(root, label);

  function fresh() {
    rmSync(data, { recursive: true, force: true });
    mkdirSync(join(data, "store"), { recursive: true });
    setSafeUnlinkProcFdForTests(procFd);
  }

  it("removes a regular file by exact name", () => {
    fresh();
    writeFileSync(join(data, "store", "a.txt"), "x");
    expect(unlinkKnownFile(data, ["store"], "a.txt")).toBe("removed");
    expect(existsSync(join(data, "store", "a.txt"))).toBe(false);
    expect(unlinkKnownFile(data, ["store"], "a.txt")).toBe("absent");
    expect(unlinkKnownFile(data, ["missing"], "a.txt")).toBe("absent");
  });

  it("refuses a symlink named like the file, leaving its target", () => {
    fresh();
    const target = join(root, `${label}-target.txt`);
    writeFileSync(target, "keep");
    symlinkSync(target, join(data, "store", "a.txt"));
    expect(unlinkKnownFile(data, ["store"], "a.txt")).toBe("refused");
    expect(readFileSync(target, "utf-8")).toBe("keep");
  });

  it("refuses when a directory on the way is a symlink", () => {
    fresh();
    const elsewhere = join(root, `${label}-elsewhere`);
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(join(elsewhere, "a.txt"), "keep");
    symlinkSync(elsewhere, join(data, "linked"));
    expect(unlinkKnownFile(data, ["linked"], "a.txt")).toBe("refused");
    expect(readFileSync(join(elsewhere, "a.txt"), "utf-8")).toBe("keep");
  });

  it("never removes a directory as a file, nor a non-empty directory", () => {
    fresh();
    mkdirSync(join(data, "store", "sub"));
    writeFileSync(join(data, "store", "sub", "f"), "keep");
    expect(unlinkKnownFile(data, ["store"], "sub")).toBe("refused");
    expect(removeEmptyDir(data, ["store"], "sub")).toBe("not-empty");
    expect(existsSync(join(data, "store", "sub", "f"))).toBe(true);
    rmSync(join(data, "store", "sub", "f"));
    expect(removeEmptyDir(data, ["store"], "sub")).toBe("removed");
  });

  it("refuses names that are not one plain component", () => {
    fresh();
    writeFileSync(join(data, "x"), "keep");
    for (const bad of ["../x", "..", ".", "", "a/b", "a\0b"]) expect(unlinkKnownFile(data, ["store"], bad)).toBe("refused");
    expect(unlinkKnownFile(data, [".."], "x")).toBe("refused");
    expect(existsSync(join(data, "x"))).toBe(true);
  });
});

it("isPlainName", () => {
  expect(isPlainName("1.html")).toBe(true);
  expect(isPlainName("a b")).toBe(true);
  expect(isPlainName("a\\b")).toBe(false);
});
