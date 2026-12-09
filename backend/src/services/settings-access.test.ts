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
 *
 * What it checks, on comment-stripped source (a small lexer keeps string,
 * template and regex literals intact):
 * - reaching the store: naming a store reader (any import form, rename,
 *   re-export, destructure), a namespace import, `export *`, `import()` or
 *   `require()` of the store, an `import()`/`require()` of a computed
 *   specifier, or naming `agent-settings.json` itself;
 * - hiding the brand: `as T` / `<T>x` where `T` carries it (directly, through
 *   another type, or as `Parameters<typeof f>` of a function taking it, also
 *   via a type alias), and `as any` / `as unknown` / `<any>` inside the
 *   arguments of a call to a function that takes it.
 *
 * Known gaps — a regex guard cannot close these, and review has to:
 * - `// @ts-expect-error` / `@ts-ignore` / `@ts-nocheck` over a call without
 *   settings (there are none in backend/src today);
 * - values typed `any` that never pass through an assertion: `JSON.parse(…)`,
 *   an `any` parameter, an untyped catch variable, a `{ … } as any` stored in
 *   a variable first and passed later;
 * - a carrier function called through an alias (`const f = assertStored…`),
 *   a method, or a callback, with a loose cast in its arguments;
 * - the settings file read through a path built at runtime (no literal
 *   `agent-settings.json`), or by a child process;
 * - declarations the regexes do not parse (arrow functions with a settings
 *   parameter are not carrier functions; nested parentheses in a parameter
 *   list can end it early).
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

/**
 * Files that may name the settings file (`agent-settings.json`) without being
 * readers, and why. Anything else that names it could read it around the store.
 */
const SETTINGS_FILE_NAMERS: Record<string, string> = {
  "services/secret-inventory.ts": "redaction list: names the file to keep it out of exports, never reads it",
  "services/settings-read-state.ts": "SettingsUnreadableError's message names the file to fix; never reads it",
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
  });
}

/** Keywords after which a `/` starts a regex literal, not a division (`return /x/.test(u)`). */
const REGEX_AFTER_KEYWORD = /(?<![\w$.])(?:return|typeof|instanceof|in|of|case|do|else|void|delete|throw|yield|await|new)\s*$/;

/**
 * Source text with comments removed, so a doc-comment naming the function is
 * not a read. A small lexer rather than a regex: string, template and regex
 * literals are copied through untouched, so a `//` inside one (`"a//b"`,
 * `"https://…"`, `/\/\//`) cannot make the rest of its line look like a
 * comment and hide a call after it.
 */
