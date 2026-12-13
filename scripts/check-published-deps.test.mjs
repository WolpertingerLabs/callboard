/**
 * The publish gate's import scanner.
 *
 * `deps:check` decides whether the tarball is missing a runtime dependency, and
 * it gets one thing wrong in each direction:
 *
 * - **Over-reporting blocks a publish on prose.** tsc emits JSDoc into its
 *   output, so a doc comment explaining why the code does *not*
 *   `require("<pkg>/package.json")` read to the old raw-text scan as a
 *   dependency on a package named `<pkg>`. That is what it did, on
 *   `backend/dist/utils/package-version.js`, at 1.0.0-alpha.51.
 * - **Under-reporting ships a tarball that dies on import.** That is the
 *   incident the check exists for (@agentclientprotocol/sdk, 1.0.0-alpha.43),
 *   so the "still found" cases below matter more than the "not found" ones. A
 *   scanner that loses its place inside a regex or a quote-bearing string
 *   fails silently and green.
 */
import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  blankComments,
  dockerLockErrors,
  drawlatchRegistryErrors,
  unreachableLockEntries,
  importedPackages,
  lockstepErrors,
  repoDockerLockErrors,
  repoLockstepErrors,
  publishedVersionFromManifest,
  registryCheckSkipped,
  registryFor,
  versionManifestUrl,
} from "./check-published-deps.mjs";

describe("blankComments", () => {
  it("keeps offsets and line breaks so statement anchors still match", () => {
    const source = 'const a = 1; // note\nimport x from "pkg";\n';
    const blanked = blankComments(source);
    expect(blanked).toHaveLength(source.length);
    expect(blanked.split("\n")).toHaveLength(source.split("\n").length);
    expect(blanked).toContain('import x from "pkg";');
  });

  it("leaves a comment marker inside a string alone", () => {
    const source = 'const url = "https://example.com/a"; import x from "pkg";';
    expect(blankComments(source)).toBe(source);
  });

  it("does not lose its place in a regex containing quotes", () => {
    // The scanner's own IMPORT_RE contains `["']`. Treating that quote as the
    // start of a string desyncs everything after it.
    const source = 'const RE = /["\']/g;\nimport x from "pkg";\n';
    expect(blankComments(source)).toContain('import x from "pkg";');
  });

  it("does not treat division as a regex", () => {
    // If `a / b` opened a regex, the scan would run to the next `/` and eat the
    // import — the silent-false-negative direction this must never take.
    const source = 'const half = total / 2;\nconst other = x / y;\nimport x from "pkg";\n';
    expect(blankComments(source)).toContain('import x from "pkg";');
  });

  it("blanks an unterminated block comment to the end of the file", () => {
    expect(blankComments('/* import x from "pkg";').trim()).toBe("");
  });
});

describe("importedPackages", () => {
  it("finds static, dynamic and require imports", () => {
    const source = [
      'import { a } from "alpha";',
      'export { b } from "@scope/beta";',
      'const c = await import("gamma/sub");',
      'const d = require("delta");',
    ].join("\n");
    expect([...importedPackages(source)].sort()).toEqual(["@scope/beta", "alpha", "delta", "gamma"]);
  });

  it("ignores relative, absolute and node: specifiers", () => {
    const source = 'import a from "./a.js";\nimport b from "/tmp/b.js";\nimport c from "node:fs";\n';
    expect([...importedPackages(source)]).toEqual([]);
  });

  it("ignores a require written inside a doc comment", () => {
    // The exact shape that blocked the publish.
    const source = ["/**", ' * ## Why this is not `require("<pkg>/package.json").version`', " */", "export const version = readVersion();"].join("\n");
    expect([...importedPackages(source)]).toEqual([]);
  });

  it("ignores a real package name mentioned in a comment", () => {
    // PACKAGE_NAME_RE cannot catch this one; only blanking the comment does.
    const source = '// we used to require("lodash") here\nimport a from "alpha";';
    expect([...importedPackages(source)]).toEqual(["alpha"]);
  });

  it("ignores a specifier that cannot name a package", () => {
    expect([...importedPackages('const x = require("<pkg>");')]).toEqual([]);
  });

  it("still finds an import on the line after a comment", () => {
    const source = '// see below\nimport { sdk } from "@agentclientprotocol/sdk";';
    expect([...importedPackages(source)]).toEqual(["@agentclientprotocol/sdk"]);
  });

  it("still finds an import after a comment that mentions a quote", () => {
    const source = '// don\'t do this\nimport { sdk } from "@agentclientprotocol/sdk";';
    expect([...importedPackages(source)]).toEqual(["@agentclientprotocol/sdk"]);
  });
});

it("does not exempt an unrewritten computer-use workspace import from publication checks", () => {
  expect([...importedPackages('const service = await import("@wolpertingerlabs/computer-use");')]).toEqual(["@wolpertingerlabs/computer-use"]);
});

