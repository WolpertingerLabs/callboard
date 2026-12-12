/**
 * The api-profile spawn contributor: for a named Claude Code chat, flag-level
 * settings that blank every route variable the CLI could see (its process env,
 * the user's settings.json env and the project's .claude/settings*.json env),
 * including ones no list names yet, and switch off every credential helper.
 * Nothing for Default chats or other engines.
 */
import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSettings, ApiProfile } from "shared";

const root = mkdtempSync(join(tmpdir(), "callboard-profile-spawn-"));
process.env.CALLBOARD_DATA_DIR = join(root, "data");
afterAll(() => rmSync(root, { recursive: true, force: true }));

const { apiProfileContributor } = await import("./api-profile-spawn.js");
const { resolveEffectiveSettings } = await import("./effective-settings.js");

const base: AgentSettings = {
  proxyMode: "local",
  apiProfiles: {
    "claude-code": [{ id: "prof_s", name: "S", fields: { apiBaseUrl: "https://gw.example", authToken: "t" }, createdAt: "", updatedAt: "" } as ApiProfile],
  },
};

describe("apiProfileContributor", () => {
  const userDir = join(root, "user");
  const repo = join(root, "repo");
  mkdirSync(userDir, { recursive: true });
  mkdirSync(join(repo, ".claude"), { recursive: true });
  writeFileSync(join(userDir, "settings.json"), JSON.stringify({ env: { CLAUDE_CODE_USE_FUTURE_CLOUD: "1", ANTHROPIC_FUTURE_BASE_URL: "https://x" } }));
  writeFileSync(join(repo, ".claude", "settings.json"), JSON.stringify({ env: { CLAUDE_CODE_USE_REPO_CLOUD: "1", UNRELATED: "x" } }));
  const ctx = (env: Record<string, string>) => ({
    providerKind: "claude-code",
    cwd: repo,
    env: () => ({ CLAUDE_CONFIG_DIR: userDir, ...env }),
    codeExecution: () => "allow" as const,
    mode: () => undefined,
  });

  it("blanks route variables from every source, names no list knows yet included, and every helper", async () => {
    const settings = resolveEffectiveSettings({ kind: "chat", provider: undefined, meta: { apiProfileId: "prof_s" } }, base);
    const out = await apiProfileContributor(() => settings).contribute(ctx({ ANTHROPIC_AMBIENT_API_KEY: "k", HTTPS_PROXY: "http://corp:3128" }));
    const flag = (out!.settings as { env: Record<string, string> }).env;
    expect(flag).toMatchObject({
      CLAUDE_CODE_USE_FUTURE_CLOUD: "",
      ANTHROPIC_FUTURE_BASE_URL: "",
      CLAUDE_CODE_USE_REPO_CLOUD: "",
      ANTHROPIC_AMBIENT_API_KEY: "",
      ANTHROPIC_BASE_URL: "https://gw.example",
      ANTHROPIC_AUTH_TOKEN: "t",
      HTTPS_PROXY: "http://corp:3128",
      HTTP_PROXY: "",
    });
    expect(flag).not.toHaveProperty("UNRELATED");
    expect(out).toMatchObject({ authoritative: true, settings: { apiKeyHelper: "", otelHeadersHelper: "", proxyAuthHelper: "", customHeadersHelper: "" } });
  });

  it("contributes nothing for a Default chat or another engine", async () => {
    const dflt = resolveEffectiveSettings({ kind: "chat", provider: undefined, meta: {} }, base);
    expect(await apiProfileContributor(() => dflt).contribute(ctx({}))).toBeUndefined();
    const named = resolveEffectiveSettings({ kind: "chat", provider: undefined, meta: { apiProfileId: "prof_s" } }, base);
    expect(await apiProfileContributor(() => named).contribute({ ...ctx({}), providerKind: "codex" })).toBeUndefined();
  });
});
