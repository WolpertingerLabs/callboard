/**
 * M-23 without Docker: the pieces of a profile build's resource envelope that
 * run on this side. The build's own bounds, against a real daemon, are in
 * sandbox-profiles.budgets.docker.test.ts.
 */
import { describe, expect, it } from "vitest";
import { hostname } from "node:os";
import { PROFILE_BUILD_LIMITS, profileBuildResourceArgs } from "@wolpertingerlabs/computer-use";
import { buildLeftovers, leftoverNote, buildProfileImage, dockerDiskProblem, makeEntry, PROFILE_BUILD_MIN_FREE_BYTES } from "./sandbox-profiles.js";
import type { DockerRunner } from "./sandbox-image.js";
import { parseProfileRecipe } from "@wolpertingerlabs/computer-use";

/** A docker that knows a few images (with parents), records what it was asked, and refuses `rmi` of anything in `inUse`. */
function fakeDocker(images: Record<string, { tags: number; parent?: string }>, inUse: string[] = []) {
  const calls: string[][] = [];
  const docker: DockerRunner = async (args) => {
    calls.push([...args]);
    if (args[0] === "images")
      return Object.keys(images)
        .map((id) => `sha256:${id}\n`)
        .join("");
    if (args[0] === "image" && args[1] === "inspect") {
      const image = images[String(args.at(-1)).replace(/^sha256:/, "")];
      if (!image) throw new Error("No such image");
      return args[3] === "{{len .RepoTags}}" ? `${image.tags}\n` : `${image.tags}\t${image.parent ? `sha256:${image.parent}` : "<no value>"}\n`;
    }
    if (args[0] === "rmi") {
      const id = String(args.at(-1)).replace(/^sha256:/, "");
      if (inUse.includes(id)) throw new Error("conflict: image has dependent child images");
      delete images[id];
      return "";
    }
    throw new Error(`unexpected docker ${args.join(" ")}`);
  };
  return { docker, calls, images };
}
const id = (c: string) => c.repeat(64);
const printedAs = (...ids: string[]) => ids.map((i) => ` ---> ${i.slice(0, 12)}`).join("\n") + "\n";

describe("buildLeftovers", () => {
  it("names the new, untagged layers a failed build printed as its own steps, and removes nothing", async () => {
    const builder = id("b");
    const other = id("a"); // another build's, new and untagged, taken here from the cache
    const { docker, calls, images } = fakeDocker({ [builder]: { tags: 1 } });
    const leftovers = buildLeftovers(docker);
    await leftovers.begin();
    Object.assign(images, { [other]: { tags: 0, parent: builder }, [id("1")]: { tags: 0, parent: other }, [id("2")]: { tags: 1, parent: id("1") } });
    const output = `Step 1/4 : FROM sha256:${builder}\n${printedAs(builder)}Step 2/4 : COPY a /a\n ---> Using cache\n${printedAs(other)}Step 3/4 : RUN x\n${printedAs(id("1"))}Step 4/4 : LABEL y\n${printedAs(id("2"))}`;
    // Split mid-line: lines are reassembled across chunks.
    for (let i = 0; i < output.length; i += 7) leftovers.onOutput(output.slice(i, i + 7));
    // The cache hit (another build's) and the FROM are never named; the tagged one is not dangling.
    expect(await leftovers.report()).toEqual([`sha256:${id("1")}`]);
    expect(calls.filter((c) => c[0] === "rmi")).toEqual([]);
    expect(leftoverNote([`sha256:${id("1")}`])).toMatch(
      /left 1 untagged layer behind: 111111111111\. Callboard removes no image it did not tag\. .*docker rmi <id>/,
    );
    expect(leftoverNote([])).toBe("");
  });

  it("names nothing without a snapshot, nothing that was there before, and nothing under BuildKit (no IDs printed)", async () => {
    const before = id("e");
    const blind = fakeDocker({ [id("6")]: { tags: 0 } });
    const unarmed = buildLeftovers(blind.docker);
    unarmed.onOutput(printedAs(id("6")));
    expect(await unarmed.report()).toEqual([]);
    const old = fakeDocker({ [before]: { tags: 0 } });
    const tracked = buildLeftovers(old.docker);
    await tracked.begin();
    tracked.onOutput(printedAs(before));
    expect(await tracked.report()).toEqual([]);
    const buildkit = fakeDocker({});
    const quiet = buildLeftovers(buildkit.docker);
    await quiet.begin();
    buildkit.images[id("7")] = { tags: 0 };
    quiet.onOutput("#5 [2/3] RUN true\n#5 DONE 0.1s\n");
    expect(await quiet.report()).toEqual([]);
  });
});

