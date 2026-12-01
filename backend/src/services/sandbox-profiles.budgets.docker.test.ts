/**
 * M-23 against a real Docker daemon: a profile build has a resource envelope.
 *
 *   CALLBOARD_DOCKER_TESTS=1 npx vitest run backend/src/services/sandbox-profiles.budgets.docker.test.ts
 *
 * 1. Positive control: an honest build succeeds, and its RUN steps ran under
 *    the build's memory, CPU, process and file-size bounds.
 * 2. Archives refused before anything is written: one that unpacks past the
 *    expansion ratio, one with too many entries, one with a path too deep.
 *    Nothing is tagged, and the failed build's own layers are named in its
 *    error, not removed.
 * 3. Setup's deadline, disk watch, memory and process limits each stop a
 *    build (the in-build numbers made small, so the test is quick). The disk
 *    watch sees a plain write, a sparse file, a file deleted while open, a
 *    write to /run/lock, sparse files in a directory setup made unreadable,
 *    a fast writer behind a slow walk, and too many files; a write within
 *    budget passes it.
 * 4. The whole build's deadline stops it, and leaves no build container.
 *
 * Cleanup removes only images this test can prove it made (see cleanUp()):
 * its tags, which are per-run (`m23test-<random>`); images descending from
 * its own per-run base or builder, which nothing else builds on; and the
 * base build's own layers below those two, which are new since the test
 * started and were not cache hits. Nothing else is touched, never with
 * pruning or -f, and nothing is deleted recursively.
 */
import { afterAll, beforeAll, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rmdir, statfs, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PROFILE_BUILD_LIMITS,
  compileProfile,
  newProfileBuildMarker,
  parseProfileRecipe,
  profileImageBuildArgs,
  profilePackagesTag,
  type ProfileRecipe,
} from "@wolpertingerlabs/computer-use";
import { buildSandboxImage, execDocker, imageId, runDockerBuild, sandboxBuilderImage, sandboxContentDigest, type DockerRunner } from "./sandbox-image.js";
import { contextEntries, tarStream } from "./sandbox-build-context.js";
import { buildProfileImage, makeEntry } from "./sandbox-profiles.js";

const enabled = process.env.CALLBOARD_DOCKER_TESTS === "1";
const suffix = randomUUID().slice(0, 8);
const baseImage = `callboard/computer-use-desktop:m23test-${suffix}`;
const builderImage = sandboxBuilderImage(baseImage);
const repository = `callboard/computer-use-profile-m23test-${suffix}`;
const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const tags: string[] = [];
/**
 * The test's own bookkeeping, for cleanUp(): every image there when it started, the IDs of the per-run
 * base and builder it built (recorded by their tags), and every ID its builds printed after ` ---> Using
 * cache` (another build's image, possibly: never removed).
 */
const own = { before: new Set<string>(), recorded: new Set<string>(), cacheHits: new Set<string>(), baseSteps: new Set<string>() };
/**
 * The base build's own step results (not a FROM, not a cache hit). Its Dockerfile is Callboard's, with
 * no recipe in it, so its output is the test's own: this is how the layers of its internal `build`
 * stage, which neither tag descends from, are known.
 */
let inBaseBuild = false;
let pending = "";
let skip: "cache" | "from" | undefined;
function onBuildOutput(chunk: string) {
  const lines = (pending + chunk).split("\n");
  pending = lines.pop() ?? "";
  for (const line of lines) {
    if (/^ ---> Using cache\s*$/.test(line)) {
      skip = "cache";
      continue;
    }
    if (/^Step \d+\/\d+ : FROM /i.test(line)) {
      skip = "from";
      continue;
    }
    const match = /^ ---> (?:sha256:)?([0-9a-f]{12,64})\s*$/.exec(line);
    if (!match) continue;
    // Its parent link, read now, while the image certainly exists (see links).
    linking.push(inspectLink(match[1]!));
    if (skip === "cache") own.cacheHits.add(match[1]!);
    else if (!skip && inBaseBuild) own.baseSteps.add(match[1]!);
    skip = undefined;
  }
}
const hex = (id: string) => id.trim().replace(/^sha256:/, "");
const allImages = async () => (await docker(["images", "-aq", "--no-trunc"])).split("\n").map(hex).filter(Boolean);
/** What is known of the images new since the test started: tags, parent. */
/**
 * Parent links seen so far, kept after an image is gone. With the containerd image store, removing a tag
 * deletes that image even when it has children (Callboard untags a profile's package image after its
 * build), and the children's chain then points at nothing; this remembers where it led.
 */
