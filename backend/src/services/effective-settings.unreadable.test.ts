/**
 * A settings file that exists but cannot be read fails closed. The store falls
 * back to `{ proxyMode: "local" }`, which for anything sent to a model provider
 * means no endpoint and no key: the ambient env or the subscription login.
 * Real modules and a real settings file in a temp data dir. Nothing is mocked
 * but the reviewer and the title generator, whose calls are what is checked.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DefaultPermissions } from "shared/types/index.js";

const root = mkdtempSync(join(tmpdir(), "callboard-unreadable-settings-"));
const DATA = join(root, "data");
process.env.CALLBOARD_DATA_DIR = DATA;
const SETTINGS = join(DATA, "agent-settings.json");

const { resolveEffectiveSettings, SettingsUnreadableError } = await import("./effective-settings.js");
const { getAgentSettings, readAgentSettings } = await import("./agent-settings.js");
const { buildCanUseTool, generateTitleInBackground, getPendingRequest, liveApiSettingsResolver, respondToPermission, sendMessage } =
  await import("./claude.js");
const { ToolPermissionPolicy } = await import("../agents/permissions/ToolPermissionPolicy.js");
const { chatFileService } = await import("./chat-file-service.js");

const GOOD = JSON.stringify({ proxyMode: "local", apiKey: "sk-good", apiBaseUrl: "https://good.example" });
const writeGarbage = () => writeFileSync(SETTINGS, "{ this is not json");

/** chmod 000 only makes a file unreadable to a non-root user. */
function canMakeUnreadable(): boolean {
  writeFileSync(SETTINGS, GOOD);
  chmodSync(SETTINGS, 0o000);
  try {
    readFileSync(SETTINGS);
    return false;
  } catch {
    return true;
  } finally {
    chmodSync(SETTINGS, 0o600);
  }
}

beforeEach(() => {
  // getAgentSettings creates the data dir on first read.
  getAgentSettings();
  writeFileSync(SETTINGS, GOOD);
});

