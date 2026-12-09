/**
 * The Codex config probe shares in-flight work between identical concurrent
 * reads. Two chats on different API profiles must never share one: each probe
 * runs with its own profile's environment.
 */
import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { AgentSettings, ApiProfile } from "shared";

const spawned = vi.hoisted(() => [] as { env: Record<string, string | undefined> }[]);
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: (_command: string, _args: string[], opts: { env: Record<string, string | undefined> }) => {
    spawned.push({ env: opts.env });
    const child = Object.assign(new EventEmitter(), {
      stdin: Object.assign(new EventEmitter(), { write: () => true }),
      stdout: new EventEmitter(),
      kill: () => true,
    });
    // Answer nothing and exit soon: the probe resolves to an unknown route.
    setTimeout(() => child.emit("exit", 1, null), 20);
    return child;
  },
}));

const { resolveCodexExecutionRoute } = await import("./codex-execution-route.js");
const { resolveEffectiveSettings } = await import("./effective-settings.js");

const profile = (id: string, fields: ApiProfile["fields"]): ApiProfile => ({ id, name: id, fields, createdAt: "", updatedAt: "" });
const base: AgentSettings = {
  proxyMode: "local",
  codexAuthMode: "api-key",
  codexApiKey: "sk-openai-regular",
  apiProfiles: {
    codex: [
      profile("cx_a", { codexAuthMode: "api-key", codexApiKey: "sk-openai-a" }),
      profile("cx_b", { codexAuthMode: "api-key", codexApiKey: "sk-openai-b" }),
    ],
  },
};
const chatOn = (apiProfileId?: string) =>
  resolveEffectiveSettings({ kind: "chat", provider: "codex", meta: { provider: "codex", ...(apiProfileId && { apiProfileId }) } }, base);

describe("resolveCodexExecutionRoute and API profiles", () => {
  it("shares one in-flight probe between two reads on the same profile", async () => {
    spawned.length = 0;
    await Promise.all([resolveCodexExecutionRoute(chatOn("cx_a"), "/tmp"), resolveCodexExecutionRoute(chatOn("cx_a"), "/tmp")]);
    expect(spawned).toHaveLength(1);
  });

  it("never shares one between profiles, and each probe runs with its own profile's credentials", async () => {
    spawned.length = 0;
    await Promise.all([
      resolveCodexExecutionRoute(chatOn("cx_a"), "/tmp"),
      resolveCodexExecutionRoute(chatOn("cx_b"), "/tmp"),
      resolveCodexExecutionRoute(chatOn(), "/tmp"),
    ]);
    expect(spawned.map((s) => s.env.OPENAI_API_KEY).sort()).toEqual(["sk-openai-a", "sk-openai-b", "sk-openai-regular"]);
  });
});
