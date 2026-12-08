/**
 * Keeps the API, credential and model settings behind one door
 * (`effective-settings.ts`).
 *
 * The helpers that read those fields take an `EffectiveSettings`, which only
 * `resolveEffectiveSettings` can produce, so the compiler catches a call site
 * that forgets to say whose work it is doing. What the compiler cannot catch is
 * code that skips the helpers and reads a field straight off
 * `getAgentSettings()` (or `readAgentSettings()`, or `updateAgentSettings()`'s
 * return value), under any name it was imported as; or that casts its way past
 * the brand. That is what this test is for: reaching the store is allowed only
 * in the files listed below, each of which reads settings that are
 * not per-chat (proxy, auth, binaries, favourites, aliases, …). A new file
 * that needs the global settings for one of those belongs on the list, with
 * its reason. A new file that needs an endpoint, key, model or prompt-cache
 * setting calls `resolveEffectiveSettings` with its scope instead.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("..", import.meta.url));

/** Files that may read the stored settings directly, and why. Paths relative to backend/src. */
const GLOBAL_SETTINGS_READERS: Record<string, string> = {
  "services/agent-settings.ts": "the settings store itself",
  "services/effective-settings.ts": "the door: resolves every scope from the stored settings",
  "routes/agent-settings.ts": "the Settings → API read/write routes, on the stored values",
  "routes/api-profiles.ts": "the API profile routes, on the stored profiles",
  "services/api-profiles.ts": "profile lookups and writes (names, ids, the active profile — never resolved fields)",
  "auth.ts": "remote-access IP allowlist",
  "index.ts": "startup: proxy mode and migrations",
  "services/local-daemon.ts": "drawlatch daemon: tunnel flag",
  "services/proxy-singleton.ts": "drawlatch proxy mode and endpoint",
  "services/mcp-tool-registry.ts": "proxy mode, for the tool listing",
  "services/protected-paths.ts": "protected control paths",
  "services/card-archive-unpin.ts": "unpinChatsOnArchive",
  "services/engine-install.ts": "allowEngineInstalls",
  "services/claude-binary.ts": "pathToClaudeCodeExecutable (a machine setting, not per chat)",
  "services/model-alias-tools.ts": "the cross-harness model alias registry",
  "services/session-callbacks.ts": "callback loop-safety caps",
  "services/interrupted-runs.ts": "auto-continue settings (the continued run resolves its own settings)",
  "agents/adapters/codex/sessionParser.ts": "codexHome: one CODEX_HOME per install, for session discovery",
  "services/claude.ts": "claudeProjectHooks, a security policy read live on each spawn",
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
  });
}

