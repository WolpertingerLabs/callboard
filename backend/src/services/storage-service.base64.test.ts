/**
 * `decodeBase64Strict` is a linear scan, not a regex: the regex it replaced
 * overflowed V8's stack on inputs above about 8 MB.
 */
import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.CALLBOARD_DATA_DIR = mkdtempSync(join(tmpdir(), "callboard-b64-"));
const { decodeBase64Strict } = await import("./storage-service.js");

describe("decodeBase64Strict", () => {
  it.each(["", "YQ==", "YWI=", "YWJj", "+/+/", "YW Jj\n", Buffer.from([0, 255, 128, 7, 9]).toString("base64")])("accepts %j", (s) => {
    expect(decodeBase64Strict(s).equals(Buffer.from(s.replace(/\s+/g, ""), "base64"))).toBe(true);
  });

  it.each(["Y", "YQ", "YQ=", "YQ===", "Y===", "====", "Y=Q=", "YQ==YQ==", "YW-j", "YW_j", "not base64!", "YWJj\0"])("rejects %j", (s) => {
    expect(() => decodeBase64Strict(s)).toThrow(/not valid base64/);
  });

  it("decodes a 30 MB item (40 MB of base64) without overflowing the stack", () => {
    const bytes = Buffer.alloc(30 * 1024 * 1024, 0x5a);
    expect(decodeBase64Strict(bytes.toString("base64")).equals(bytes)).toBe(true);
  });

  it("rejects a bad character at the very end of a large input", () => {
    const s = Buffer.alloc(12 * 1024 * 1024).toString("base64");
    expect(() => decodeBase64Strict(`${s.slice(0, -4)}AA*A`)).toThrow(/not valid base64/);
  });
});