const links = new Map<string, string>();
const linking: Promise<unknown>[] = [];
async function inspectLink(id: string): Promise<{ tags: number; parent: string } | undefined> {
  const out = await docker(["image", "inspect", "--format", '{{.Id}}\t{{len .RepoTags}}\t{{index . "Parent"}}', id]).catch(() => "");
  const [full, tags, parent] = out.trim().split("\t");
  if (!out || !full) return undefined;
  const link = { tags: Number(tags), parent: /^sha256:[0-9a-f]{64}$/.test(parent ?? "") ? hex(parent!) : "" };
  if (link.parent) links.set(hex(full), link.parent);
  return link;
}
async function freshInfo(): Promise<Map<string, { tags: number; parent: string }>> {
  const info = new Map<string, { tags: number; parent: string }>();
  for (const id of (await allImages()).filter((id) => !own.before.has(id))) {
    const link = await inspectLink(`sha256:${id}`);
    if (link) info.set(id, link);
  }
  return info;
}
/** The real docker, but an image about to be removed has its parent link remembered first. */
const watchedDocker: DockerRunner = async (args, options) => {
  if (args[0] === "rmi") for (const ref of args.slice(1).filter((a) => !a.startsWith("-"))) await inspectLink(ref);
  return execDocker()(args, options);
};
const printedIn = (set: Set<string>, id: string) => [...set].some((short) => id.startsWith(short));
/**
 * Taken from the cache, and not made by the base build first. (Its second target takes the first
 * target's layers from the cache: those are still the test's.) Never removed.
 */
const isCacheHit = (id: string) => printedIn(own.cacheHits, id) && !printedIn(own.baseSteps, id);
/** Remove `ids` that are still untagged, children first (by `info`), with --no-prune and never -f. */
async function removeUntagged(ids: Iterable<string>, info: Map<string, { tags: number; parent: string }>): Promise<void> {
  const depth = (id: string) => {
    let n = 0;
    for (let at = info.get(id)?.parent; at && info.has(at) && n < 1000; at = info.get(at)?.parent) n++;
    return n;
  };
  for (const id of [...ids].sort((a, b) => depth(b) - depth(a))) {
    const tags = await docker(["image", "inspect", "--format", "{{len .RepoTags}}", `sha256:${id}`]).catch(() => "");
    if (tags.trim() === "0") await docker(["rmi", "--no-prune", `sha256:${id}`]).catch(() => {});
  }
}
/**
 * Everything this test provably made, decided from one snapshot taken before anything is removed (so no
 * removal can hide the rest), then removed by ID, children first, with --no-prune and never -f:
 * - its profile tags, and its base and builder tags;
 * - images new since it started that descend from its recorded per-run base or builder (nothing else knows
 *   their IDs to build on);
 * - below those two, the new images in their parent chains, and the base build's own step results: never
 *   one a build took from the cache that the base build did not make first (another build may have made it).
 */
async function cleanUp(): Promise<void> {
  await Promise.all(linking);
  const info = await freshInfo();
  const parentOf = (id: string) => info.get(id)?.parent || links.get(id);
  const descends = (id: string) => {
    for (let at = parentOf(id), n = 0; at && n < 1000; at = parentOf(at), n++) if (own.recorded.has(at)) return true;
    return false;
  };
  const mine = new Set<string>([...own.recorded].filter((id) => info.has(id)));
  for (const id of info.keys()) if (descends(id) || printedIn(own.baseSteps, id)) mine.add(id);
  for (const root of own.recorded) for (let at = info.get(root)?.parent; at && info.has(at) && !isCacheHit(at); at = info.get(at)?.parent) mine.add(at);
  for (const tag of [...tags].reverse()) await docker(["rmi", "--no-prune", tag]).catch(() => {});
  // A few passes: one an image's child was still blocking is retried once the child is gone.
  for (let pass = 0; pass < 3; pass++) await removeUntagged(mine, info);
}
function sh(cmd: string, args: string[], cwd: string, timeout = 300_000): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(cmd, args, { cwd, encoding: "utf8", timeout, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) =>
      error ? reject(Object.assign(error, { stderr })) : resolve(stdout),
    ),
  );
}
const docker = (args: string[], timeout = 120_000) => sh("docker", args, tmpdir(), timeout);

let dataDir = "";
let work = "";
const downloads: Record<string, { sha256: string; url: string }> = {};
/** Put `file` (in `work`) in the download cache, as if fetched and verified. */
function seed(name: string, file: string) {
  const data = readFileSync(join(work, file));
  const digest = sha(data);
  writeFileSync(join(dataDir, "sandbox-desktop", "profile-downloads", digest), data);
  downloads[name] = { sha256: digest, url: `https://example.com/${file}` };
}
const recipe = (name: string, extra: Partial<ProfileRecipe> & Record<string, unknown> = {}): ProfileRecipe =>
  parseProfileRecipe(JSON.stringify({ schema: 1, name, description: `M-23 budget test (${name})`, setup: "true\n", ...extra }));

