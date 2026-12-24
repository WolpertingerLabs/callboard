/**
 * The API profile routes, and above all their handling of credentials: every
 * secret leaves masked, a mask is only ever resolved against the secret stored
 * in the same field of the same profile, a duplicate copies keys on the server,
 * the flat settings PUT cannot reach the profile maps, and no error echoes a
 * credential. Through the real router, mounted on an ephemeral express app.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { maskSecret } from "shared/types/index.js";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-api-profiles-routes-"));
process.env.CALLBOARD_DATA_DIR = tmpRoot;
const SETTINGS_FILE = join(tmpRoot, "agent-settings.json");

vi.mock("../services/proxy-singleton.js", () => ({
  switchProxyMode: async () => {},
  testRemoteConnection: async () => ({ status: "connected", message: "" }),
  getConfiguredAliases: () => [],
  resetAllClients: () => {},
  resetClient: () => {},
}));
vi.mock("../services/local-daemon.js", () => ({ getLocalDaemonStatus: () => ({}), fetchDaemonHealth: async () => null }));
vi.mock("../services/sdk-info.js", () => ({ refreshSdkInfoCache: async () => {} }));
vi.mock("../services/codex-models.js", () => ({ refreshCodexModelsCache: async () => {} }));

const { agentSettingsRouter } = await import("./agent-settings.js");
const { chatFileService } = await import("../services/chat-file-service.js");

let server: Server;
let base = "";
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  // What the auth middleware decides, chosen per request by the test.
  app.use((req, res, next) => {
    res.locals.authMethod = req.header("x-test-auth") ?? "session";
    next();
  });
  app.use("/api/agent-settings", agentSettingsRouter);
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/agent-settings`;
});
afterAll(() => {
  server.close();
  rmSync(tmpRoot, { recursive: true, force: true });
});

// Long enough that the mask shows the last four characters.
const DEFAULT_KEY = "sk-ant-default-key-DDDD";
const KEY_A = "sk-ant-profile-a-key-ZZZZ";
const KEY_B = "sk-ant-profile-b-key-ZZZZ"; // masks exactly like KEY_A
const OR_KEY_A = "sk-or-profile-a-key-QQQQ";
const PI_KEY = "pi-default-key-PPPP";
const RAW = [DEFAULT_KEY, KEY_A, KEY_B, OR_KEY_A, PI_KEY];

const onDisk = () => JSON.parse(readFileSync(SETTINGS_FILE, "utf-8"));
const profile = (provider: string, id: string) => onDisk().apiProfiles?.[provider]?.find((p: { id: string }) => p.id === id);

async function call(method: string, path: string, body?: unknown, auth = "session"): Promise<{ status: number; body: any; text: string }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", "x-test-auth": auth },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  // No response, success or error, ever carries a stored credential.
  for (const raw of RAW) expect(text).not.toContain(raw);
  return { status: res.status, body: text ? JSON.parse(text) : undefined, text };
}

/** Two Claude Code profiles with keys that mask identically, plus Default's own. */
function seed(): { a: string; b: string } {
  writeFileSync(
    SETTINGS_FILE,
    JSON.stringify({
      proxyMode: "local",
      apiKey: DEFAULT_KEY,
      piApiKey: PI_KEY,
      disablePromptCaching: true,
      apiProfiles: {
        "claude-code": [
          {
            id: "prof_a",
            name: "Alpha",
            fields: { apiKey: KEY_A, apiBaseUrl: "https://a.example" },
            openRouterProfileId: "none",
            createdAt: "",
            updatedAt: "",
          },
          { id: "prof_b", name: "Beta", fields: { apiKey: KEY_B }, openRouterProfileId: "none", createdAt: "", updatedAt: "" },
        ],
        openrouter: [{ id: "prof_or", name: "OR HIPAA", fields: { openRouterApiKey: OR_KEY_A }, createdAt: "", updatedAt: "" }],
      },
    }),
  );
  return { a: "prof_a", b: "prof_b" };
}

beforeEach(() => {
  seed();
});