function code_(text: string): string {
  let out = "";
  let i = 0;
  let braces = 0;
  // Brace depth at which each open template's `${` started.
  const templates: number[] = [];
  // Last significant character emitted in code: decides whether `/` starts a regex.
  let prev = "";
  const scanTemplate = () => {
    // At the character after a backtick or a closing `}` of `${…}`.
    while (i < text.length) {
      const c = text[i];
      if (c === "\\") {
        out += text.slice(i, i + 2);
        i += 2;
      } else if (c === "`") {
        out += c;
        i++;
        prev = "`";
        return;
      } else if (c === "$" && text[i + 1] === "{") {
        out += "${";
        i += 2;
        templates.push(braces);
        braces++;
        prev = "{";
        return;
      } else {
        out += c;
        i++;
      }
    }
  };
  while (i < text.length) {
    const c = text[i];
    const n = text[i + 1];
    if (c === "/" && n === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && n === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
      out += " ";
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== c && text[j] !== "\n") j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
      prev = c;
    } else if (c === "`") {
      out += c;
      i++;
      scanTemplate();
    } else if (c === "}" && templates.length > 0 && templates[templates.length - 1] === braces - 1) {
      templates.pop();
      braces--;
      out += c;
      i++;
      scanTemplate();
    } else if (c === "/" && (prev === "" || /[(,=:[!&|?{};+\-*%<>~^]/.test(prev) || REGEX_AFTER_KEYWORD.test(out))) {
      // A regex literal: to the closing unescaped `/` outside a class.
      let j = i + 1;
      let inClass = false;
      while (j < text.length && text[j] !== "\n" && (inClass || text[j] !== "/")) {
        if (text[j] === "\\") j++;
        else if (text[j] === "[") inClass = true;
        else if (text[j] === "]") inClass = false;
        j++;
      }
      out += text.slice(i, j + 1);
      i = j + 1;
      prev = "/";
    } else {
      if (c === "{") braces++;
      else if (c === "}") braces--;
      out += c;
      if (!/\s/.test(c)) prev = c;
      i++;
    }
  }
  return out;
}

const files = sourceFiles(SRC).map((path) => ({ rel: relative(SRC, path).split("\\").join("/"), text: code_(readFileSync(path, "utf-8")) }));

/** The store's functions that hand back the stored settings, under any name. */
const STORE_READERS = ["getAgentSettings", "readAgentSettings", "updateAgentSettings"] as const;
const STORE_MODULE = "services/agent-settings.ts";

/** Every module specifier in `text`: static import/export-from, dynamic `import()` and `require()`. */
function specifiers(text: string): { spec: string; kind: "named" | "namespace" | "star-export" | "dynamic" | "require" }[] {
  const out: ReturnType<typeof specifiers> = [];
  // `require(…)` from `createRequire(import.meta.url)`, named or called inline.
  for (const m of text.matchAll(/(?:\brequire|\bcreateRequire\s*\([^)]*\))\s*\(\s*([^)]*?)\s*\)/g)) {
    out.push({ spec: m[1].replace(/^["'`]|["'`]$/g, ""), kind: "require" });
  }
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
 * so is an `import()` or `require()` whose specifier is not a plain literal.
 */

/** Whether `text` names the settings file itself (a read around the store). */
const namesSettingsFile = (text: string) => /agent-settings\.json/.test(text);
function storeAccess(rel: string, text: string): string | undefined {
  const named = STORE_READERS.find((name) => new RegExp(`\\b${name}\\b`).test(text));
  if (named) return `names ${named}`;
  for (const { spec, kind } of specifiers(text)) {
    if ((kind === "dynamic" || kind === "require") && !/^[\w./@:-]+$/.test(spec)) return `${kind} of a computed specifier (${spec})`;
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
  // Transitively, to a fixpoint: a type holding a carrier carries the brand,
  // a function taking a carrier is a carrier function, and a type built from
  // one (`type R = Parameters<typeof assertStoredReasoningEffort>[0]`) is a
  // carrier too.
  const types = new Set(["EffectiveSettings"]);
  const functions = new Set<string>();
  const mentionsType = (body: string) => [...types].some((t) => new RegExp(`\\b${t}\\b`).test(body));
  const mentionsFunction = (body: string) => [...functions].some((f) => new RegExp(`\\btypeof\\s+${f}\\b`).test(body));
  for (let grew = true; grew; ) {
    grew = false;
    for (const [name, body] of typeDecls) {
      if (!types.has(name) && (mentionsType(body) || mentionsFunction(body))) {
        types.add(name);
        grew = true;
      }
    }
    for (const [name, params] of fnDecls) {
      if (!functions.has(name) && mentionsType(params)) {
        functions.add(name);
        grew = true;
      }
    }
  }
  return { types, functions };
}

/** The argument text of the call whose `(` is at `open`, by paren matching. */
function callArgs(text: string, open: number): string {
  let depth = 0;
  for (let j = open; j < text.length; j++) {
    if (text[j] === "(") depth++;
    else if (text[j] === ")" && --depth === 0) return text.slice(open + 1, j);
  }
  return text.slice(open + 1);
}

/**
 * A type assertion in `text` that could hide the brand, if any:
 * - `as T` or `<T>expr` where `T` names a carrier type, or is
 *   `Parameters<typeof f>` / `ReturnType<typeof f>` of a carrier function;
 * - an `as any` / `as unknown` / `as never` / `<any>` assertion inside the
 *   arguments of a call to a carrier function
 *   (`assertStoredReasoningEffort({ … } as any)`), or a non-null assertion on
 *   a `settings` field there (`settings: undefined!` is `never`).
 */
function brandCast(text: string, carriers: { types: Set<string>; functions: Set<string> }): string | undefined {
  const isCarrier = (target: string) =>
    [...carriers.types].some((name) => new RegExp(`\\b${name}\\b`).test(target)) ||
    [...carriers.functions].some((name) => new RegExp(`(Parameters|ReturnType)<\\s*typeof\\s+${name}\\b`).test(target));
  for (const m of text.matchAll(/(?<![\w$.])as\s+([^;,)\]}=\n]+)/g)) {
    if (isCarrier(m[1])) return `as ${m[1].trim()}`;
  }
  // Angle-bracket assertions; a `<` after an identifier, `)`, `]` or `>` is a type argument list instead.
  for (const m of text.matchAll(/(?<![\w$.)\]>\s])\s*<\s*([A-Z][\w.]*(?:<[^<>]*(?:<[^<>]*>[^<>]*)*>)?(?:\[[^\]]*\])?)\s*>\s*(?=[\w{([])/g)) {
    if (isCarrier(m[1])) return `<${m[1].trim()}>`;
  }
  for (const name of carriers.functions) {
    for (const m of text.matchAll(new RegExp(`\\b${name}\\s*(?:<[^>]*>)?\\s*\\(`, "g"))) {
      const args = callArgs(text, m.index + m[0].length - 1);
      const loose = /(?<![\w$.])as\s+(any|unknown|never)\b|<\s*(any|unknown|never)\s*>|\bsettings\s*:[^,}]*!\s*(?=[,}\n])/.exec(args);
      if (loose) return `${name}(… ${loose[0]} …)`;
    }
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

  it("only the listed files name the settings file", () => {
    const namers = files.filter((f) => namesSettingsFile(f.text) && !(f.rel in GLOBAL_SETTINGS_READERS) && !(f.rel in SETTINGS_FILE_NAMERS)).map((f) => f.rel);
    expect(namers).toEqual([]);
    expect(Object.keys(SETTINGS_FILE_NAMERS).filter((rel) => !files.some((f) => f.rel === rel && namesSettingsFile(f.text)))).toEqual([]);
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
    ["createRequire, inline", `import { createRequire } from "node:module";\nconst s = createRequire(import.meta.url)("./agent-settings.js");`],
    ["createRequire, named", `const require = createRequire(import.meta.url);\nconst s = require("./agent-settings.js");`],
    ["require of a computed specifier", `const s = require("./agent-" + "settings.js");`],
    ["a call after a string containing //", code_(`const sep = "a//b"; getAgentSettings().apiKey;`)],
    ["a call after a URL in a template", code_(`const u = \`https://x/\${1}\`; getAgentSettings();`)],
    ["a call after a regex literal containing //", code_(`const ok = /["']\\/\\//.test(x); getAgentSettings();`)],
    ["a call after a regex following return", code_("function f(u) { return /^https?:\\/\\//.test(u) && getAgentSettings().apiKey; }")],
    ["a call after a regex following typeof/case/await", code_("switch (x) { case /a\\/\\//.source: void /b\\/\\//; } getAgentSettings();")],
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
    expect(reaches(code_(`/* getAgentSettings() */ const x = 1;`))).toBe(false);
    expect(reaches(code_(`const u = "https://x"; // getAgentSettings()`))).toBe(false);
    expect(reaches(code_(`const t = \`\${a}\`; // getAgentSettings()`))).toBe(false);
  });

  it("still reads a division after an identifier or a closing paren as division", () => {
    expect(code_("const r = total / count; // getAgentSettings()")).toBe("const r = total / count; ");
    expect(code_("const r = (a) / 2; // getAgentSettings()")).toBe("const r = (a) / 2; ");
    expect(code_("const r = inner / 2; // getAgentSettings()")).toBe("const r = inner / 2; ");
  });

  it("keeps the code of a template's substitutions, and its closing", () => {
    expect(code_("const t = `a${f({ b: 1 })}c`; g(); // x")).toBe("const t = `a${f({ b: 1 })}c`; g(); ");
  });

  it("allows a literal require of another module", () => {
    expect(reaches(`const require = createRequire(import.meta.url);\nconst pkg = require("../../package.json");`)).toBe(false);
  });

  it("flags naming the settings file", () => {
    expect(namesSettingsFile(code_(`readFileSync(join(DATA_DIR, "agent-settings.json"))`))).toBe(true);
    expect(namesSettingsFile(code_(`// agent-settings.json\nconst x = 1;`))).toBe(false);
  });

  it("flags casts to a brand carrier, not other casts", () => {
    const c = { types: new Set(["EffectiveSettings", "ReasoningRequest"]), functions: new Set(["assertStoredReasoningEffort"]) };
    expect(brandCast(`f({ ...a } as Parameters<typeof assertStoredReasoningEffort>[0]);`, c)).toBeDefined();
    expect(brandCast(`f(x as ReasoningRequest);`, c)).toBeDefined();
    expect(brandCast(`const s = raw as unknown as EffectiveSettings;`, c)).toBeDefined();
    expect(brandCast(`const s = raw as AgentSettings;`, c)).toBeUndefined();
    expect(brandCast(`const n = m as unknown as Parameters<typeof isRetryable>[0];`, c)).toBeUndefined();
    // Angle-bracket assertions.
    expect(brandCast(`f(<ReasoningRequest>{ provider: "codex" });`, c)).toBeDefined();
    expect(brandCast(`const r = <Parameters<typeof assertStoredReasoningEffort>[0]>x;`, c)).toBeDefined();
    expect(brandCast(`const xs = new Map<string, ReasoningRequest>(); g<ReasoningRequest>(y);`, c)).toBeUndefined();
    // Loose assertions in a carrier function's arguments.
    expect(brandCast(`assertStoredReasoningEffort({ provider: "codex", effort: "high" } as any);`, c)).toBeDefined();
    expect(brandCast(`await assertStoredReasoningEffort(\n  { ...action, cwd } as unknown as X,\n);`, c)).toBeDefined();
    expect(brandCast(`assertStoredReasoningEffort(<any>{ effort: "high" });`, c)).toBeDefined();
    expect(brandCast(`assertStoredReasoningEffort({ provider: "codex", effort: "high" } as never);`, c)).toBeDefined();
    expect(brandCast(`assertStoredReasoningEffort({ provider: "codex", settings: undefined! });`, c)).toBeDefined();
    expect(brandCast(`assertStoredReasoningEffort({ provider: "codex", settings: maybe!, cwd });`, c)).toBeDefined();
    expect(brandCast(`assertStoredReasoningEffort({ provider: "codex", settings, cwd: dir! });`, c)).toBeUndefined();
    expect(brandCast(`other({ a: 1 } as any); assertStoredReasoningEffort(req);`, c)).toBeUndefined();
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
    // A type built from a carrier function's parameters is a carrier.
    const a = brandCarriers([{ text: `function go(s: EffectiveSettings) {\n}\ntype R = Parameters<typeof go>[0];\ninterface Wraps {\n  r: R;\n}\n` }]);
    expect([...a.types].sort()).toEqual(["EffectiveSettings", "R", "Wraps"]);
    expect(brandCast(`const x = y as R;`, a)).toBeDefined();
  });
});
