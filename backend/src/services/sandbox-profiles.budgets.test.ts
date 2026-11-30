/**
 * M-23 without Docker: the pieces of a profile build's resource envelope that
 * run on this side. The build's own bounds, against a real daemon, are in
 * sandbox-profiles.budgets.docker.test.ts.
 */
import { describe, expect, it } from "vitest";
import { hostname } from "node:os";
import { PROFILE_BUILD_LIMITS, profileBuildResourceArgs } from "@wolpertingerlabs/computer-use";
import { builtImageTracker, buildProfileImage, dockerDiskProblem, makeEntry, PROFILE_BUILD_MIN_FREE_BYTES } from "./sandbox-profiles.js";
import type { DockerRunner } from "./sandbox-image.js";
import { parseProfileRecipe } from "@wolpertingerlabs/computer-use";

const hex = (c: string) => c.repeat(64);

/** A docker that knows a few images, records what it was asked, and fails `rmi` of anything listed in `inUse`. */
function fakeDocker(images: Record<string, { tags: number }>, inUse: string[] = []) {
  const calls: string[][] = [];
  const docker: DockerRunner = async (args) => {
    calls.push([...args]);
    if (args[0] === "images")
      return Object.keys(images)
        .map((id) => `sha256:${id}\n`)
        .join("");
    if (args[0] === "image" && args[1] === "inspect") {
      const id = Object.keys(images).find((full) => full.startsWith(args[4]!));
      if (!id) throw new Error("No such image");
      return `sha256:${id}\t${images[id]!.tags}\n`;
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

describe("builtImageTracker", () => {
  it("removes only what the build printed as created, newest first, untagged, without pruning parents", async () => {
    const before = hex("b"); // the FROM image, there before
    const cached = hex("c"); // a cache hit, there before
    const fresh1 = `1${hex("1").slice(1)}`;
    const fresh2 = `2${hex("2").slice(1)}`;
    const tagged = `3${hex("3").slice(1)}`;
    const { docker, calls, images } = fakeDocker({ [before]: { tags: 1 }, [cached]: { tags: 0 } });
    const tracker = builtImageTracker(docker);
    await tracker.begin();
    // Made by the build, after begin().
    Object.assign(images, { [fresh1]: { tags: 0 }, [fresh2]: { tags: 0 }, [tagged]: { tags: 1 } });
    const output = [
      "Sending build context to Docker daemon  2.048kB",
      "Step 1/5 : FROM sha256:" + before,
      ` ---> ${before.slice(0, 12)}`,
      "Step 2/5 : COPY a /a",
      " ---> Using cache",
      ` ---> ${cached.slice(0, 12)}`,
      "Step 3/5 : RUN true",
      " ---> Running in 8001eb3a2ec2",
      " ---> Removed intermediate container 8001eb3a2ec2",
      ` ---> ${fresh1.slice(0, 12)}`,
      "Step 4/5 : RUN true",
      ` ---> ${fresh2.slice(0, 12)}`,
      "Step 5/5 : LABEL x=y",
      ` ---> ${tagged.slice(0, 12)}`,
      "",
    ].join("\n");
    // Split mid-line: lines are reassembled across chunks.
    for (let i = 0; i < output.length; i += 7) tracker.onOutput(output.slice(i, i + 7));
    expect(tracker.created).toEqual([fresh1, fresh2, tagged].map((id) => id.slice(0, 12)));
    expect(await tracker.removeCreated()).toBe(2);
    const rmis = calls.filter((c) => c[0] === "rmi");
    expect(rmis).toEqual([
      ["rmi", "--no-prune", `sha256:${fresh2}`],
      ["rmi", "--no-prune", `sha256:${fresh1}`],
    ]);
    expect(Object.keys(images).sort()).toEqual([before, cached, tagged].sort());
  });

  it("removes nothing without a snapshot of what was there, and leaves an image in use", async () => {
    const fresh = hex("d");
    const { docker, calls } = fakeDocker({ [fresh]: { tags: 0 } }, [fresh]);
    const blind = builtImageTracker(docker);
    blind.onOutput(`Step 1/1 : RUN true\n ---> ${fresh.slice(0, 12)}\n`);
    expect(await blind.removeCreated()).toBe(0);
    expect(calls).toEqual([]);
    const { docker: docker2, images } = fakeDocker({}, [fresh]);
    const tracker = builtImageTracker(docker2);
    await tracker.begin();
    images[fresh] = { tags: 0 };
    tracker.onOutput(`Step 1/1 : RUN true\n ---> ${fresh.slice(0, 12)}\n`);
    expect(await tracker.removeCreated()).toBe(0);
    expect(images[fresh]).toBeDefined();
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
  it("a caller's own cancel is still a cancel, not a deadline", async () => {
    const docker: DockerRunner = (_args, options) =>
      new Promise((_, reject) => options?.signal?.addEventListener("abort", () => reject(new Error("cancelled by caller")), { once: true }));
    const entry = makeEntry(parseProfileRecipe(JSON.stringify({ schema: 1, name: "slow", description: "slow", setup: "true\n" })), "global", "agent");
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await expect(buildProfileImage({ entry, docker, dataDir: "/nonexistent", signal: controller.signal, deadlineMs: 60_000 })).rejects.toThrow(
      /cancelled by caller/,
    );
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