describe("reading", () => {
  it("GET /api/agent-settings masks every secret of every profile, each from its own value", async () => {
    const { body } = await call("GET", "/");
    expect(body.apiKey).toBe(maskSecret(DEFAULT_KEY));
    const [a, b] = body.apiProfiles["claude-code"];
    expect(a.fields.apiKey).toBe(maskSecret(KEY_A));
    expect(b.fields.apiKey).toBe(maskSecret(KEY_B));
    expect(a.fields.apiBaseUrl).toBe("https://a.example");
    expect(body.apiProfiles.openrouter[0].fields.openRouterApiKey).toBe(maskSecret(OR_KEY_A));
  });

  it("GET /profiles lists names and ids only, also to an API key", async () => {
    const { status, body } = await call("GET", "/profiles", undefined, "apiKey");
    expect(status).toBe(200);
    // Default is always open; a named profile with no stored policy reads as contained.
    expect(body.profiles["claude-code"]).toEqual([
      { id: "default", name: "Default", contentPolicy: "open", usesOpenRouter: false },
      { id: "prof_a", name: "Alpha", openRouterProfileId: "none", contentPolicy: "contained", allowedHandoffProfiles: [], usesOpenRouter: false },
      { id: "prof_b", name: "Beta", openRouterProfileId: "none", contentPolicy: "contained", allowedHandoffProfiles: [], usesOpenRouter: false },
    ]);
    expect(body.profiles.openrouter[0]).toEqual({ id: "default", name: "Default" });
    expect(body.active).toEqual({ "claude-code": "default", codex: "default", pi: "default", openrouter: "default" });
  });
});

describe("masks are resolved against their own profile and field only", () => {
  it("this profile's exact mask keeps this profile's key", async () => {
    const { status } = await call("PUT", "/profiles/claude-code/prof_a", { fields: { apiKey: maskSecret(KEY_A), apiBaseUrl: "https://a2.example" } });
    expect(status).toBe(200);
    expect(profile("claude-code", "prof_a").fields).toEqual({ apiKey: KEY_A, apiBaseUrl: "https://a2.example" });
  });

  it("two profiles whose keys mask identically: each keeps its own, and neither moves to the other", async () => {
    expect(maskSecret(KEY_A)).toBe(maskSecret(KEY_B));
    await call("PUT", "/profiles/claude-code/prof_b", { fields: { apiKey: maskSecret(KEY_A) } });
    await call("PUT", "/profiles/claude-code/prof_a", { fields: { apiKey: maskSecret(KEY_B) } });
    expect(profile("claude-code", "prof_a").fields.apiKey).toBe(KEY_A);
    expect(profile("claude-code", "prof_b").fields.apiKey).toBe(KEY_B);
  });

  it("another profile's mask is refused, and the profile is left as it was", async () => {
    writeFileSync(
      SETTINGS_FILE,
      JSON.stringify({
        ...onDisk(),
        apiProfiles: {
          ...onDisk().apiProfiles,
          "claude-code": [
            onDisk().apiProfiles["claude-code"][0],
            { ...onDisk().apiProfiles["claude-code"][1], fields: { apiKey: "sk-ant-profile-b-key-YYYY" } },
          ],
        },
      }),
    );
    const before = profile("claude-code", "prof_b");
    const { status, body } = await call("PUT", "/profiles/claude-code/prof_b", { fields: { apiKey: maskSecret(KEY_A) } });
    expect(status).toBe(400);
    expect(body.error).toMatch(/apiKey still contains the masked placeholder/);
    expect(profile("claude-code", "prof_b")).toEqual(before);
  });

  it("a mask sent for a field it did not come from is refused", async () => {
    const { status } = await call("PUT", "/profiles/claude-code/prof_a", { fields: { authToken: maskSecret(KEY_A) } });
    expect(status).toBe(400);
    expect(profile("claude-code", "prof_a").fields.authToken).toBeUndefined();
  });

  it("Default's mask is never resolved into a profile", async () => {
    const { status } = await call("PUT", "/profiles/claude-code/prof_a", { fields: { apiKey: maskSecret(DEFAULT_KEY) } });
    expect(status).toBe(400);
    expect(profile("claude-code", "prof_a").fields.apiKey).toBe(KEY_A);
  });

  it("a mask edited into (backspaced, padded) is refused", async () => {
    for (const value of [`${maskSecret(KEY_A)}x`, maskSecret(KEY_A).slice(1)]) {
      const { status } = await call("PUT", "/profiles/claude-code/prof_a", { fields: { apiKey: value } });
      expect(status).toBe(400);
    }
    expect(profile("claude-code", "prof_a").fields.apiKey).toBe(KEY_A);
  });

  it("a new key replaces the stored one; an empty value clears it", async () => {
    await call("PUT", "/profiles/claude-code/prof_a", { fields: { apiKey: "  sk-ant-new-key-NNNN  " } });
    expect(profile("claude-code", "prof_a").fields.apiKey).toBe("sk-ant-new-key-NNNN");
    await call("PUT", "/profiles/claude-code/prof_a", { fields: { apiKey: "" } });
    expect(profile("claude-code", "prof_a").fields.apiKey).toBeUndefined();
  });
});

