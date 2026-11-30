/**
 * M-23 against a real Docker daemon: a profile build has a resource envelope.
 *
 *   CALLBOARD_DOCKER_TESTS=1 npx vitest run backend/src/services/sandbox-profiles.budgets.docker.test.ts
 *
 * 1. Positive control: an honest build succeeds, and its RUN steps ran under
 *    the build's memory, CPU, process and file-size bounds.
 * 2. Archives refused before anything is written: one that unpacks past the
 *    expansion ratio, one with too many entries, one with a path too deep.
 *    Nothing is tagged, and the layers the failed build created are removed.
 * 3. Setup's deadline, disk watch, memory and process limits each stop a
 *    build (the in-build numbers made small, so the test is quick). The disk
 *    watch sees a plain write, a sparse file, a file deleted while open, and a
 *    write to /run/lock; a write within budget passes it.
 * 4. The whole build's deadline stops it, and leaves no build container.
 *
 * Every image it tags is per-run (`m23test-<random>`) and removed afterwards,
 * by tag, newest first (each removal pruning its untagged parents), after
 * every untagged image that is new since it started, that its own builds
 * printed, and that descends from its base or builder is removed by ID
 * (buildLeftovers), if nothing else uses it. Nothing else is touched, and
 * nothing is deleted recursively.
 */
import { afterAll, beforeAll, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PROFILE_BUILD_LIMITS,
  compileProfile,
  parseProfileRecipe,
  profileImageBuildArgs,
  profilePackagesTag,
  type ProfileRecipe,
} from "@wolpertingerlabs/computer-use";
import { buildSandboxImage, execDocker, imageId, runDockerBuild, sandboxBuildContext, sandboxBuilderImage, sandboxContentDigest } from "./sandbox-image.js";
import { contextEntries, tarStream } from "./sandbox-build-context.js";
import { buildLeftovers, buildProfileImage, makeEntry } from "./sandbox-profiles.js";

const enabled = process.env.CALLBOARD_DOCKER_TESTS === "1";
const suffix = randomUUID().slice(0, 8);
const baseImage = `callboard/computer-use-desktop:m23test-${suffix}`;
const builderImage = sandboxBuilderImage(baseImage);
const repository = `callboard/computer-use-profile-m23test-${suffix}`;
const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const tags: string[] = [];
/** What this test's builds left untagged, removed by ID at the end, after the tags (see the header). */
const layers = buildLeftovers(execDocker());
/**
 * The test's own sweep, after that: every image new since it started, untagged, whose ID its own builds
 * printed (the test writes every recipe, so their output is its own). Needed for the base build's
 * intermediate layers: with the containerd image store, removing a tag prunes no parents, and those
 * chains end at the Node image's per-platform parent rather than an image the test can name.
 */
const own = { before: new Set<string>(), printed: new Set<string>() };
let pending = "";
function onBuildOutput(chunk: string) {
  layers.onOutput(chunk);
  const lines = (pending + chunk).split("\n");
  pending = lines.pop() ?? "";
  for (const line of lines) {
    const match = /^ ---> (?:sha256:)?([0-9a-f]{12,64})\s*$/.exec(line);
    if (match) own.printed.add(match[1]!);
  }
}
const allImages = async () =>
  (await docker(["images", "-aq", "--no-trunc"]))
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
async function sweep(): Promise<void> {
  const mine = (await allImages()).filter((id) => !own.before.has(id) && [...own.printed].some((short) => id.slice(7).startsWith(short)));
  const info = new Map<string, { tags: number; parent: string }>();
  for (const id of mine) {
    const [tags, parent] = (await docker(["image", "inspect", "--format", '{{len .RepoTags}}\t{{index . "Parent"}}', id]).catch(() => "")).trim().split("\t");
    if (tags !== undefined) info.set(id, { tags: Number(tags), parent: parent ?? "" });
  }
  const depth = (id: string) => {
    let n = 0;
    for (let at = info.get(id)?.parent; at && info.has(at); at = info.get(at)?.parent) n++;
    return n;
  };
  // Children first; --no-prune, never -f: anything in use stays.
  for (const id of [...info.keys()].filter((id) => info.get(id)!.tags === 0).sort((a, b) => depth(b) - depth(a)))
    await docker(["rmi", "--no-prune", id]).catch(() => {});
}
/** The base's FROM image, which every image this test builds descends from. */
let nodeImageId = "";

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
  // Everything this test's builds create is tracked from here, the base included, and removed at the end.
  const node = /^ARG NODE_IMAGE=(\S+)$/m.exec(readFileSync(join(sandboxBuildContext(), "docker", "Dockerfile"), "utf8"))?.[1];
  await layers.begin();
  own.before = new Set(await allImages());
  await buildSandboxImage({ image: baseImage, builderImage, onOutput: onBuildOutput });
  nodeImageId = node ? ((await imageId(execDocker(), node)) ?? "") : "";
}, 1_800_000);