/** Source text with comments removed, so a doc-comment naming the function is not a read. */
function code_(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const files = sourceFiles(SRC).map((path) => ({ rel: relative(SRC, path).split("\\").join("/"), text: code_(readFileSync(path, "utf-8")) }));

/** The store's functions that hand back the stored settings, under any name. */
const STORE_READERS = ["getAgentSettings", "readAgentSettings", "updateAgentSettings"] as const;
const STORE_MODULE = "services/agent-settings.ts";

/** Every module specifier in `text`: static import/export-from and dynamic `import()`. */
function specifiers(text: string): { spec: string; kind: "named" | "namespace" | "star-export" | "dynamic" }[] {
  const out: ReturnType<typeof specifiers> = [];
  for (const m of text.matchAll(/\bimport\s+(?:type\s+)?\*\s*as\s+\w+\s+from\s*["']([^"']+)["']/g)) out.push({ spec: m[1], kind: "namespace" });
  for (const m of text.matchAll(/\bexport\s+(?:type\s+)?\*(?:\s+as\s+\w+)?\s+from\s*["']([^"']+)["']/g)) out.push({ spec: m[1], kind: "star-export" });
  for (const m of text.matchAll(/\bimport\s*\(\s*([^)]*?)\s*\)/g)) out.push({ spec: m[1].replace(/^["'`]|["'`]$/g, ""), kind: "dynamic" });
  for (const m of text.matchAll(/\b(?:import|export)\s+(?:type\s+)?[\w\s,{}]*?\bfrom\s*["']([^"']+)["']/g)) out.push({ spec: m[1], kind: "named" });
  return out;
}

/** Whether a relative specifier from `rel` names the settings store (`.js` and extensionless alike). */
function isStoreModule(rel: string, spec: string): boolean {
  if (!spec.startsWith(".")) return false;
  const target = join(dirname(rel), spec)
    .split("\\")
    .join("/")
    .replace(/\.(js|ts)$/, "");
  return target === STORE_MODULE.replace(/\.ts$/, "");
}

/**
 * Why `text` (the code of `rel`, comments stripped) can reach the stored
 * settings, or `undefined` if it cannot. Not just call sites: any mention of a
 * store reader catches named imports, `as` renames, re-exports and members
 * read off a namespace or a dynamic import; a namespace import, `export *` or
 * `import()` of the store module is flagged whatever it then does with it, and
 * so is a dynamic `import()` whose specifier is not a plain literal.
 */
function storeAccess(rel: string, text: string): string | undefined {
  const named = STORE_READERS.find((name) => new RegExp(`\\b${name}\\b`).test(text));
  if (named) return `names ${named}`;
  for (const { spec, kind } of specifiers(text)) {
    if (kind === "dynamic" && !/^[\w./@:-]+$/.test(spec)) return `dynamic import of a computed specifier (${spec})`;
    if (isStoreModule(rel, spec) && kind !== "named") return `${kind} import of the settings store`;
  }
  return undefined;
}

/**
 * Types that carry the brand (a field or member typed `EffectiveSettings`) and
 * functions that take it. A type assertion to one of them (`as ReasoningRequest`,
 * `as Parameters<typeof assertStoredReasoningEffort>[0]`) compiles even when
 * the settings field is missing, so it would hide exactly what the brand exists
 * to catch. Regex-level, so approximate — but it errs towards flagging.
 */
function brandCarriers(sources: { text: string }[]): { types: Set<string>; functions: Set<string> } {
  const typeDecls: [string, string][] = [];
  const fnDecls: [string, string][] = [];
  for (const { text } of sources) {
    for (const m of text.matchAll(/^\s*(?:export\s+)?(?:interface\s+(\w+)[^{]*\{([\s\S]*?)^\}|type\s+(\w+)\s*(?:<[^=]*>)?\s*=([\s\S]*?);\s*$)/gm)) {
      typeDecls.push([m[1] ?? m[3], m[2] ?? m[4] ?? ""]);
    }
    for (const m of text.matchAll(/\bfunction\s+(\w+)\s*(?:<[^(]*>)?\s*\(([\s\S]*?)\)\s*(?::[^{]*)?\{/g)) fnDecls.push([m[1], m[2]]);
  }
  // Transitively: a type holding a carrier carries the brand too, and a
  // function taking any carrier is one whose `Parameters<>` must not be cast to.
  const types = new Set(["EffectiveSettings"]);
  const mentionsCarrier = (body: string) => [...types].some((t) => new RegExp(`\\b${t}\\b`).test(body));
  for (let grew = true; grew; ) {
    grew = false;
    for (const [name, body] of typeDecls) {
      if (!types.has(name) && mentionsCarrier(body)) {
        types.add(name);
        grew = true;
      }
    }
  }
  const functions = new Set(fnDecls.filter(([, params]) => mentionsCarrier(params)).map(([name]) => name));
  return { types, functions };
}

/** A type assertion in `text` whose target names a brand carrier, if any. */
function brandCast(text: string, carriers: { types: Set<string>; functions: Set<string> }): string | undefined {
  for (const m of text.matchAll(/(?<![\w$.])as\s+([^;,)\]}=\n]+)/g)) {
    const target = m[1];
    for (const name of carriers.types) if (new RegExp(`\\b${name}\\b`).test(target)) return `as ${target.trim()}`;
    for (const name of carriers.functions) if (new RegExp(`(Parameters|ReturnType)<\\s*typeof\\s+${name}\\b`).test(target)) return `as ${target.trim()}`;
  }
  return undefined;
}

const carriers = brandCarriers(files);

describe("settings access", () => {
  it("only the listed files can reach the stored settings", () => {
    const readers = files.flatMap((f) => {
      const why = storeAccess(f.rel, f.text);
      return why && !(f.rel in GLOBAL_SETTINGS_READERS) ? [`${f.rel}: ${why}`] : [];
    });
    expect(readers).toEqual([]);
  });

  it("the allowlist names no file that no longer reaches them", () => {
    const readers = new Set(files.filter((f) => storeAccess(f.rel, f.text)).map((f) => f.rel));
    expect(Object.keys(GLOBAL_SETTINGS_READERS).filter((rel) => !readers.has(rel))).toEqual([]);
  });

  it("only tests brand settings without resolving them", () => {
    const users = files.filter((f) => /\beffectiveSettingsForTest\s*\(/.test(f.text)).map((f) => f.rel);
    expect(users).toEqual(["services/effective-settings.ts"]);
  });

  it("nothing casts its way to the brand outside the settings modules", () => {
    const casters = files.flatMap((f) => {
      const cast = brandCast(f.text, carriers);
      return cast ? [`${f.rel}: ${cast}`] : [];
    });
    expect(casters.filter((c) => !/^services\/(agent-settings|effective-settings)\.ts:/.test(c))).toEqual([]);
  });

  it("finds the brand carriers it is meant to guard", () => {
    // If these drop out, the regexes above stopped matching real declarations.
    expect([...carriers.types]).toEqual(expect.arrayContaining(["EffectiveSettings", "ReasoningRequest", "PermissionReviewHooks"]));
    expect([...carriers.functions]).toEqual(expect.arrayContaining(["getApiEnvOverrides", "resolveCodexExecutionRoute", "assertStoredReasoningEffort"]));
  });

  it("the settings store never loads the settings door", () => {
    // A test that partially mocks agent-settings.ts loads the real store inside
    // its mock factory; anything the store imports is bound to the real store,
    // not the mock. So effective-settings.ts must stay out of the store's own
    // static imports (see anthropic-role-models.ts).
    const seen = new Set<string>();
    const visit = (path: string) => {
      if (seen.has(path)) return;
      seen.add(path);
      const text = readFileSync(path, "utf-8");
      for (const m of text.matchAll(/^import\s+(?!type\b)[^;]*?from\s+"(\.{1,2}\/[^"]+)\.js";/gms)) {
        const target = resolve(dirname(path), `${m[1]}.ts`);
        try {
          readFileSync(target);
        } catch {
          continue;
        }
        visit(target);
      }
    };
    visit(join(SRC, "services/agent-settings.ts"));
    expect([...seen].map((p) => relative(SRC, p).split("\\").join("/"))).not.toContain("services/effective-settings.ts");
  });
});

describe("settings access guard — self-tests", () => {
  const at = "services/some-helper.ts";
  const reaches = (text: string, rel = at) => storeAccess(rel, text) !== undefined;

  it.each([
    ["a call", `import { getAgentSettings } from "./agent-settings.js";\nconst k = getAgentSettings().apiKey;`],
    ["an as-renamed import", `import { getAgentSettings as loadGlobal } from "./agent-settings.js";\nloadGlobal().apiKey;`],
    ["readAgentSettings renamed", `import { readAgentSettings as r } from "./agent-settings.js";`],
    ["updateAgentSettings's return value", `import { updateAgentSettings } from "./agent-settings.js";\nupdateAgentSettings({}).openRouterApiKey;`],
    ["a namespace import", `import * as store from "./agent-settings.js";\nstore["get" + "AgentSettings"]();`],
    ["a re-export", `export { getAgentSettings as settings } from "./agent-settings.js";`],
    ["a star re-export", `export * from "./agent-settings.js";`],
    ["a dynamic import, destructured", `const { getAgentSettings: g } = await import("./agent-settings.js");`],
    ["a dynamic import, member read", `const m = await import("./agent-settings.js");\nm["readAgent" + "Settings"]();`],
    ["a dynamic import, computed specifier", `const m = await import(\`./agent-\${"settings"}.js\`);`],
    ["an extensionless specifier", `import * as s from "./agent-settings";`],
  ])("catches %s", (_label, text) => {
    expect(reaches(text)).toBe(true);
  });

  it("catches the store reached from another directory", () => {
    expect(reaches(`import * as s from "../services/agent-settings.js";`, "routes/x.ts")).toBe(true);
  });

  it("allows the store's other exports, and a same-named module elsewhere", () => {
    expect(reaches(`import { maskSecret } from "./agent-settings.js";`)).toBe(false);
    expect(reaches(`import * as r from "./agent-settings.js";`, "routes/x.ts")).toBe(false);
    expect(reaches(`const m = await import("./other.js");`)).toBe(false);
  });

  it("ignores a mention in a comment", () => {
    expect(reaches(code_(`// getAgentSettings() reads the file\nconst x = 1;`))).toBe(false);
  });

  it("flags casts to a brand carrier, not other casts", () => {
    const c = { types: new Set(["EffectiveSettings", "ReasoningRequest"]), functions: new Set(["assertStoredReasoningEffort"]) };
    expect(brandCast(`f({ ...a } as Parameters<typeof assertStoredReasoningEffort>[0]);`, c)).toBeDefined();
    expect(brandCast(`f(x as ReasoningRequest);`, c)).toBeDefined();
    expect(brandCast(`const s = raw as unknown as EffectiveSettings;`, c)).toBeDefined();
    expect(brandCast(`const s = raw as AgentSettings;`, c)).toBeUndefined();
    expect(brandCast(`const n = m as unknown as Parameters<typeof isRetryable>[0];`, c)).toBeUndefined();
  });

  it("finds carriers in declarations", () => {
    const c = brandCarriers([
      {
        text: `export interface Req {\n  model?: string;\n  settings: EffectiveSettings;\n}\nexport type Opts = { a: number; s: EffectiveSettings };\nexport function go(\n  a: string,\n  s: EffectiveSettings,\n): void {\n}\nfunction other(a: string) {\n}\n`,
      },
    ]);
    expect([...c.types].sort()).toEqual(["EffectiveSettings", "Opts", "Req"]);
    expect([...c.functions]).toEqual(["go"]);
    const t = brandCarriers([
      { text: `interface Inner {\n  s: EffectiveSettings;\n}\ninterface Outer {\n  inner: Inner;\n}\nfunction check(o: Outer) {\n}\n` },
    ]);
    expect([...t.types].sort()).toEqual(["EffectiveSettings", "Inner", "Outer"]);
    expect([...t.functions]).toEqual(["check"]);
  });
});