describe("creating and duplicating", () => {
  it("a duplicate copies the source's keys on the server and answers masked", async () => {
    const { status, body } = await call("POST", "/profiles/claude-code", { name: "Alpha copy", copyFrom: "prof_a" });
    expect(status).toBe(201);
    expect(body.fields.apiKey).toBe(maskSecret(KEY_A));
    expect(profile("claude-code", body.id).fields).toEqual({ apiKey: KEY_A, apiBaseUrl: "https://a.example" });
  });

  it("duplicating Default copies its keys and its resolved pi prompt-cache switch, and leaves Default alone", async () => {
    const cc = await call("POST", "/profiles/claude-code", { name: "From default", copyFrom: "default" });
    expect(profile("claude-code", cc.body.id).fields).toEqual({ apiKey: DEFAULT_KEY, disablePromptCaching: true });
    // Default runs on the active OpenRouter profile (Default here); the copy links it by id, so it resolves the same.
    expect(cc.body.openRouterProfileId).toBe("default");
    const pi = await call("POST", "/profiles/pi", { name: "pi copy", copyFrom: "default" });
    expect(profile("pi", pi.body.id).fields).toEqual({ piApiKey: PI_KEY, piDisablePromptCaching: true });
    expect(onDisk().apiKey).toBe(DEFAULT_KEY);
  });

  it("create takes no fields, so no mask can arrive with nothing to resolve it against", async () => {
    const { status } = await call("POST", "/profiles/claude-code", { name: "Sneaky", fields: { apiKey: maskSecret(KEY_A) } });
    expect(status).toBe(400);
    expect(onDisk().apiProfiles["claude-code"]).toHaveLength(2);
  });

  it("a blank profile starts empty", async () => {
    const { body } = await call("POST", "/profiles/codex", { name: "Codex HIPAA" });
    expect(profile("codex", body.id).fields).toEqual({});
  });
});

describe("the flat PUT cannot reach the profiles", () => {
  it("ignores apiProfiles, activeApiProfiles and defaultApiProfileLabels in its body", async () => {
    const before = onDisk();
    const { body: masked } = await call("GET", "/");
    // A page echoing the whole masked GET back, with the profile maps tampered.
    const { status } = await call("PUT", "/", {
      ...masked,
      apiProfiles: { "claude-code": [{ id: "prof_a", name: "Alpha", fields: { apiKey: "sk-ant-evil-EEEE" } }] },
      activeApiProfiles: { "claude-code": "prof_a" },
      defaultApiProfileLabels: { "claude-code": "Hijacked" },
    });
    expect(status).toBe(200);
    const after = onDisk();
    expect(after.apiProfiles).toEqual(before.apiProfiles);
    expect(after.activeApiProfiles).toBeUndefined();
    expect(after.defaultApiProfileLabels).toBeUndefined();
    expect(after.apiKey).toBe(DEFAULT_KEY);
  });

  it("a profile's mask in a top-level field is refused", async () => {
    const { status } = await call("PUT", "/", { apiKey: maskSecret(OR_KEY_A) });
    expect(status).toBe(400);
    expect(onDisk().apiKey).toBe(DEFAULT_KEY);
  });

  it("writes pi's own prompt-cache switch", async () => {
    await call("PUT", "/", { piDisablePromptCaching: false });
    expect(onDisk().piDisablePromptCaching).toBe(false);
    expect(onDisk().disablePromptCaching).toBe(true);
  });
});