afterAll(async () => {
  if (!enabled) return;
  // Leftovers first, while the base and builder they descend from are still tagged (with the containerd
  // image store, removing a parent first leaves its children's chains pointing at nothing).
  const roots = [await imageId(execDocker(), builderImage), await imageId(execDocker(), baseImage), nodeImageId].filter((id): id is string => !!id);
  await layers.removeCreated(roots);
  // Then the tags, newest first (profiles before the base and builder), and what they leave.
  for (const tag of [...tags].reverse()) await docker(["rmi", tag]).catch(() => {});
  await sweep();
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
    docker: execDocker(),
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
    `an archive past the ${name} budget is refused before extraction; nothing is tagged and the failed build's layers are removed`,
    async () => {
      const { entry, error, output } = await build(`m23-${name}`, { downloads: [{ ...downloads[name], dest: "x", unpack }] });
      expect(error?.message).toMatch(/docker build exited/);
      expect(output).toMatch(refusal);
      expect(output).not.toMatch(/unpack: \/opt\/x/);
      expect(await imageId(execDocker(), entry.image)).toBeUndefined();
      // The profile build's own layers are gone; the package build's (kept, tagged, for a retry) are not its to remove.
      const created = createdIn(output.slice(output.indexOf("(no network)")));
      expect(created.length).toBeGreaterThan(0);
      for (const id of created) expect(await exists(id), `layer ${id} left behind`).toBe(false);
      expect(output).toMatch(/Removed \d+ layers? the failed build left behind/);
      expect(await imageId(execDocker(), profilePackagesTag(`m23-${name}`, "global", repository))).toBeTruthy();
    },
    900_000,
  );

/**
 * A profile build assembled by hand, with run-setup.sh's numbers made small
 * (the builder stands in for the package image), so setup's own bounds are
 * quick to reach.
 */
async function setupBuild(
  name: string,
  setup: string,
  guard: { kib: number; seconds: number },
  resources?: Parameters<typeof profileImageBuildArgs>[0]["resources"],
) {
  const real = execDocker();
  const [baseId, builderId] = [await imageId(real, baseImage), await imageId(real, builderImage)];
  const compiled = compileProfile(recipe(name, { setup }));
  const context = { ...compiled.profileContext };
  const original = `guarded ${Math.floor(PROFILE_BUILD_LIMITS.setupDiskBytes / 1024)} ${PROFILE_BUILD_LIMITS.setupSeconds} setup`;
  expect(context["callboard/run-setup.sh"]).toContain(original);
  context["callboard/run-setup.sh"] = context["callboard/run-setup.sh"]!.replace(original, `guarded ${guard.kib} ${guard.seconds} setup`);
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
    expect(output).toMatch(/setup: (wrote|took) more than 10 MiB( of disk)?; stopped/);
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
const disk = (name: string, body: string) =>
  // The marker comes 5 s after the write: a guard polling every second has stopped it by then.
  setupBuild(name, `${body}\nsleep 5\necho "${name}: survived"\nsleep 600\n`, { kib: 20 * 1024, seconds: 120 });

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
    const { error, output } = await disk("m23-ghost", "exec 3>/home/desktop/ghost\nrm /home/desktop/ghost\nhead -c 500000000 /dev/zero >&3");
    expect(error?.message).toMatch(/docker build exited/);
    expect(output).toMatch(/setup: took more than 20 MiB of disk; stopped/);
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
    expect(output).toMatch(/setup: (wrote|took) more than 20 MiB( of disk)?; stopped/);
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
