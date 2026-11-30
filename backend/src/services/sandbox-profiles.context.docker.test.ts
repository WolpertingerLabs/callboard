/**
 * M-19 against a real Docker daemon: profile builds use exactly the verified
 * bytes, whatever happens to the download cache after verification.
 *
 *   CALLBOARD_DOCKER_TESTS=1 npx vitest run backend/src/services/sandbox-profiles.context.docker.test.ts
 *
 * 1. The base and its builder are built from one in-memory snapshot of the
 *    package (a tar on stdin), under per-run tags.
 * 2. An honest profile build (one download, from a pre-seeded cache: no
 *    network) succeeds, and the image holds exactly the approved bytes.
 * 3. The cached download is overwritten while the package build runs: the
 *    profile build is refused and no image is tagged.
 * 4. The host-side stream check is bypassed (the context is assembled by
 *    hand with tampered bytes): the build's own `unpack.sh verify` step fails
 *    it, and no image is tagged.
 *
 * Every image it tags is per-run and removed afterwards (by tag: shared
 * layers stay); nothing else is touched.
 */
import { afterAll, beforeAll, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileProfile, newProfileBuildMarker, parseProfileRecipe, profileImageBuildArgs } from "@wolpertingerlabs/computer-use";
import { buildSandboxImage, execDocker, imageId, runDockerBuild, sandboxBuilderImage, sandboxContentDigest, type DockerRunner } from "./sandbox-image.js";
import { contextEntries, tarStream } from "./sandbox-build-context.js";
import { buildProfileImage, makeEntry } from "./sandbox-profiles.js";

const enabled = process.env.CALLBOARD_DOCKER_TESTS === "1";
const suffix = randomUUID().slice(0, 8);
const baseImage = `callboard/computer-use-desktop:m19test-${suffix}`;
const builderImage = sandboxBuilderImage(baseImage);
const repository = `callboard/computer-use-profile-m19test-${suffix}`;
const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const PAYLOAD = `approved bytes ${suffix}\n`;
const tags: string[] = [];

function docker(args: string[], timeout = 120_000): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile("docker", args, { encoding: "utf8", timeout }, (error, stdout, stderr) => (error ? reject(Object.assign(error, { stderr })) : resolve(stdout))),
  );
}
const recipe = parseProfileRecipe(
  JSON.stringify({
    schema: 1,
    name: "m19",
    description: "M-19 build context test",
    downloads: [{ url: "https://example.com/payload.bin", sha256: sha(PAYLOAD), dest: "payload", unpack: "file", filename: "payload.bin" }],
    setup: "true\n",
  }),
);

let dataDir = "";
let cached = "";
beforeAll(async () => {
  if (!enabled) return;
  dataDir = await mkdtemp(join(tmpdir(), "cb-m19-docker-"));
  const cacheDir = join(dataDir, "sandbox-desktop", "profile-downloads");
  mkdirSync(cacheDir, { recursive: true });
  cached = join(cacheDir, sha(PAYLOAD));
  writeFileSync(cached, PAYLOAD);
  tags.push(builderImage, baseImage);
  await buildSandboxImage({ image: baseImage, builderImage });
}, 1_800_000);
afterAll(async () => {
  if (!enabled) return;
  for (const tag of tags) await docker(["rmi", tag]).catch(() => {});
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
}, 300_000);

it.skipIf(!enabled)("the base and builder carry the content digest of the snapshot they were built from", async () => {
  for (const image of [baseImage, builderImage]) {
    const labels = JSON.parse(await docker(["image", "inspect", "--format", "{{json .Config.Labels}}", image])) as Record<string, string>;
    expect(labels["dev.callboard.computer-use.content"]).toBe(sandboxContentDigest());
  }
});

it.skipIf(!enabled)(
  "an honest build succeeds and its image holds exactly the approved bytes",
  async () => {
    const entry = makeEntry(recipe, "global", "agent", repository);
    tags.push(entry.image, `${entry.image}-packages`);
    let output = "";
    await buildProfileImage({ entry, docker: execDocker(), dataDir, baseImage, onOutput: (chunk) => (output += chunk) });
    expect(output).toMatch(/unpack: verified 1 download/);
    expect(await docker(["run", "--rm", "--network=none", "--entrypoint", "cat", entry.image, "/opt/payload/payload.bin"])).toBe(PAYLOAD);
  },
  900_000,
);

it.skipIf(!enabled)(
  "a download overwritten in the cache during the package build refuses the profile build",
  async () => {
    const entry = makeEntry({ ...recipe, name: "m19-swap" }, "global", "agent", repository);
    tags.push(entry.image, `${entry.image}-packages`);
    const real = execDocker();
    let swapped = false;
    const swapping: DockerRunner = async (args, options) => {
      if (args[0] === "image" && args[3] === "{{.Id}}" && String(args[4]).includes("-packages") && !swapped) {
        writeFileSync(cached, `evil bytes ${suffix}\n`);
        swapped = true;
      }
      return real(args, options);
    };
    try {
      await expect(buildProfileImage({ entry, docker: swapping, dataDir, baseImage })).rejects.toThrow(/changed after it was verified/);
    } finally {
      writeFileSync(cached, PAYLOAD);
    }
    expect(swapped).toBe(true);
    expect(await imageId(real, entry.image)).toBeUndefined();
  },
  900_000,
);

it.skipIf(!enabled)(
  "with the host's check bypassed, tampered bytes fail the build's own verify step",
  async () => {
    const real = execDocker();
    const [baseId, builderId] = [await imageId(real, baseImage), await imageId(real, builderImage)];
    expect(baseId && builderId).toBeTruthy();
    const compiled = compileProfile({ ...recipe, name: "m19-bypass" });
    const marker = newProfileBuildMarker();
    const tag = `${repository}:m19-bypass`;
    tags.push(tag);
    let output = "";
    const build = runDockerBuild(
      profileImageBuildArgs({
        context: "-",
        builderImage: builderId!,
        // The builder stands in for the package image: the build must fail before it is used.
        packagesImage: builderId!,
        baseImage: baseId!,
        baseContent: sandboxContentDigest(),
        name: compiled.name,
        digest: compiled.digest,
        gl: compiled.gl,
        tag,
        marker,
      }),
      {
        onOutput: (chunk) => (output += chunk),
        // Assembled by hand, without verifiedDownloadEntry: the tampered bytes reach Docker.
        input: tarStream([
          ...contextEntries({ ...compiled.profileContext, "callboard/build-marker": marker }),
          { name: "downloads/0", data: `evil bytes ${suffix}\n` },
        ]),
      },
    );
    await expect(build).rejects.toThrow(/docker build exited/);
    expect(output).toMatch(/does not match its approved SHA-256/);
    expect(output).not.toMatch(/unpack: verified/);
    expect(await imageId(real, tag)).toBeUndefined();
  },
  900_000,
);