describe("validation", () => {
  it("refuses a field outside the provider's list (binary, CODEX_HOME, sandbox are global)", async () => {
    for (const fields of [{ codexHome: "/tmp/x" }, { codexPathOverride: "/bin/sh" }, { codexSandboxMode: "danger-full-access" }, { apiKey: "x" }]) {
      const { status } = await call("PUT", `/profiles/codex/${(await call("POST", "/profiles/codex", { name: `c${Math.random()}` })).body.id}`, { fields });
      expect(status).toBe(400);
    }
  });

  it("refuses a key with a line break without echoing it", async () => {
    const { status, text } = await call("PUT", "/profiles/openrouter/prof_or", { fields: { openRouterApiKey: "sk-or-new\nX-Evil: 1" } });
    expect(status).toBe(400);
    expect(text).not.toContain("sk-or-new");
    expect(text).not.toContain("X-Evil");
    expect(profile("openrouter", "prof_or").fields.openRouterApiKey).toBe(OR_KEY_A);
  });

  it("refuses wrong types, unknown providers and unknown profiles", async () => {
    expect((await call("PUT", "/profiles/claude-code/prof_a", { fields: { disablePromptCaching: "yes" } })).status).toBe(400);
    expect((await call("PUT", "/profiles/codex/x", { fields: { codexAuthMode: "magic" } })).status).toBe(404);
    expect((await call("POST", "/profiles/openai", { name: "x" })).status).toBe(400);
    expect((await call("PUT", "/profiles/claude-code/prof_nope", { name: "x" })).status).toBe(404);
  });

  it("names are unique per provider, case-insensitively, and may not shadow Default", async () => {
    expect((await call("POST", "/profiles/claude-code", { name: "alpha" })).status).toBe(409);
    expect((await call("POST", "/profiles/claude-code", { name: "Default" })).status).toBe(409);
    expect((await call("POST", "/profiles/codex", { name: "Alpha" })).status).toBe(201);
    expect((await call("POST", "/profiles/claude-code", { name: " " })).status).toBe(400);
  });

  it("every write is session-only; an API key is refused", async () => {
    expect((await call("POST", "/profiles/claude-code", { name: "x" }, "apiKey")).status).toBe(403);
    expect((await call("PUT", "/profiles/claude-code/prof_a", { name: "x" }, "apiKey")).status).toBe(403);
    expect((await call("PUT", "/profiles/claude-code/active", { id: "prof_a" }, "apiKey")).status).toBe(403);
    expect((await call("DELETE", "/profiles/claude-code/prof_a", undefined, "apiKey")).status).toBe(403);
    expect(onDisk().apiProfiles["claude-code"]).toHaveLength(2);
  });

  it("an OpenRouter link must name none, active, default or an OpenRouter profile", async () => {
    expect((await call("PUT", "/profiles/claude-code/prof_a", { openRouterProfileId: "prof_or" })).status).toBe(200);
    expect(profile("claude-code", "prof_a").openRouterProfileId).toBe("prof_or");
    expect((await call("PUT", "/profiles/claude-code/prof_a", { openRouterProfileId: "prof_b" })).status).toBe(400);
    expect((await call("PUT", "/profiles/openrouter/prof_or", { openRouterProfileId: "none" })).status).toBe(400);
  });
});