describe("dockerDiskProblem", () => {
  const info =
    (root: string, name = hostname()): DockerRunner =>
    async () =>
      `${root}\t${name}\n`;
  it("refuses a local daemon's disk with less free space than needed", async () => {
    expect(await dockerDiskProblem(info("/"), Number.MAX_SAFE_INTEGER)).toMatch(/free; a profile build needs at least .* Nothing was built/);
    expect(await dockerDiskProblem(info("/"), 1)).toBeUndefined();
  });
  it("says nothing about a disk it cannot see: another machine's daemon, a missing root, docker failing", async () => {
    expect(await dockerDiskProblem(info("/", "some-other-host"), Number.MAX_SAFE_INTEGER)).toBeUndefined();
    expect(await dockerDiskProblem(info("/nonexistent/docker-root"), Number.MAX_SAFE_INTEGER)).toBeUndefined();
    expect(await dockerDiskProblem(info("relative"), Number.MAX_SAFE_INTEGER)).toBeUndefined();
    expect(
      await dockerDiskProblem(async () => {
        throw new Error("no daemon");
      }, Number.MAX_SAFE_INTEGER),
    ).toBeUndefined();
  });
  it("defaults to a floor that leaves room for the build's own budgets", () => {
    expect(PROFILE_BUILD_MIN_FREE_BYTES).toBeGreaterThanOrEqual(PROFILE_BUILD_LIMITS.expandedBytes);
  });
});

describe("buildProfileImage's deadline", () => {
  it("stops a build that runs past it, saying so", async () => {
    // Hangs on the first docker call until aborted, as a stuck daemon would.
    const docker: DockerRunner = (_args, options) =>
      new Promise((_, reject) => options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    const entry = makeEntry(parseProfileRecipe(JSON.stringify({ schema: 1, name: "slow", description: "slow", setup: "true\n" })), "global", "agent");
    const started = Date.now();
    await expect(buildProfileImage({ entry, docker, dataDir: "/nonexistent", deadlineMs: 200 })).rejects.toThrow(/took longer than 0.2 s and was stopped/);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
  it("stops a build when Docker's (local) disk falls below the floor while it runs, saying so", async () => {
    // docker info answers (this machine's daemon, data root /); every other call hangs until aborted.
    const docker: DockerRunner = (args, options) =>
      args[0] === "info"
        ? Promise.resolve(`/\t${hostname()}\n`)
        : new Promise((_, reject) => options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    const entry = makeEntry(parseProfileRecipe(JSON.stringify({ schema: 1, name: "slow", description: "slow", setup: "true\n" })), "global", "agent");
    await expect(
      buildProfileImage({ entry, docker, dataDir: "/nonexistent", minFreeDuringBuildBytes: Number.MAX_SAFE_INTEGER, diskPollMs: 50, deadlineMs: 60_000 }),
    ).rejects.toThrow(/Docker's disk fell to .* free during the profile build .* it was stopped/);
  });
  it("a caller's own cancel is still a cancel, not a deadline", async () => {
    const docker: DockerRunner = (_args, options) =>
      new Promise((_, reject) => options?.signal?.addEventListener("abort", () => reject(new Error("cancelled by caller")), { once: true }));
    const entry = makeEntry(parseProfileRecipe(JSON.stringify({ schema: 1, name: "slow", description: "slow", setup: "true\n" })), "global", "agent");
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const error = await buildProfileImage({ entry, docker, dataDir: "/nonexistent", signal: controller.signal, deadlineMs: 60_000 }).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toMatch(/took longer|disk fell/);
  });
});

describe("profileBuildResourceArgs", () => {
  it("bounds memory (no extra swap), CPU, processes and file size by default", () => {
    const args = profileBuildResourceArgs();
    expect(args).toEqual([
      "--memory",
      `${PROFILE_BUILD_LIMITS.memoryMb}m`,
      "--memory-swap",
      `${PROFILE_BUILD_LIMITS.memoryMb}m`,
      "--cpu-period",
      "100000",
      "--cpu-quota",
      String(PROFILE_BUILD_LIMITS.cpus * 100_000),
      "--ulimit",
      `nproc=${PROFILE_BUILD_LIMITS.processes}:${PROFILE_BUILD_LIMITS.processes}`,
      "--ulimit",
      `fsize=${PROFILE_BUILD_LIMITS.fileBytes}:${PROFILE_BUILD_LIMITS.fileBytes}`,
    ]);
  });
});
