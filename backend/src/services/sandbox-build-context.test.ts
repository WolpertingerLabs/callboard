/**
 * The tar writer behind every sandbox build context (M-19): what it writes is
 * a valid archive of exactly its entries, and no name it is given can make an
 * entry land outside the context.
 */
import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TAR_MAX_ENTRY_SIZE, contextEntries, tarChunks, tarHeader, tarNameProblem, type TarEntry } from "./sandbox-build-context.js";

async function archive(entries: TarEntry[]): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of tarChunks(entries)) chunks.push(chunk);
  return Buffer.concat(chunks);
}
async function* chunksOf(...parts: string[]): AsyncGenerator<Buffer> {
  for (const part of parts) yield Buffer.from(part);
}

describe("sandbox build context tar", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const temp = () => {
    const dir = mkdtempSync(join(tmpdir(), "cb-tar-"));
    dirs.push(dir);
    return dir;
  };

  it("round-trips through the system tar: names, bytes, modes and parent directories", async () => {
    const long = `${"d".repeat(120)}/${"f".repeat(90)}`;
    const tar = await archive([
      ...contextEntries({ Dockerfile: "FROM x\n", "recipe/setup.sh": "echo hi\n", "recipe/empty": "" }),
      { name: "bin/tool", data: Buffer.from([0, 1, 2, 255]), mode: 0o755 },
      { name: "downloads/0", size: 10, body: chunksOf("01234", "56789") },
      { name: long, data: "deep" },
    ]);
    expect(tar.length % 512).toBe(0);
    const dir = temp();
    const file = join(dir, "context.tar");
    writeFileSync(file, tar);
    const listed = execFileSync("tar", ["-tf", file], { encoding: "utf8" }).trim().split("\n");
    expect(listed).toEqual([
      "Dockerfile",
      "recipe/",
      "recipe/empty",
      "recipe/setup.sh",
      "bin/",
      "bin/tool",
      "downloads/",
      "downloads/0",
      `${"d".repeat(120)}/`,
      long,
    ]);
    const out = join(dir, "out");
    execFileSync("mkdir", [out]);
    execFileSync("tar", ["-xf", file, "-C", out]);
    expect(readFileSync(join(out, "Dockerfile"), "utf8")).toBe("FROM x\n");
    expect(readFileSync(join(out, "recipe/setup.sh"), "utf8")).toBe("echo hi\n");
    expect(statSync(join(out, "recipe/setup.sh")).mode & 0o777).toBe(0o644);
    expect(readFileSync(join(out, "recipe/empty"), "utf8")).toBe("");
    expect([...readFileSync(join(out, "bin/tool"))]).toEqual([0, 1, 2, 255]);
    expect(statSync(join(out, "bin/tool")).mode & 0o777).toBe(0o755);
    expect(readFileSync(join(out, "downloads/0"), "utf8")).toBe("0123456789");
    expect(readFileSync(join(out, long), "utf8")).toBe("deep");
  });

  it("is deterministic: the same entries make the same bytes", async () => {
    const entries = () => contextEntries({ b: "2", a: "1", "c/d": "3" });
    expect((await archive(entries())).equals(await archive(entries()))).toBe(true);
  });

  it.each([
    ["", /empty/],
    ["/etc/passwd", /absolute/],
    ["../escape", /\.\. segment/],
    ["a/../../escape", /\.\. segment/],
    ["a/./b", /\. or \.\. segment/],
    ["a//b", /empty/],
    ["trailing/", /empty/],
    ["nul\u0000byte", /control character/],
    ["new\nline", /control character/],
    ["back\\slash", /backslash/],
    ["x".repeat(101), /longer than ustar allows/],
    [`${"p".repeat(156)}/name`, /longer than ustar allows/],
    [`dir/${"n".repeat(101)}`, /longer than ustar allows/],
  ])("refuses the entry name %j", async (name, problem) => {
    expect(tarNameProblem(name)).toMatch(problem);
    await expect(archive([{ name, data: "x" }])).rejects.toThrow(/Invalid build context entry name/);
  });

  it("checks every name before producing anything, and refuses duplicates and a file used as a directory", async () => {
    for (const [entries, message] of [
      [
        [
          { name: "ok", data: "x" },
          { name: "../bad", data: "y" },
        ],
        /Invalid build context entry name/,
      ],
      [
        [
          { name: "a", data: "1" },
          { name: "a", data: "2" },
        ],
        /Duplicate/,
      ],
      [
        [
          { name: "a", data: "1" },
          { name: "a/b", data: "2" },
        ],
        /inside the file a/,
      ],
      [
        [
          { name: "a/b", data: "1" },
          { name: "a", data: "2" },
        ],
        /inside the file a/,
      ],
    ] as [TarEntry[], RegExp][]) {
      const produced: Buffer[] = [];
      await expect(
        (async () => {
          for await (const chunk of tarChunks(entries)) produced.push(chunk);
        })(),
      ).rejects.toThrow(message);
      // Not a byte: the first entry is not written either.
      expect(produced).toEqual([]);
    }
  });

  it("fails a streamed entry that is longer or shorter than declared, or whose body throws, before the archive ends", async () => {
    await expect(archive([{ name: "f", size: 3, body: chunksOf("abcd") }])).rejects.toThrow(/longer than its 3 bytes/);
    await expect(archive([{ name: "f", size: 5, body: chunksOf("abcd") }])).rejects.toThrow(/shorter than its 5 bytes/);
    async function* throwing(): AsyncGenerator<Buffer> {
      yield Buffer.from("ab");
      throw new Error("changed after it was verified");
    }
    await expect(archive([{ name: "f", size: 4, body: throwing() }])).rejects.toThrow(/changed after it was verified/);
  });

  it("refuses a size ustar cannot hold", () => {
    expect(() => tarHeader("f", TAR_MAX_ENTRY_SIZE + 1, 0o644, "file")).toThrow(/too large/);
    expect(tarHeader("f", TAR_MAX_ENTRY_SIZE, 0o644, "file").length).toBe(512);
  });
});