describe("active, rename, delete and usage", () => {
  it("makes a profile active, and deleting the active one makes Default active", async () => {
    const set = await call("PUT", "/profiles/claude-code/active", { id: "prof_a" });
    expect(set.body.active["claude-code"]).toBe("prof_a");
    const del = await call("DELETE", "/profiles/claude-code/prof_a");
    expect(del.body.wasActive).toBe(true);
    expect(onDisk().activeApiProfiles).toBeUndefined();
    expect((await call("PUT", "/profiles/claude-code/active", { id: "prof_gone" })).status).toBe(404);
  });

  it("renames Default without changing its id, and frees the name again when cleared", async () => {
    const { body } = await call("PUT", "/profiles/claude-code/default-label", { label: "Regular" });
    expect(body.profiles["claude-code"][0]).toEqual({ id: "default", name: "Regular", contentPolicy: "open", usesOpenRouter: false });
    expect((await call("POST", "/profiles/claude-code", { name: "regular" })).status).toBe(409);
    await call("PUT", "/profiles/claude-code/default-label", { label: "" });
    expect(onDisk().defaultApiProfileLabels).toBeUndefined();
  });

  it("content policy: new profiles are contained; the policy and hand-off list are editable, validated and listed", async () => {
    const created = await call("POST", "/profiles/codex", { name: "Policy test" });
    expect(created.body).toMatchObject({ contentPolicy: "contained", allowedHandoffProfiles: [] });
    const id = created.body.id as string;
    const put = (body: object) => call("PUT", `/profiles/codex/${id}`, body);
    expect((await put({ contentPolicy: "open" })).body.contentPolicy).toBe("open");
    expect((await put({ contentPolicy: "leaky" })).status).toBe(400);
    const allowed = await put({
      allowedHandoffProfiles: [
        { provider: "claude-code", id: "prof_a" },
        { provider: "pi", id: "default" },
        { provider: "codex", id },
      ],
    });
    // The profile itself is implied, so it isn't stored.
    expect(allowed.body.allowedHandoffProfiles).toEqual([
      { provider: "claude-code", id: "prof_a" },
      { provider: "pi", id: "default" },
    ]);
    expect((await put({ allowedHandoffProfiles: [{ provider: "claude-code", id: "prof_gone" }] })).status).toBe(404);
    expect((await put({ allowedHandoffProfiles: [{ provider: "openrouter", id: "prof_or" }] })).status).toBe(400);
    expect((await put({ allowedHandoffProfiles: "prof_a" })).status).toBe(400);
    expect((await call("PUT", "/profiles/openrouter/prof_or", { contentPolicy: "open" })).status).toBe(400);
    const listed = (await call("GET", "/profiles")).body.profiles.codex.find((p: { id: string }) => p.id === id);
    expect(listed).toMatchObject({
      contentPolicy: "open",
      allowedHandoffProfiles: [
        { provider: "claude-code", id: "prof_a" },
        { provider: "pi", id: "default" },
      ],
    });
    // A duplicate keeps its source's policy.
    expect((await call("POST", "/profiles/codex", { name: "Policy copy", copyFrom: id })).body).toMatchObject({ contentPolicy: "open" });
    // Writes stay session-only.
    expect((await call("PUT", `/profiles/codex/${id}`, { contentPolicy: "contained" }, "apiKey")).status).toBeGreaterThanOrEqual(401);
  });

  it("counts the chats on a profile for the delete confirm", async () => {
    chatFileService.createChat(tmpRoot, "s-usage-1", JSON.stringify({ apiProfileId: "prof_a" }));
    chatFileService.createChat(tmpRoot, "s-usage-2", JSON.stringify({ apiProfileId: "prof_a", provider: "codex" }));
    chatFileService.createChat(tmpRoot, "s-usage-3", JSON.stringify({}));
    expect((await call("GET", "/profiles/claude-code/prof_a/usage")).body).toEqual({ chats: 1, linkedProfiles: 0 });
    await call("PUT", "/profiles/claude-code/prof_b", { openRouterProfileId: "prof_or" });
    expect((await call("GET", "/profiles/openrouter/prof_or/usage")).body).toEqual({ chats: 0, linkedProfiles: 1 });
  });
});

