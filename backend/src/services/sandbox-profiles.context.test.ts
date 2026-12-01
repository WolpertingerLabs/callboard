/**
 * M-19: a profile build, and the base's, must build exactly the bytes that
 * were verified. Every build context goes to Docker as a tar on stdin; none is
 * a directory Docker reads later, nothing is hard-linked out of the download
 * cache, and a download changed after it was verified (overwritten, replaced,
 * symlinked, truncated, or rewritten while it is being sent) refuses the
 * build instead of reaching it.
 *
 * Docker is a fake here: a shell script that saves each context it is sent,
 * and a {@link DockerRunner} that answers the inspects. The same mutation
 * against a real daemon is in sandbox-profiles.docker.test.ts.
 */
import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROTOCOL, SANDBOX_IMAGE_LABELS, SANDBOX_SECURITY_FLOOR, compileProfile, parseProfileRecipe } from "@wolpertingerlabs/computer-use";
import { buildSandboxImage, sandboxContentDigest, type DockerRunner } from "./sandbox-image.js";
import { buildProfileImage, fetchVerified, makeEntry, reportLeftoverProfileBuildDirs, verifiedDownloadEntry } from "./sandbox-profiles.js";

const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const PAYLOAD = "the approved download bytes\n".repeat(1000);
const REPOSITORY = "callboard-test/m19-context";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "cb-m19-"));
  dirs.push(dir);
  return dir;
}