// The rules themselves are tested in versions.test.mjs; this checks that check 3 runs them.
describe("lockstepErrors", () => {
  const DL = "@wolpertingerlabs/drawlatch";
  const V = "1.0.0-alpha.69";
  const state = (drawlatchVersion = V) => ({
    version: V,
    workspaces: [{ dir: "packages/drawlatch", name: DL, private: false, version: drawlatchVersion }],
    manifests: { "package.json": { version: V, dependencies: { [DL]: V } }, "backend/package.json": { dependencies: { [DL]: V } } },
    lock: {
      version: V,
      packages: { "": { version: V, dependencies: { [DL]: V } }, backend: { dependencies: { [DL]: V } }, "packages/drawlatch": { version: V } },
    },
    dockerLock: { version: V, packages: { "": { version: V } } },
  });

  it("passes a consistent repo", () => {
    expect(lockstepErrors(state())).toEqual([]);
  });

  it("reports a manifest it can't read as a lockstep error, not a crash", () => {
    const root = mkdtempSync(join(tmpdir(), "cb-deps-lockstep-"));
    try {
      writeFileSync(join(root, "package.json"), JSON.stringify({ version: V, workspaces: ["packages/gone"] }));
      expect(repoLockstepErrors(root)).toEqual(["version lockstep: packages/gone/package.json is missing"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports versionDriftErrors, labelled", () => {
    expect(lockstepErrors(state("1.0.0-alpha.70"))).toEqual([
      expect.stringMatching(/^version lockstep: packages\/drawlatch\/package.json "version" is "1.0.0-alpha.70".*npm run version:sync/),
    ]);
  });
});

describe("dockerLockErrors", () => {
  const CU = "packages/computer-use";
  const deps = { "@modelcontextprotocol/sdk": "^1.32.2", zod: "^3.25.76 || ^4.4.3" };
  const state = ({ manifestDeps = deps, lockDeps = deps, sdk = "1.32.2", rootSdk = "1.32.2", nestedZod } = {}) => ({
    workspaces: [{ dir: CU, name: "@wolpertingerlabs/computer-use", private: false, version: "1.0.0" }],
    manifests: { [`${CU}/package.json`]: { dependencies: manifestDeps, optionalDependencies: { playwright: "^1.55.0" } } },
    lock: {
      packages: {
        "node_modules/@modelcontextprotocol/sdk": { version: rootSdk },
        "node_modules/zod": { version: "4.6.7" },
        ...(nestedZod ? { [`${CU}/node_modules/zod`]: { version: nestedZod } } : {}),
      },
    },
    dockerLock: {
      packages: {
        "": { dependencies: lockDeps, optionalDependencies: { playwright: "^1.55.0" } },
        "node_modules/@modelcontextprotocol/sdk": { version: sdk },
        "node_modules/zod": { version: "4.6.7" },
      },
    },
  });

  it("passes a lockfile in step with the manifest and the root lockfile", () => {
    expect(dockerLockErrors(state())).toEqual([]);
  });

  it("the committed docker lockfile is in step", () => {
    expect(repoDockerLockErrors(join(import.meta.dirname, ".."))).toEqual([]);
  });

  it("fails when the lockfile records other ranges than package.json (the image's npm ci would fail)", () => {
    const errors = dockerLockErrors(state({ lockDeps: { ...deps, "@modelcontextprotocol/sdk": "^1.25.2" }, sdk: "1.29.0" }));
    expect(errors).toEqual([
      expect.stringMatching(/^docker lockfile: .*packages\[""\]\.dependencies .*\^1\.25\.2.*npm ci.*deps:docker-lock/),
      expect.stringMatching(/resolves @modelcontextprotocol\/sdk at 1\.29\.0, but callboard runs computer-use with 1\.32\.2/),
    ]);
  });

  it("fails on a dependency missing from either side", () => {
    // The lockfile's root block lacks the sdk, so its entry is also stray.
    expect(dockerLockErrors(state({ lockDeps: { zod: deps.zod } }))).toEqual([
      expect.stringMatching(/packages\[""\]\.dependencies/),
      expect.stringMatching(/stray entry "node_modules\/@modelcontextprotocol\/sdk"/),
    ]);
    const extra = { ...deps, ws: "^8.0.0" };
    expect(dockerLockErrors(state({ manifestDeps: extra, lockDeps: extra }))).toEqual([expect.stringMatching(/doesn't resolve ws/)]);
  });

  it("compares against computer-use's own nested copy when the root lockfile has one", () => {
    expect(dockerLockErrors(state({ nestedZod: "3.25.76" }))).toEqual([
      expect.stringMatching(/resolves zod at 4\.6\.7, but callboard runs computer-use with 3\.25\.76/),
    ]);
  });

  it("fails when only the resolved version drifts from the root lockfile", () => {
    expect(dockerLockErrors(state({ rootSdk: "1.33.0" }))).toHaveLength(1);
  });

  it("fails on a stray entry nothing depends on", () => {
    const s = state();
    s.dockerLock.packages["node_modules/left-pad"] = { version: "1.3.0" };
    expect(dockerLockErrors(s)).toEqual([expect.stringMatching(/stray entry "node_modules\/left-pad" that nothing depends on/)]);
  });
});

describe("unreachableLockEntries", () => {
  it("follows every dependency block, resolving nested copies before hoisted ones", () => {
    const lock = {
      packages: {
        "": { dependencies: { a: "^1" }, optionalDependencies: { opt: "^1" } },
        "node_modules/a": { dependencies: { b: "^2" }, peerDependencies: { p: "^1" } },
        "node_modules/a/node_modules/b": { dependencies: { c: "^1" } },
        "node_modules/b": {},
        "node_modules/c": {},
        "node_modules/p": {},
        "node_modules/opt": {},
        "node_modules/a/node_modules/stray": {},
      },
    };
    // a's b is its nested copy, so the hoisted b is reached by nothing; c resolves upward from the nested b.
    expect(unreachableLockEntries(lock).sort()).toEqual(["node_modules/a/node_modules/stray", "node_modules/b"]);
  });

  it("finds nothing stray in the committed docker lockfile", async () => {
    const { readFileSync } = await import("node:fs");
    const lock = JSON.parse(readFileSync(join(import.meta.dirname, "../packages/computer-use/docker/package-lock.json"), "utf8"));
    expect(unreachableLockEntries(lock)).toEqual([]);
  });
});

describe("drawlatchRegistryErrors", () => {
  it("passes when npm view prints the pin", () => {
    expect(drawlatchRegistryErrors("1.0.0-alpha.69", "1.0.0-alpha.69\n")).toEqual([]);
  });

  it("fails when the pin is not published", () => {
    expect(drawlatchRegistryErrors("1.0.0-alpha.69", "")).toEqual(["drawlatch 1.0.0-alpha.69 is not on npm — publish it first via the publish workflow"]);
  });

  it("fails when npm view prints some other version", () => {
    expect(drawlatchRegistryErrors("1.0.0-alpha.69", "1.0.0-alpha.68")).toHaveLength(1);
  });

  it("fails when there is no pin", () => {
    expect(drawlatchRegistryErrors(undefined, "")).toEqual([expect.stringMatching(/does not depend on/)]);
  });
});

describe("versionManifestUrl", () => {
  it("builds the per-version endpoint with the scope separator escaped", () => {
    expect(versionManifestUrl("https://registry.npmjs.org/", "@wolpertingerlabs/drawlatch", "1.0.0-alpha.69")).toBe(
      "https://registry.npmjs.org/@wolpertingerlabs%2fdrawlatch/1.0.0-alpha.69",
    );
  });

  it("tolerates a registry without a trailing slash", () => {
    expect(versionManifestUrl("https://r.example/npm", "@a/b", "1.0.0")).toBe("https://r.example/npm/@a%2fb/1.0.0");
  });
});

describe("registryFor", () => {
  it("prefers the scope's registry", () => {
    expect(registryFor("https://scoped.example/\n", "https://registry.npmjs.org/\n")).toBe("https://scoped.example/");
  });

  it("falls back to the default registry when the scope has none", () => {
    expect(registryFor("undefined\n", "https://registry.npmjs.org/\n")).toBe("https://registry.npmjs.org/");
    expect(registryFor("", "https://registry.npmjs.org/")).toBe("https://registry.npmjs.org/");
  });
});

describe("publishedVersionFromManifest", () => {
  it("reads the version from a 200 manifest", () => {
    expect(publishedVersionFromManifest(200, JSON.stringify({ name: "@a/b", version: "1.0.0-alpha.69" }))).toBe("1.0.0-alpha.69");
  });

  it("treats 404 as not published", () => {
    expect(publishedVersionFromManifest(404, '{"error":"Not found"}')).toBe("");
  });

  it("throws on any other answer rather than publishing blind", () => {
    expect(() => publishedVersionFromManifest(503, "")).toThrow(/HTTP 503/);
    expect(() => publishedVersionFromManifest(200, "<html>")).toThrow(/unexpected registry response/);
    expect(() => publishedVersionFromManifest(200, "{}")).toThrow(/no version/);
  });
});

describe("registryCheckSkipped", () => {
  const SKIP = { CALLBOARD_SKIP_REGISTRY_CHECK: "1" };

  it("skips only in --prepublish mode with the variable set to 1", () => {
    expect(registryCheckSkipped(["--registry", "--prepublish"], SKIP)).toBe(true);
  });

  it("never skips plain deps:check:registry, even with the variable set", () => {
    expect(registryCheckSkipped(["--registry"], SKIP)).toBe(false);
  });

  it("checks by default in --prepublish mode", () => {
    expect(registryCheckSkipped(["--registry", "--prepublish"], {})).toBe(false);
    expect(registryCheckSkipped(["--registry", "--prepublish"], { CALLBOARD_SKIP_REGISTRY_CHECK: "0" })).toBe(false);
    expect(registryCheckSkipped(["--registry", "--prepublish"], { CALLBOARD_SKIP_REGISTRY_CHECK: "true" })).toBe(false);
  });
});