beforeAll(async () => {
  if (!enabled) return;
  dataDir = await mkdtemp(join(tmpdir(), "cb-m23-docker-"));
  work = await mkdtemp(join(tmpdir(), "cb-m23-work-"));
  mkdirSync(join(dataDir, "sandbox-desktop", "profile-downloads"), { recursive: true });
  // An honest archive.
  mkdirSync(join(work, "app", "bin"), { recursive: true });
  writeFileSync(join(work, "app", "bin", "hello"), `hello ${suffix}\n`);
  await sh("tar", ["-czf", "honest.tar.gz", "app"], work);
  // 300 MB of zeros: about 300 KiB compressed, a ratio near 1000.
  writeFileSync(join(work, "zeros"), Buffer.alloc(300_000_000));
  await sh("tar", ["-czf", "ratio.tar.gz", "zeros"], work);
  await unlink(join(work, "zeros"));
  // One small file listed 200,001 times (the rest as hard links): past the entry budget.
  writeFileSync(join(work, "f"), "x");
  writeFileSync(join(work, "list"), "f\n".repeat(PROFILE_BUILD_LIMITS.entries + 1));
  await sh("tar", ["-czf", "many.tar.gz", "-T", "list"], work);
  // One file whose name is deeper than the depth budget.
  const deep = `${"d/".repeat(PROFILE_BUILD_LIMITS.depth + 5)}f`;
  await sh("tar", ["-czf", "deep.tar.gz", "--transform", `s|^f$|${deep}|`, "f"], work);
  for (const name of ["honest", "ratio", "many", "deep"]) seed(name, `${name}.tar.gz`);
  tags.push(builderImage, baseImage);
  own.before = new Set(await allImages());
  inBaseBuild = true;
  await buildSandboxImage({ image: baseImage, builderImage, onOutput: onBuildOutput });
  inBaseBuild = false;
  // Recorded by the tags this test just created.
  for (const tag of [baseImage, builderImage]) {
    const id = await imageId(execDocker(), tag);
    if (id) own.recorded.add(hex(id));
  }
}, 1_800_000);

afterAll(async () => {
  if (!enabled) return;
  const before = (await allImages()).length;
  await cleanUp();
  console.log(`m23 docker test: ${before} images before cleanup, ${(await allImages()).length} after; ${own.before.size} when it started`);
  // What this test made, file by file: never a recursive delete.
  const cache = join(dataDir, "sandbox-desktop", "profile-downloads");
  for (const { sha256 } of Object.values(downloads)) await unlink(join(cache, sha256)).catch(() => {});
  for (const dir of [cache, join(dataDir, "sandbox-desktop"), dataDir]) await rmdir(dir).catch(() => {});
  for (const file of ["app/bin/hello", "honest.tar.gz", "zeros", "ratio.tar.gz", "f", "list", "many.tar.gz", "deep.tar.gz"])
    await unlink(join(work, file)).catch(() => {});
  for (const dir of ["app/bin", "app", "."]) await rmdir(join(work, dir)).catch(() => {});
}, 600_000);

/** IDs a legacy build printed as created (not from the cache, not a FROM's starting image). */
function createdIn(output: string): string[] {
  const ids: string[] = [];
  let cached = false;
  for (const line of output.split("\n")) {
    if (/^ ---> Using cache\s*$/.test(line) || /^Step \d+\/\d+ : FROM /i.test(line)) cached = true;
    else {
      const match = /^ ---> (?:sha256:)?([0-9a-f]{12,64})\s*$/.exec(line);
      if (match) {
        if (!cached) ids.push(match[1]!);
        cached = false;
      }
    }
  }
  return ids;
}
const exists = (id: string) =>
  docker(["image", "inspect", "--format", "{{.Id}}", id]).then(
    () => true,
    () => false,
  );

async function build(name: string, extra: Record<string, unknown>, options: { deadlineMs?: number } = {}) {
  const entry = makeEntry(recipe(name, extra), "global", "agent", repository);
  // A build that fails after its package build keeps that image's tag, for a retry.
  tags.push(entry.image, profilePackagesTag(name, "global", repository));
  let output = "";
  const result = buildProfileImage({
    entry,
    docker: watchedDocker,
    dataDir,
    baseImage,
    onOutput: (chunk) => {
      output += chunk;
      onBuildOutput(chunk);
    },
    ...options,
  }).then(
    () => undefined,
    (error: Error) => error,
  );
  const error = await result;
  return { entry, error, output };
}

it.skipIf(!enabled)(
  "positive control: an honest build succeeds, every RUN step under the build's bounds",
  async () => {
    const { entry, error, output } = await build("m23-honest", {
      downloads: [{ ...downloads.honest, dest: "app", unpack: "tar.gz", stripComponents: 1 }],
      setup:
        'echo "limits: mem=$(cat /sys/fs/cgroup/memory.max) cpu=$(cat /sys/fs/cgroup/cpu.max) nproc=$(ulimit -u) fsize=$(ulimit -f)"\n/opt/app/bin/hello >/dev/null 2>&1 || cat /opt/app/bin/hello\n',
    });
    expect(error, output.slice(-3000)).toBeUndefined();
    expect(output).toMatch(/unpack: \/opt\/app \(tar\.gz\)/);
    const limits = /limits: mem=(\d+) cpu=(\d+) 100000 nproc=(\d+) fsize=(\d+)/.exec(output);
    expect(limits, output.slice(-3000)).toBeTruthy();
    expect(Number(limits![1])).toBe(PROFILE_BUILD_LIMITS.memoryMb * 1024 * 1024);
    expect(Number(limits![2])).toBe(PROFILE_BUILD_LIMITS.cpus * 100_000);
    expect(Number(limits![3])).toBe(PROFILE_BUILD_LIMITS.processes);
    // bash reports the file-size limit in 1024-byte blocks.
    expect(Number(limits![4])).toBe(PROFILE_BUILD_LIMITS.fileBytes / 1024);
    expect(output).toContain(`hello ${suffix}`);
    expect(await imageId(execDocker(), entry.image)).toBeTruthy();
  },
  1_800_000,
);