describe("OpenRouter request parameters", () => {
  const PARAMS = { "*": { provider: { zdr: true } }, "anthropic/claude-sonnet-4.6": { provider: { order: ["anthropic"] } } };

  it("PUT /api/agent-settings validates, stores and returns each field, and clears with null", async () => {
    const saved = await call("PUT", "/", {
      claudeCodeOpenRouterRequestParams: PARAMS,
      piOpenRouterRequestParams: PARAMS,
      openRouterRequestParams: { " *": { zdr: true } },
    });
    expect(saved.status).toBe(200);
    expect(onDisk()).toMatchObject({
      claudeCodeOpenRouterRequestParams: PARAMS,
      piOpenRouterRequestParams: PARAMS,
      openRouterRequestParams: { "*": { zdr: true } },
    });
    expect((await call("GET", "/")).body.claudeCodeOpenRouterRequestParams).toEqual(PARAMS);
    // Untouched by a save that omits it.
    await call("PUT", "/", { model: "opus" });
    expect(onDisk().piOpenRouterRequestParams).toEqual(PARAMS);
    await call("PUT", "/", { piOpenRouterRequestParams: null, openRouterRequestParams: "" });
    expect(onDisk()).not.toHaveProperty("piOpenRouterRequestParams");
    expect(onDisk()).not.toHaveProperty("openRouterRequestParams");
  });

  it("PUT /api/agent-settings refuses an invalid value with nothing written, naming the path and never the value", async () => {
    const before = onDisk();
    // JSON text is refused too: a value is an object, never parsed from a string.
    for (const bad of [
      { "*": { messages: "SECRET-VALUE-1" } },
      { "*": ["SECRET-VALUE-1"] },
      '{"*": {"provider": {"zdr": "SECRET-VALUE-1"}}}',
      "[]",
      ["SECRET-VALUE-1"],
    ]) {
      const res = await call("PUT", "/", { openRouterRequestParams: bad, model: "changed" });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/^openRouterRequestParams: /);
      expect(res.text).not.toContain("SECRET-VALUE-1");
    }
    expect(onDisk()).toEqual(before);
  });

  it("a profile's fields take their own value through the profile PUT, validated the same way, and clear with null", async () => {
    const ok = await call("PUT", "/profiles/claude-code/prof_a", { fields: { claudeCodeOpenRouterRequestParams: PARAMS } });
    expect(ok.status).toBe(200);
    expect(profile("claude-code", "prof_a").fields.claudeCodeOpenRouterRequestParams).toEqual(PARAMS);
    // Default's own value is untouched by the profile write.
    expect(onDisk()).not.toHaveProperty("claudeCodeOpenRouterRequestParams");

    const bad = await call("PUT", "/profiles/claude-code/prof_a", { fields: { claudeCodeOpenRouterRequestParams: { "*": { max_tokens: 1 } } } });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/claudeCodeOpenRouterRequestParams: \["\*"\]\.max_tokens is set by Callboard/);
    expect(profile("claude-code", "prof_a").fields.claudeCodeOpenRouterRequestParams).toEqual(PARAMS);

    // A field of another provider is not a field of this profile.
    expect((await call("PUT", "/profiles/claude-code/prof_a", { fields: { piOpenRouterRequestParams: PARAMS } })).status).toBe(400);

    await call("PUT", "/profiles/claude-code/prof_a", { fields: { claudeCodeOpenRouterRequestParams: null } });
    expect(profile("claude-code", "prof_a").fields).not.toHaveProperty("claudeCodeOpenRouterRequestParams");
  });

  it("a duplicate of Default gets its own copy of the parameters", async () => {
    await call("PUT", "/", { openRouterRequestParams: PARAMS });
    const created = await call("POST", "/profiles/openrouter", { name: "Copy", copyFrom: "default" });
    expect(created.status).toBe(201);
    expect(profile("openrouter", created.body.id).fields.openRouterRequestParams).toEqual(PARAMS);
  });
});