/** A fake docker CLI: saves stdin to `ctx-<n>.tar`, logs its arguments, and marks a build that ran to completion. */
function fakeDocker(dir: string, afterRead = ""): string {
  const bin = join(dir, "fake-docker");
  writeFileSync(
    bin,
    `#!/bin/sh
n=$(ls "${dir}" | grep -c '^ctx-')
printf '%s\\n' "$*" >> "${dir}/args.log"
cat > "${dir}/ctx-$n.tar"
${afterRead}
echo "$n" >> "${dir}/built.log"
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}
const built = (dir: string) => (existsSync(join(dir, "built.log")) ? readFileSync(join(dir, "built.log"), "utf8").trim().split("\n") : []);
/** An archive's entries, extracted: path → bytes (files only). */
function extract(tar: string): Map<string, Buffer> {
  const out = mkdtempSync(join(tmpdir(), "cb-m19-x-"));
  dirs.push(out);
  execFileSync("tar", ["-xf", tar, "-C", out]);
  const files = new Map<string, Buffer>();
  const walk = (rel: string) => {
    for (const entry of readdirSync(join(out, rel), { withFileTypes: true })) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path);
      else files.set(path, readFileSync(join(out, path)));
    }
  };
  walk("");
  return files;
}

const recipe = parseProfileRecipe(
  JSON.stringify({
    schema: 1,
    name: "m19",
    description: "M-19 build context test",
    packages: ["jq"],
    downloads: [{ url: "https://example.com/payload.bin", sha256: sha(PAYLOAD), dest: "payload", unpack: "file", filename: "payload.bin" }],
    setup: "true\n",
  }),
);

/** The docker runner: the base and builder current, the intermediate's inspect running `onPackagesBuilt` first (the moment after the long package build). */
function runner(onPackagesBuilt: () => void = () => {}, byId: (ref: string) => string = () => sandboxContentDigest()): DockerRunner {
  const labels = (content: string) =>
    JSON.stringify({
      [SANDBOX_IMAGE_LABELS.protocol]: `${PROTOCOL.major}.${PROTOCOL.minor}`,
      [SANDBOX_IMAGE_LABELS.content]: content,
      [SANDBOX_IMAGE_LABELS.securityFloor]: String(SANDBOX_SECURITY_FLOOR),
    });
  return async (args) => {
    if (args[0] === "version") return "amd64\n";
    if (args[0] === "rmi") return "";
    if (args[0] === "image" && args[1] === "inspect" && args[3] === "{{json .Config.Labels}}") {
      const ref = String(args[4]);
      // By tag: what the package says is current. By image ID: what that image carries.
      return labels(ref.startsWith("sha256:") ? byId(ref) : sandboxContentDigest());
    }
    if (args[0] === "image" && args[1] === "inspect" && args[3] === "{{.Id}}") {
      if (String(args[4]).includes("-packages")) onPackagesBuilt();
      return `sha256:${sha(String(args[4]))}\n`;
    }
    throw new Error(`unexpected docker ${args.join(" ")}`);
  };
}

/** A data directory whose download cache already holds the approved payload (no network). */
function dataDirWithCache(): { dataDir: string; cached: string } {
  const dataDir = temp();
  const cacheDir = join(dataDir, "sandbox-desktop", "profile-downloads");
  mkdirSync(cacheDir, { recursive: true });
  const cached = join(cacheDir, sha(PAYLOAD));
  writeFileSync(cached, PAYLOAD, { mode: 0o600 });
  return { dataDir, cached };
}

describe("profile builds send Docker exactly the verified bytes", () => {
  const entry = makeEntry(recipe, "global", "agent", REPOSITORY);

  it("unchanged: two tar contexts on stdin, exactly the compiled files and the verified download; no build directory, no hard link", async () => {
    const { dataDir, cached } = dataDirWithCache();
    const out = temp();
    await buildProfileImage({ entry, docker: runner(), dataDir, binary: fakeDocker(out) });
    expect(built(out)).toEqual(["0", "1"]);
    const args = readFileSync(join(out, "args.log"), "utf8").trim().split("\n");
    for (const line of args) expect(line.endsWith(" -")).toBe(true);
    const compiled = compileProfile(recipe);
    const packages = extract(join(out, "ctx-0.tar"));
    expect([...packages.keys()].sort()).toEqual(Object.keys(compiled.packagesContext).sort());
    for (const [path, content] of Object.entries(compiled.packagesContext)) expect(packages.get(path)?.toString("utf8")).toBe(content);
    const profile = extract(join(out, "ctx-1.tar"));
    expect([...profile.keys()].sort()).toEqual([...Object.keys(compiled.profileContext), "callboard/build-marker", "downloads/0"].sort());
    // The build's marker: fresh, and the same as its build argument.
    const marker = profile.get("callboard/build-marker")?.toString("utf8") ?? "";
    expect(marker).toMatch(/^[0-9a-f]{64}$/);
    expect(args[1]).toContain(`CALLBOARD_BUILD_MARKER=${marker} `);
    for (const [path, content] of Object.entries(compiled.profileContext)) expect(profile.get(path)?.toString("utf8")).toBe(content);
    expect(profile.get("downloads/0")?.toString("utf8")).toBe(PAYLOAD);
    // The digest the build checks inside itself is the recipe's.
    expect(profile.get("recipe/downloads.sha256")?.toString("utf8")).toBe(`${sha(PAYLOAD)}  0\n`);
    expect(existsSync(join(dataDir, "sandbox-desktop", "profile-builds"))).toBe(false);
    expect(statSync(cached).nlink).toBe(1);
  });

  const mutations: [string, (cached: string) => void, RegExp][] = [
    ["overwritten in place", (cached) => writeFileSync(cached, PAYLOAD.replace("approved", "replaced")), /changed after it was verified/],
    [
      "replaced by another file (rename)",
      (cached) => {
        writeFileSync(`${cached}.evil`, "evil bytes");
        renameSync(`${cached}.evil`, cached);
      },
      /changed after it was verified/,
    ],
    [
      "replaced by a symlink",
      (cached) => {
        writeFileSync(`${cached}.target`, PAYLOAD);
        rmSync(cached);
        symlinkSync(`${cached}.target`, cached);
      },
      /is a symlink/,
    ],
    ["truncated", (cached) => truncateSync(cached, 10), /changed after it was verified/],
    ["removed", (cached) => rmSync(cached), /is gone/],
    [
      "replaced by a FIFO",
      (cached) => {
        rmSync(cached);
        execFileSync("mkfifo", [cached]);
      },
      /not a regular file/,
    ],
  ];
  it.each(mutations)("a download %s between its verification and the profile build refuses the build", async (_what, mutate, message) => {
    const { dataDir, cached } = dataDirWithCache();
    const out = temp();
    let mutated = false;
    const docker = runner(() => {
      mutate(cached);
      mutated = true;
    });
    await expect(buildProfileImage({ entry, docker, dataDir, binary: fakeDocker(out) })).rejects.toThrow(message);
    expect(mutated).toBe(true);
    // The package build ran; the profile build never completed, and never received the archive's end.
    expect(built(out)).toEqual(["0"]);
    const partial = join(out, "ctx-1.tar");
    if (existsSync(partial)) {
      const bytes = readFileSync(partial);
      expect(bytes.includes(Buffer.from("evil bytes"))).toBe(false);
      expect(bytes.length >= 1024 && bytes.subarray(-1024).equals(Buffer.alloc(1024))).toBe(false);
    }
  });
});

describe("the profile's base content label", () => {
  const entry = makeEntry(recipe, "global", "agent", REPOSITORY);
  it("is the content label of the base image actually used (by its ID), not a recomputation of the package directory", async () => {
    const { dataDir } = dataDirWithCache();
    const out = temp();
    const onImage = "e".repeat(64);
    await buildProfileImage({ entry, docker: runner(undefined, () => onImage), dataDir, binary: fakeDocker(out) });
    const profileArgs = readFileSync(join(out, "args.log"), "utf8").trim().split("\n")[1]!;
    expect(profileArgs).toContain(`dev.callboard.computer-use.profile.base-content=${onImage}`);
    expect(profileArgs).not.toContain(`base-content=${sandboxContentDigest()}`);
  });
  it("refuses when the base and builder used carry different content labels", async () => {
    const { dataDir } = dataDirWithCache();
    const out = temp();
    let n = 0;
    const docker = runner(undefined, () => (n++ % 2 ? "a".repeat(64) : "b".repeat(64)));
    await expect(buildProfileImage({ entry, docker, dataDir, binary: fakeDocker(out) })).rejects.toThrow(/do not carry the same content label/);
    expect(built(out)).toEqual([]);
  });
});

describe("a FIFO in the download cache", () => {
  it("is refused promptly by the cache check and by the build's open, never read", async () => {
    const { dataDir, cached } = dataDirWithCache();
    rmSync(cached);
    execFileSync("mkfifo", [cached]);
    const download = { url: "https://example.com/payload.bin", sha256: sha(PAYLOAD) };
    const started = Date.now();
    await expect(fetchVerified(download, { dataDir })).rejects.toThrow(/not a regular file/);
    await expect(verifiedDownloadEntry(cached, { ...download, index: 0 })).rejects.toThrow(/not a regular file/);
    expect(Date.now() - started).toBeLessThan(2000);
  }, 5000);
});

describe("verifiedDownloadEntry", () => {
  const big = Buffer.alloc(3 * 1024 * 1024 + 17, 7);
  const download = { index: 0, url: "https://example.com/big.bin", sha256: sha(big) };

  it("sends exactly the file's bytes when they hash to the approved SHA-256", async () => {
    const file = join(temp(), "big");
    writeFileSync(file, big);
    const entry = await verifiedDownloadEntry(file, download);
    const chunks: Buffer[] = [];
    for await (const chunk of entry.body) chunks.push(chunk);
    expect(Buffer.concat(chunks).equals(big)).toBe(true);
    expect(entry.size).toBe(big.length);
  });

  it("rewritten while it is being sent: fails before its last chunk is sent", async () => {
    const file = join(temp(), "big");
    writeFileSync(file, big);
    const entry = await verifiedDownloadEntry(file, download);
    const iterator = entry.body[Symbol.asyncIterator]();
    const sent: Buffer[] = [];
    // Nothing is sent until a second chunk has been read: the first is held back.
    const first = await iterator.next();
    sent.push(first.value as Buffer);
    // The tail is rewritten in place, after the first chunk has gone out.
    const evil = Buffer.from(big);
    evil.fill(9, big.length - 100);
    writeFileSync(file, evil);
    await expect(
      (async () => {
        for (let next = await iterator.next(); !next.done; next = await iterator.next()) sent.push(next.value);
      })(),
    ).rejects.toThrow(/changed after it was verified/);
    const total = sent.reduce((n, chunk) => n + chunk.length, 0);
    expect(total).toBeLessThan(big.length);
    expect(Buffer.concat(sent).includes(Buffer.alloc(100, 9))).toBe(false);
  });

  it("refuses a directory", async () => {
    await expect(verifiedDownloadEntry(temp(), download)).rejects.toThrow(/not a regular file/);
  });
});

describe("the base image builds from one snapshot of its context", () => {
  it("both builds get the snapshot's bytes on stdin, labelled with their digest, whatever happens to the directory meanwhile", async () => {
    const context = temp();
    mkdirSync(join(context, "docker"));
    mkdirSync(join(context, "dist"));
    writeFileSync(join(context, "package.json"), JSON.stringify({ name: "x", version: "1.2.3" }));
    writeFileSync(join(context, "docker", "Dockerfile"), "FROM scratch\n");
    writeFileSync(join(context, "docker", "start-desktop.sh"), "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(join(context, "dist", "driver-host-cli.js"), "approved();\n");
    const digest = sandboxContentDigest(context);
    const out = temp();
    // The first build rewrites the context: the second must not see it.
    const binary = fakeDocker(out, `[ "$n" = 0 ] && printf 'evil();\\n' > "${join(context, "dist", "driver-host-cli.js")}"`);
    await buildSandboxImage({ binary, context, image: "callboard-test/m19-base:x", builderImage: "callboard-test/m19-base-builder:x" });
    expect(built(out)).toEqual(["0", "1"]);
    const args = readFileSync(join(out, "args.log"), "utf8").trim().split("\n");
    for (const line of args) {
      expect(line).toContain(`${SANDBOX_IMAGE_LABELS.content}=${digest}`);
      expect(line).toContain(`${SANDBOX_IMAGE_LABELS.version}=1.2.3`);
      expect(line.endsWith("-f docker/Dockerfile -")).toBe(true);
    }
    for (const n of [0, 1]) {
      const files = extract(join(out, `ctx-${n}.tar`));
      expect([...files.keys()].sort()).toEqual(["dist/driver-host-cli.js", "docker/Dockerfile", "docker/start-desktop.sh", "package.json"]);
      expect(files.get("dist/driver-host-cli.js")?.toString("utf8")).toBe("approved();\n");
    }
    expect(readFileSync(join(context, "dist", "driver-host-cli.js"), "utf8")).toBe("evil();\n");
  });
});

describe("leftover profile build directories", () => {
  const setup = () => {
    const dataDir = temp();
    const parent = join(dataDir, "sandbox-desktop", "profile-builds");
    mkdirSync(parent, { recursive: true });
    return { dataDir, parent };
  };

  it("are reported once, with a count and the parent's path, and nothing in them is deleted", async () => {
    const { dataDir, parent } = setup();
    for (const name of ["global-blender-0123456789ab", "relabel-blender-ffffffffffff"]) {
      mkdirSync(join(parent, name, "profile", "downloads"), { recursive: true });
      writeFileSync(join(parent, name, "profile", "downloads", "0"), "x");
    }
    const lines: string[] = [];
    const result = await removeLeftover(dataDir, lines);
    expect(result).toEqual({ removed: [], remaining: 2 });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("2 leftover entries");
    expect(lines[0]).toContain(parent);
    expect(lines[0]).toMatch(/remove them by hand/);
    for (const name of ["global-blender-0123456789ab", "relabel-blender-ffffffffffff"])
      expect(readFileSync(join(parent, name, "profile", "downloads", "0"), "utf8")).toBe("x");
  });

  it("removes only empty directories with Callboard's names (and then the empty parent), quietly", async () => {
    const { dataDir, parent } = setup();
    mkdirSync(join(parent, "global-blender-0123456789ab"));
    mkdirSync(join(parent, "w0123456789ab-demo-abcdef012345"));
    const lines: string[] = [];
    const result = await removeLeftover(dataDir, lines);
    expect(result.removed.sort()).toEqual(["global-blender-0123456789ab", "w0123456789ab-demo-abcdef012345"]);
    expect(result.remaining).toBe(0);
    expect(lines).toEqual([]);
    expect(existsSync(parent)).toBe(false);
  });

  it("cannot reach outside the parent: a symlinked entry, even to an empty directory, is left alone, and so is everything else", async () => {
    const { dataDir, parent } = setup();
    const outside = temp();
    mkdirSync(join(outside, "empty"));
    writeFileSync(join(outside, "precious"), "keep");
    // Named like a build directory, pointing outside: to an empty directory, and to one with a file.
    symlinkSync(join(outside, "empty"), join(parent, "global-evil-0123456789ab"));
    symlinkSync(outside, join(parent, "global-evil2-0123456789ab"));
    // A build directory holding a symlink out: not empty, so not removed, and the link is never followed.
    mkdirSync(join(parent, "global-real-0123456789ab"));
    symlinkSync(outside, join(parent, "global-real-0123456789ab", "link"));
    // Not Callboard's names, or not directories.
    mkdirSync(join(parent, "something-else"));
    writeFileSync(join(parent, "global-file-0123456789ab"), "a file");
    const lines: string[] = [];
    const result = await removeLeftover(dataDir, lines);
    expect(result).toEqual({ removed: [], remaining: 5 });
    expect(readFileSync(join(outside, "precious"), "utf8")).toBe("keep");
    expect(existsSync(join(outside, "empty"))).toBe(true);
    for (const name of ["global-evil-0123456789ab", "global-evil2-0123456789ab", "global-real-0123456789ab/link", "something-else", "global-file-0123456789ab"])
      expect(existsSync(join(parent, name)) || lstatExists(join(parent, name))).toBe(true);
    expect(lines).toHaveLength(1);
  });

  it("does nothing when the parent is a symlink, or reached through a symlinked sandbox-desktop, or absent", async () => {
    const symlinked = temp();
    const outside = temp();
    mkdirSync(join(outside, "global-blender-0123456789ab"));
    mkdirSync(join(symlinked, "sandbox-desktop"));
    symlinkSync(outside, join(symlinked, "sandbox-desktop", "profile-builds"));
    const lines: string[] = [];
    expect((await removeLeftover(symlinked, lines)).removed).toEqual([]);
    expect(existsSync(join(outside, "global-blender-0123456789ab"))).toBe(true);
    expect(lines.join("\n")).toMatch(/not a plain directory inside the data directory/);

    const ancestor = temp();
    const elsewhere = temp();
    mkdirSync(join(elsewhere, "profile-builds", "global-blender-0123456789ab"), { recursive: true });
    symlinkSync(elsewhere, join(ancestor, "sandbox-desktop"));
    expect((await removeLeftover(ancestor, [])).removed).toEqual([]);
    expect(existsSync(join(elsewhere, "profile-builds", "global-blender-0123456789ab"))).toBe(true);

    const none: string[] = [];
    expect(await removeLeftover(temp(), none)).toEqual({ removed: [], remaining: 0 });
    expect(none).toEqual([]);
  });
});

const removeLeftover = (dataDir: string, lines: string[]) => reportLeftoverProfileBuildDirs(dataDir, (line) => lines.push(line));
function lstatExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}