for (const [name, unpack, refusal] of [
  ["ratio", "tar.gz", /unpacks to more than 100 times its size/],
  ["many", "tar.gz", /hold more than 200000 entries/],
  ["deep", "tar.gz", /has a path \d+ levels deep/],
] as const)
  it.skipIf(!enabled)(
    `an archive past the ${name} budget is refused before extraction; nothing is tagged, and the failed build's layers are named, not removed`,
    async () => {
      const { entry, error, output } = await build(`m23-${name}`, { downloads: [{ ...downloads[name], dest: "x", unpack }] });
      expect(error?.message).toMatch(/docker build exited/);
      expect(output).toMatch(refusal);
      expect(output).not.toMatch(/unpack: \/opt\/x/);
      expect(await imageId(execDocker(), entry.image)).toBeUndefined();
      // Its own layers are named, in the log and the error, with how to remove them; none is removed.
      const created = createdIn(output.slice(output.indexOf("(no network)")));
      expect(created.length).toBeGreaterThan(0);
      for (const id of created) expect(await exists(id), `layer ${id} was removed`).toBe(true);
      expect(output).toMatch(/The failed build left \d+ untagged layers? behind: .*docker rmi <id>/);
      expect(error?.message).toMatch(/The failed build left \d+ untagged layers? behind/);
      for (const id of created) expect(output).toContain(id.slice(0, 12));
      expect(output).not.toMatch(/Removed \d+ layer/);
      expect(await imageId(execDocker(), profilePackagesTag(`m23-${name}`, "global", repository))).toBeTruthy();
    },
    900_000,
  );

/** run-setup.sh as compiled, with its guard's numbers replaced (budget, files, floor, slack, deadline). */
function setupScript(guard: { kib: number; seconds: number; files?: number; floorKib?: number; slackKib?: number }): string {
  const L = PROFILE_BUILD_LIMITS;
  const script = compileProfile(recipe("m23-script")).profileContext["callboard/run-setup.sh"]!;
  const floor = Math.floor(L.floorBytes / 1024);
  const original = `guarded ${Math.floor(L.setupDiskBytes / 1024)} ${L.setupInodes} ${floor} ${Math.floor(Math.max(L.slackBytes, L.setupDiskBytes / 4) / 1024)} ${L.setupSeconds} setup`;
  expect(script).toContain(original);
  const slack = guard.slackKib ?? Math.floor(Math.max(L.slackBytes, (guard.kib * 1024) / 4) / 1024);
  return script.replace(original, `guarded ${guard.kib} ${guard.files ?? L.setupInodes} ${guard.floorKib ?? floor} ${slack} ${guard.seconds} setup`);
}

/**
 * A profile build assembled by hand, with run-setup.sh's numbers made small
 * (the builder stands in for the package image), so setup's own bounds are
 * quick to reach.
 */
async function setupBuild(
  name: string,
  setup: string,
  guard: { kib: number; seconds: number; files?: number; floorKib?: number; slackKib?: number },
  resources?: Parameters<typeof profileImageBuildArgs>[0]["resources"],
) {
  const real = execDocker();
  const [baseId, builderId] = [await imageId(real, baseImage), await imageId(real, builderImage)];
  const compiled = compileProfile(recipe(name, { setup }));
  const marker = newProfileBuildMarker();
  const context: Record<string, string> = { ...compiled.profileContext, "callboard/build-marker": marker };
  context["callboard/run-setup.sh"] = setupScript(guard);
  const tag = `${repository}:${name}`;
  tags.push(tag);
  let output = "";
  const error = await runDockerBuild(
    profileImageBuildArgs({
      context: "-",
      builderImage: builderId!,
      packagesImage: builderId!,
      baseImage: baseId!,
      baseContent: sandboxContentDigest(),
      name: compiled.name,
      digest: compiled.digest,
      gl: compiled.gl,
      tag,
      resources,
      marker,
    }),
    {
      onOutput: (chunk) => {
        output += chunk;
        onBuildOutput(chunk);
      },
      input: tarStream(contextEntries(context)),
    },
  ).then(
    () => undefined,
    (e: Error) => e,
  );
  return { error, output, tag };
}