afterEach(() => {
  try {
    chmodSync(SETTINGS, 0o600);
  } catch {
    /* removed by the test */
  }
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("resolveEffectiveSettings — unreadable settings file", () => {
  it("resolves normally from a readable file, and from no file at all", () => {
    expect(resolveEffectiveSettings({ kind: "chat", provider: undefined, meta: {} }).apiKey).toBe("sk-good");
    rmSync(SETTINGS);
    expect(resolveEffectiveSettings({ kind: "new-chat", provider: undefined }).proxyMode).toBe("local");
  });

  it.each([
    ["chat", { kind: "chat", provider: undefined, meta: {} }],
    ["new-chat", { kind: "new-chat", provider: "codex" }],
    ["background (default)", { kind: "background" }],
    ["background, refuse", { kind: "background", ifUnreadable: "refuse" }],
  ] as const)("refuses the %s scope on a file of garbage", (_label, scope) => {
    writeGarbage();
    expect(() => resolveEffectiveSettings(scope)).toThrow(SettingsUnreadableError);
    expect(() => resolveEffectiveSettings(scope)).toThrow(/agent-settings\.json.*could not be read.*nothing was sent/);
  });

  it("lets a background caller that sends no content run on the defaults", () => {
    writeGarbage();
    expect(resolveEffectiveSettings({ kind: "background", ifUnreadable: "defaults" })).toEqual({ proxyMode: "local" });
  });

  it("refuses a chmod-000 file too (when the test user can be locked out)", (ctx) => {
    if (!canMakeUnreadable()) return ctx.skip();
    chmodSync(SETTINGS, 0o000);
    expect(() => resolveEffectiveSettings({ kind: "chat", provider: undefined, meta: {} })).toThrow(SettingsUnreadableError);
  });
});

describe("readAgentSettings — what counts as absent", () => {
  it("only a missing path is absent (defaults, not refused)", () => {
    rmSync(SETTINGS);
    expect(readAgentSettings().state).toBe("absent");
    expect(() => resolveEffectiveSettings({ kind: "chat", provider: undefined, meta: {} })).not.toThrow();
  });

  it("a symlink whose target is missing (an unmounted synced folder) is unreadable, and refused", () => {
    rmSync(SETTINGS);
    symlinkSync(join(root, "not-mounted", "agent-settings.json"), SETTINGS);
    try {
      expect(readAgentSettings()).toMatchObject({ state: "unreadable", danglingLink: true });
      expect(() => resolveEffectiveSettings({ kind: "chat", provider: undefined, meta: {} })).toThrow(SettingsUnreadableError);
      expect(() => resolveEffectiveSettings({ kind: "new-chat", provider: undefined })).toThrow(SettingsUnreadableError);
    } finally {
      rmSync(SETTINGS);
    }
  });

  it("a data dir that cannot be searched is unreadable, not absent (when the test user can be locked out)", (ctx) => {
    if (process.getuid?.() === 0) return ctx.skip();
    chmodSync(DATA, 0o600);
    try {
      const read = readAgentSettings();
      expect(read.state).toBe("unreadable");
      expect(read.error).toMatch(/EACCES|permission/i);
      expect(() => resolveEffectiveSettings({ kind: "chat", provider: undefined, meta: {} })).toThrow(SettingsUnreadableError);
    } finally {
      chmodSync(DATA, 0o700);
    }
  });
});

describe("sendMessage — unreadable settings file", () => {
  it("refuses to start a new chat's turn", async () => {
    writeGarbage();
    await expect(sendMessage({ folder: root, prompt: "hello" })).rejects.toThrow(SettingsUnreadableError);
  });

  it("refuses to resume an existing chat", async () => {
    chatFileService.upsertChat("unreadable-resume", root, "unreadable-resume-session", { metadata: JSON.stringify({}) });
    writeGarbage();
    await expect(sendMessage({ chatId: "unreadable-resume", prompt: "hello" })).rejects.toThrow(SettingsUnreadableError);
  });
});

const FULL_ASK: DefaultPermissions = {
  fileRead: "ask",
  fileWrite: "ask",
  codeExecution: "ask",
  webAccess: "ask",
  browserControl: "deny",
  computerControl: "deny",
  sandboxControl: "deny",
};

describe("permission review — unreadable settings file", () => {
  it("escalates to a person without running the reviewer", async () => {
    const trackingId = `unreadable-review-${Math.random().toString(36).slice(2)}`;
    const reviewer = vi.fn(async () => ({ verdict: "approve" as const, reason: "routine", source: "model" as const }));
    const canUseTool = buildCanUseTool(
      new EventEmitter(),
      new ToolPermissionPolicy(
        () => "codeExecution",
        () => FULL_ASK,
      ),
      () => trackingId,
      undefined,
      {
        getSettings: () => ({ modelReview: true, parentAnswers: false }),
        getParentChatId: () => undefined,
        getApiSettings: liveApiSettingsResolver(undefined, () => ({ modelReview: true })),
        cwd: root,
        reviewer,
      },
    );
    writeGarbage();
    const result = canUseTool("Bash", { command: "npm test" }, { signal: new AbortController().signal });
    await new Promise((r) => setTimeout(r, 0));
    expect(reviewer).not.toHaveBeenCalled();
    expect(getPendingRequest(trackingId)?.eventData).toMatchObject({ reviewerVerdict: "escalate" });
    respondToPermission(trackingId, false);
    await expect(result).resolves.toMatchObject({ behavior: "deny" });
  });
});

describe("title generation — unreadable settings file", () => {
  it("a resolver that throws neither escapes the caller nor calls the generator", async () => {
    writeGarbage();
    const generate = vi.fn(async (_source: string, _settings: unknown) => "a title" as string | null);
    const save = vi.fn();
    const resolve = liveApiSettingsResolver(undefined, () => ({}));
    let promise: Promise<string | null> | undefined;
    expect(() => {
      promise = generateTitleInBackground("hello", resolve, save, generate);
    }).not.toThrow();
    await expect(promise).resolves.toBeNull();
    expect(generate).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it("saves the title when the settings resolve", async () => {
    const generate = vi.fn(async (_source: string, _settings: unknown) => "a title" as string | null);
    const save = vi.fn();
    await expect(
      generateTitleInBackground(
        "hello",
        liveApiSettingsResolver(undefined, () => ({})),
        save,
        generate,
      ),
    ).resolves.toBe("a title");
    expect(generate.mock.calls[0][1]).toMatchObject({ apiKey: "sk-good" });
    expect(save).toHaveBeenCalledWith("a title");
  });
});
