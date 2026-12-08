/**
 * Keeps the API, credential and model settings behind one door
 * (`effective-settings.ts`).
 *
 * The helpers that read those fields take an `EffectiveSettings`, which only
 * `resolveEffectiveSettings` can produce, so the compiler catches a call site
 * that forgets to say whose work it is doing. What the compiler cannot catch is
 * code that skips the helpers and reads a field straight off
 * `getAgentSettings()`. That is what this test is for: the global read is
 * allowed only in the files listed below, each of which reads settings that are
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

const GLOBAL_READ = /\b(getAgentSettings|readAgentSettings)\s*\(/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
  });
}

/** Source text with comments removed, so a doc-comment naming the function is not a read. */
function code(path: string): string {
  return readFileSync(path, "utf-8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const files = sourceFiles(SRC).map((path) => ({ rel: relative(SRC, path).split("\\").join("/"), text: code(path) }));

describe("settings access", () => {
  it("only the listed files read the stored settings directly", () => {
    const readers = files.filter((f) => GLOBAL_READ.test(f.text)).map((f) => f.rel);
    expect(readers.filter((rel) => !(rel in GLOBAL_SETTINGS_READERS))).toEqual([]);
  });

  it("the allowlist names no file that no longer reads them", () => {
    const readers = new Set(files.filter((f) => GLOBAL_READ.test(f.text)).map((f) => f.rel));
    expect(Object.keys(GLOBAL_SETTINGS_READERS).filter((rel) => !readers.has(rel))).toEqual([]);
  });

  it("only tests brand settings without resolving them", () => {
    const users = files.filter((f) => /\beffectiveSettingsForTest\s*\(/.test(f.text)).map((f) => f.rel);
    expect(users).toEqual(["services/effective-settings.ts"]);
  });

  it("nothing casts its way to EffectiveSettings outside the settings modules", () => {
    const casters = files.filter((f) => /\bas\s+EffectiveSettings\b/.test(f.text)).map((f) => f.rel);
    expect(casters.sort()).toEqual(["services/agent-settings.ts", "services/effective-settings.ts"]);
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