it.skipIf(!enabled)(
  "setup past its deadline is stopped",
  async () => {
    const started = Date.now();
    const { error, output, tag } = await setupBuild("m23-slow", "sleep 600\n", { kib: 1024 * 1024, seconds: 5 });
    expect(error?.message).toMatch(/docker build exited/);
    expect(output).toMatch(/setup: took longer than 5 seconds; stopped/);
    expect(Date.now() - started).toBeLessThan(300_000);
    expect(await imageId(execDocker(), tag)).toBeUndefined();
  },
  900_000,
);

it.skipIf(!enabled)(
  "setup writing past its disk budget is stopped while it writes",
  async () => {
    const { error, output, tag } = await setupBuild("m23-disk", "head -c 2000000000 /dev/zero > /home/desktop/big\nsleep 600\n", {
      kib: 10 * 1024,
      seconds: 600,
    });
    expect(error?.message).toMatch(/docker build exited/);
    expect(output).toMatch(/setup: wrote more than 10 MiB; stopped/);
    expect(await imageId(execDocker(), tag)).toBeUndefined();
  },
  900_000,
);

it.skipIf(!enabled)(
  "setup past the build's memory limit is killed",
  async () => {
    const { error, output, tag } = await setupBuild(
      "m23-memory",
      "node -e 'const a = []; for (let i = 0; i < 64; i++) a.push(Buffer.alloc(16 * 1024 * 1024, 1)); console.log(\"allocated\", a.length)'\n",
      { kib: 1024 * 1024, seconds: 600 },
      { memoryMb: 256 },
    );
    expect(error?.message).toMatch(/docker build exited/);
    expect(output).toMatch(/setup: killed \(its deadline, or the build's memory limit\)/);
    expect(output).not.toMatch(/allocated 64/);
    expect(await imageId(execDocker(), tag)).toBeUndefined();
  },
  900_000,
);

it.skipIf(!enabled)(
  "setup past the build's process limit cannot fork",
  async () => {
    const { error, output, tag } = await setupBuild(
      "m23-pids",
      'n=0\nwhile [ "$n" -lt 400 ]; do sleep 120 & n=$((n + 1)); done\necho "forked $n"\n',
      { kib: 1024 * 1024, seconds: 120 },
      { processes: 128 },
    );
    expect(error?.message).toMatch(/docker build exited/);
    expect(output).toMatch(/fork|Resource temporarily unavailable/);
    expect(output).not.toMatch(/forked 400/);
    expect(await imageId(execDocker(), tag)).toBeUndefined();
  },
  900_000,
);

it.skipIf(!enabled)(
  "the whole build's deadline stops it, and no build container is left",
  async () => {
    const started = Date.now();
    const { entry, error } = await build("m23-deadline", { setup: "sleep 600\n" }, { deadlineMs: 60_000 });
    expect(error?.message).toMatch(/took longer than 1 min and was stopped/);
    expect(Date.now() - started).toBeLessThan(240_000);
    expect(await imageId(execDocker(), entry.image)).toBeUndefined();
    // Every container of a build of ours descends from our per-run builder; the daemon removes them once it stops the build.
    const deadline = Date.now() + 60_000;
    let left = "";
    do {
      left = (await docker(["ps", "-aq", "--filter", `ancestor=${builderImage}`])).trim();
      if (!left) break;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    } while (Date.now() < deadline);
    expect(left).toBe("");
  },
  900_000,
);

/** Setup that runs `body` under a 20 MiB disk budget, then (if not stopped) says so and waits, so only the guard can end it early. */
const disk = (name: string, body: string, floorKib?: number) =>
  // The marker comes 5 s after the write: a guard polling every second has stopped it by then.
  setupBuild(name, `${body}\nsleep 5\necho "${name}: survived"\nsleep 600\n`, { kib: 20 * 1024, seconds: 120, floorKib });
/** Free KiB on the Docker daemon's data root (this machine's daemon): what the build's own `df` sees. */
async function dockerFreeKib(): Promise<number> {
  const root = (await docker(["info", "--format", "{{.DockerRootDir}}"])).trim();
  const fs = await statfs(root);
  return Math.floor((fs.bavail * fs.bsize) / 1024);
}

it.skipIf(!enabled)(
  "the disk watch: a write within budget passes it",
  async () => {
    // Fails on purpose afterwards (exit 7), so the build stops quickly once the write has passed.
    const { output } = await setupBuild("m23-within", 'head -c 5000000 /dev/zero > /home/desktop/ok\necho "within: passed"\nexit 7\n', {
      kib: 20 * 1024,
      seconds: 120,
    });
    expect(output).toMatch(/within: passed/);
    expect(output).not.toMatch(/setup: (wrote|took|left) more than/);
  },
  900_000,
);

it.skipIf(!enabled)(
  "the disk watch counts a sparse file at its apparent size",
  async () => {
    const { error, output, tag } = await disk("m23-sparse", "truncate -s 4G /home/desktop/sparse");
    expect(error?.message).toMatch(/docker build exited/);
    expect(output).toMatch(/setup: wrote more than 20 MiB; stopped/);
    expect(output).not.toMatch(/m23-sparse: survived/);
    expect(await imageId(execDocker(), tag)).toBeUndefined();
  },
  900_000,
);

it.skipIf(!enabled)(
  "the disk watch sees a file deleted while still open (free space)",
  async () => {
    // No path shows it, so the apparent size cannot: the free-space floor (here 300 MiB below what is free now) does.
    const { error, output } = await disk(
      "m23-ghost",
      "exec 3>/home/desktop/ghost\nrm /home/desktop/ghost\nhead -c 1500000000 /dev/zero >&3",
      (await dockerFreeKib()) - 300 * 1024,
    );
    expect(error?.message).toMatch(/docker build exited/);
    expect(output).toMatch(/setup: took the disk below \d+ MiB free; stopped/);
    expect(output).not.toMatch(/m23-ghost: survived/);
  },
  900_000,
);

it.skipIf(!enabled)(
  "the disk watch covers the whole filesystem: a write to /run/lock counts",
  async () => {
    const { error, output } = await disk(
      "m23-runlock",
      "test -w /run/lock || { echo 'runlock: not writable'; exit 9; }\nhead -c 100000000 /dev/zero > /run/lock/big",
    );
    expect(error?.message).toMatch(/docker build exited/);
    if (/runlock: not writable/.test(output)) return;
    // Either measure may see it first: the apparent size, or the free space it took.
    expect(output).toMatch(/setup: wrote more than 20 MiB; stopped/);
    expect(output).not.toMatch(/m23-runlock: survived/);
  },
  900_000,
);

it.skipIf(!enabled)(
  "what setup leaves is measured once more after it exits",
  async () => {
    const { error, output } = await setupBuild("m23-left", "truncate -s 4G /home/desktop/quick\n", { kib: 20 * 1024, seconds: 120 });
    expect(error?.message).toMatch(/docker build exited/);
    expect(output).toMatch(/setup: (left|wrote) more than 20 MiB; stopped/);
  },
  900_000,
);

it.skipIf(!enabled)(
  "the disk watch measures as root: sparse files in a directory setup made unreadable to itself still count",
  async () => {
    const { error, output, tag } = await disk(
      "m23-hidden",
      "mkdir /home/desktop/hid\ntruncate -s 4G /home/desktop/hid/s1 /home/desktop/hid/s2\nchmod 000 /home/desktop/hid",
    );
    expect(error?.message).toMatch(/docker build exited/);
    expect(output).toMatch(/setup: (wrote|left) more than 20 MiB; stopped/);
    expect(output).not.toMatch(/m23-hidden: survived/);
    expect(await imageId(execDocker(), tag)).toBeUndefined();
  },
  900_000,
);

it.skipIf(!enabled)(
  "the free-space watch keeps up with a fast writer however slow the size walk is (600k files)",
  async () => {
    // 600,000 empty files make each apparent-size walk take seconds; then real data as fast as it goes,
    // saying how much after every 50 MiB. The free-space floor (every 250 ms), set 200 MiB below what is free
    // now, must stop it close to that.
    const floorKib = (await dockerFreeKib()) - 200 * 1024;
    const { error, output } = await setupBuild(
      "m23-slowwalk",
      'mkdir /home/desktop/many\ncd /home/desktop/many\nseq 1 600000 | xargs touch\ncd /home/desktop\nn=0\nwhile :; do head -c 52428800 /dev/zero >> big; n=$((n + 50)); echo "slowwalk: $n MiB"; done\n',
      { kib: 8 * 1024 * 1024, seconds: 600, files: 2_000_000, floorKib },
    );
    expect(error?.message).toMatch(/docker build exited/);
    expect(output).toMatch(/setup: took the disk below \d+ MiB free; stopped/);
    const written = [...output.matchAll(/slowwalk: (\d+) MiB/g)].map((m) => Number(m[1]));
    // Stopped within a few hundred MiB of the budget, not gigabytes past it.
    expect(Math.max(0, ...written)).toBeLessThan(800);
  },
  900_000,
);

it.skipIf(!enabled)(
  "the inode watch stops setup making too many files",
  async () => {
    const { error, output } = await setupBuild(
      "m23-inodes",
      'mkdir /home/desktop/d\ncd /home/desktop/d\nseq 1 100000 | xargs touch\nsleep 5\necho "inodes: survived"\n',
      {
        kib: 1024 * 1024,
        seconds: 600,
        files: 10_000,
      },
    );
    expect(error?.message).toMatch(/docker build exited/);
    expect(output).toMatch(/setup: (made|left) more than 10000 files; stopped/);
    expect(output).not.toMatch(/inodes: survived/);
  },
  900_000,
);

/** The reviewer's late writer: waits for setup's shell to exit, then for the watcher's final walk, then grows files. */
const LATE_SH = `mkdir -p /opt/profile/late && cd /opt/profile/late && : > a && : > b && : > c && : > d
main=$1
while kill -0 "$main" 2>/dev/null; do sleep 0.05; done
du_pids() { for c in /proc/[0-9]*/comm; do read -r n < "$c" 2>/dev/null && [ "$n" = du ] && { p=\${c#/proc/}; echo "\${p%/comm}"; }; done; }
d1=$(du_pids | head -1)
while :; do d2=$(du_pids | grep -vx "\${d1:-x}" | head -1); [ -n "$d2" ] && break; done
while [ -d /proc/$d2 ]; do :; done
truncate -s 4G a b c d
echo "late: grew 4 sparse files after du $d2" >&2
`;
for (const [variant, launch] of [
  ["background", "bash /opt/profile/late.sh $$ &"],
  ["setsid", "setsid bash /opt/profile/late.sh $$ &"],
  ["double fork", "( bash /opt/profile/late.sh $$ & ) &"],
] as const)
  it.skipIf(!enabled)(
    `a process setup leaves running (${variant}) is killed before the last measurement, so it grows nothing`,
    async () => {
      const name = `m23-late-${variant.replace(" ", "")}`;
      const setup = `cat > /opt/profile/late.sh <<'LATE'\n${LATE_SH}LATE\n${launch}\nsleep 1\nexit 0\n`;
      const { error, output, tag } = await setupBuild(name, setup, { kib: 50 * 1024, seconds: 300 });
      expect(output).toMatch(/setup: stopping the processes it left running/);
      expect(output).not.toMatch(/late: grew/);
      if (error) {
        // Refused is also fine; nothing was tagged then.
        expect(await imageId(execDocker(), tag)).toBeUndefined();
        return;
      }
      // Built: every file it made is still empty in the image.
      const sizes = await docker([
        "run",
        "--rm",
        "--network=none",
        "--entrypoint",
        "stat",
        tag,
        "-c",
        "%s",
        ...["a", "b", "c", "d"].map((f) => `/opt/profile/late/${f}`),
      ]);
      expect(sizes.trim().split("\n")).toEqual(["0", "0", "0", "0"]);
    },
    900_000,
  );

it.skipIf(!enabled)(
  "over budget, every process of the desktop user's is killed at once: a SIGTERM-ignoring writer, in a new session too",
  async () => {
    const started = Date.now();
    // Two writers that ignore SIGTERM, one in its own session; each says how much it has written.
    const writer = (file: string) =>
      `trap "" TERM; n=0; while :; do head -c 52428800 /dev/zero >> /home/desktop/${file}; n=$((n + 50)); echo "${file}: $n MiB"; done`;
    const { error, output } = await setupBuild("m23-hardkill", `trap '' TERM\nsetsid sh -c '${writer("s")}' &\nsh -c '${writer("t")}' &\nwait\n`, {
      kib: 200 * 1024,
      seconds: 600,
      floorKib: 0,
    });
    expect(error?.message).toMatch(/docker build exited/);
    // Whichever sees it first: the walk (apparent size), or the free-space drop with slack.
    expect(output).toMatch(/setup: (wrote more than 200 MiB|took more than \d+ MiB of disk); stopped/);
    const total = (file: string) => Math.max(0, ...[...output.matchAll(new RegExp(`${file}: (\\d+) MiB`, "g"))].map((m) => Number(m[1])));
    // Stopped within a walk or two of the budget, not after a grace period, gigabytes later.
    expect(total("s") + total("t")).toBeLessThan(4096);
    expect(Date.now() - started).toBeLessThan(180_000);
  },
  900_000,
);

/**
 * run-setup.sh run as the root of a plain container, under an init (`docker run --init`: docker-init is
 * PID 1, as it is for every build step when the daemon's `init` is on), with `setup` as the recipe's
 * script. Prints what it returned and the sizes of /opt/profile/late/{a,b,c,d}.
 */
async function underInit(setup: string, guard: { kib: number; seconds: number }, marker: "matching" | "missing" | "wrong" = "matching") {
  const value = newProfileBuildMarker();
  const b64 = (text: string) => Buffer.from(text).toString("base64");
  const script = [
    "mkdir -p /callboard-recipe /callboard-build /opt/profile && chown 10001:10001 /opt/profile",
    'echo "$RUN_SETUP" | base64 -d > /callboard-build/run-setup.sh',
    'echo "$SETUP" | base64 -d > /callboard-recipe/setup.sh',
    ": > /callboard-recipe/profile.env",
    marker === "missing" ? ":" : `printf %s ${marker === "wrong" ? newProfileBuildMarker() : value} > /callboard-build/build-marker`,
    'echo "script parent pid: $$"',
    '/bin/sh -eu /callboard-build/run-setup.sh run 2>&1; echo "rc=$?"',
    "test -e /opt/profile/ran && echo 'setup ran'",
    "stat -c 'size %s' /opt/profile/late/a /opt/profile/late/b /opt/profile/late/c /opt/profile/late/d 2>&1",
    // The container's own status is not the point: what it printed is.
    "exit 0",
  ].join("\n");
  return docker(
    [
      "run",
      "--rm",
      "--init",
      "--network=none",
      "--memory=1g",
      "--user=0:0",
      "-e",
      `RUN_SETUP=${b64(setupScript(guard))}`,
      "-e",
      `SETUP=${b64(setup)}`,
      "-e",
      `CALLBOARD_BUILD_MARKER=${value}`,
      "--entrypoint",
      "/bin/sh",
      builderImage,
      "-c",
      script,
    ],
    300_000,
  ).catch((error: { stdout?: string; stderr?: string }) => `${error.stdout ?? ""}${error.stderr ?? ""}`);
}

it.skipIf(!enabled)(
  "under an init (the step is not PID 1), what setup leaves running is still reaped before the last measurement",
  async () => {
    const out = await underInit(`cat > /opt/profile/late.sh <<'LATE'\n${LATE_SH}LATE\nsetsid bash /opt/profile/late.sh $$ &\nsleep 1\nexit 0\n`, {
      kib: 50 * 1024,
      seconds: 120,
    });
    // docker-init is PID 1; the shell that runs run-setup.sh is not.
    expect(out).not.toMatch(/script parent pid: 1\n/);
    expect(out).toMatch(/setup: stopping the processes it left running/);
    expect(out).not.toMatch(/late: grew/);
    expect(out).toMatch(/rc=0/);
    expect([...out.matchAll(/size (\d+)/g)].map((m) => m[1])).toEqual(["0", "0", "0", "0"]);
  },
  600_000,
);

it.skipIf(!enabled)(
  "without this build's marker (missing or different), run-setup.sh refuses to run at all",
  async () => {
    for (const marker of ["missing", "wrong"] as const) {
      const out = await underInit("touch /opt/profile/ran\n", { kib: 50 * 1024, seconds: 60 }, marker);
      expect(out, marker).toMatch(/not inside a Callboard profile build \(no matching build marker\); refusing to run/);
      expect(out, marker).toMatch(/rc=1/);
      expect(out, marker).not.toMatch(/setup ran/);
    }
  },
  600_000,
);

/**
 * The reviewer's four writers, behind a slow walk (600k files), against a 200 MiB budget with the
 * production slack (the larger of 2 GiB and a quarter of the budget) and no floor: each writes 100 MiB
 * at a time, at most 4000 MiB, saying how much after each.
 */
const OVERSHOOT_PRELUDE = "mkdir /home/desktop/many\ncd /home/desktop/many\nseq 1 600000 | xargs touch\ncd /home/desktop\n";
const writeLoop = (target: string) => `n=0; while [ $n -lt 4000 ]; do head -c 104857600 /dev/zero ${target}; n=$((n + 100)); echo "over: $n MiB"; done`;
for (const [writer, body] of [
  ["plain", `${writeLoop(">> /home/desktop/w")}\nsleep 60\n`],
  ["SIGTERM-ignoring", `trap "" TERM\n${writeLoop(">> /home/desktop/w")}\nsleep 60\n`],
  ["setsid", `setsid bash -c '${writeLoop(">> /home/desktop/w")}' &\nwait\nsleep 60\n`],
  ["deleted while open", `exec 3>/home/desktop/g\nrm /home/desktop/g\n${writeLoop(">&3")}\nsleep 60\n`],
] as const)
  it.skipIf(!enabled)(
    `a fast writer (${writer}) is stopped close to budget plus slack, however slow the walk`,
    async () => {
      const { error, output } = await setupBuild(`m23-over-${writer.replace(/[^a-z]/gi, "").toLowerCase()}`, OVERSHOOT_PRELUDE + body, {
        kib: 200 * 1024,
        seconds: 600,
        files: 2_000_000,
        floorKib: 0,
      });
      expect(error?.message).toMatch(/docker build exited/);
      expect(output).toMatch(/setup: (took more than \d+ MiB of disk|wrote more than 200 MiB); stopped/);
      const written = Math.max(0, ...[...output.matchAll(/over: (\d+) MiB/g)].map((m) => Number(m[1])));
      console.log(`m23 overshoot (${writer}): ${written} MiB written against a 200 MiB budget, slack 2048 MiB`);
      expect(written).toBeLessThan(4000);
      expect(written).toBeLessThan(200 + 2048 + 1024);
    },
    900_000,
  );

it.skipIf(!enabled)(
  "in the builder, the desktop user can write no directory it cannot read (which the apparent-size watch could not see into)",
  async () => {
    const hidden = await docker(
      [
        "run",
        "--rm",
        "--network=none",
        "--user",
        "10001:10001",
        "--entrypoint",
        "find",
        builderImage,
        "/",
        "-xdev",
        "-type",
        "d",
        "-writable",
        "!",
        "-readable",
      ],
      120_000,
    ).catch((error: { stdout?: string }) => error.stdout ?? "");
    expect(hidden.trim()).toBe("");
  },
  300_000,
);
