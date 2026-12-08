/**
 * The permission reviewer runs on the chat's settings as they are at review
 * time, not as they were when the run started: a run can last hours, and a
 * key rotated or utility routing turned off meanwhile must apply to the next
 * review (as it did when the reviewer read the settings file itself).
 */
import { EventEmitter } from "events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSettings, DefaultPermissions } from "shared/types/index.js";

let stored: AgentSettings = { proxyMode: "local" };
vi.mock("./agent-settings.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-settings.js")>()),
  getAgentSettings: () => stored,
}));

const { buildCanUseTool, getPendingRequest, liveApiSettingsResolver, respondToPermission } = await import("./claude.js");
const { ToolPermissionPolicy } = await import("../agents/permissions/ToolPermissionPolicy.js");
type Hooks = import("./claude.js").PermissionReviewHooks;
type ReviewOptions = import("./permission-review.js").ReviewOptions;

const FULL_ASK: DefaultPermissions = {
  fileRead: "ask",
  fileWrite: "ask",
  codeExecution: "ask",
  webAccess: "ask",
  browserControl: "deny",
  computerControl: "deny",
  sandboxControl: "deny",
};

function canUseToolWith(getApiSettings: Hooks["getApiSettings"]) {
  const trackingId = `live-${Math.random().toString(36).slice(2)}`;
  const reviewer = vi.fn(async (_req: unknown, _opts: ReviewOptions) => ({ verdict: "approve" as const, reason: "routine", source: "model" as const }));
  const hooks: Hooks = {
    getSettings: () => ({ modelReview: true, parentAnswers: false }),
    getParentChatId: () => undefined,
    getApiSettings,
    cwd: "/repo",
    reviewer,
  };
  const canUseTool = buildCanUseTool(
    new EventEmitter(),
    new ToolPermissionPolicy(
      () => "codeExecution",
      () => FULL_ASK,
    ),
    () => trackingId,
    undefined,
    hooks,
  );
  const call = () => canUseTool("Bash", { command: "npm test" }, { signal: new AbortController().signal });
  return { reviewer, call, trackingId };
}

describe("permission review — live API settings", () => {
  beforeEach(() => {
    stored = { proxyMode: "local", apiKey: "sk-old", apiBaseUrl: "https://old.example" };
  });

  it("a settings change mid-run reaches the next review", async () => {
    const meta = { modelReview: true };
    const { reviewer, call } = canUseToolWith(liveApiSettingsResolver(undefined, () => meta));

    await expect(call()).resolves.toMatchObject({ behavior: "allow" });
    expect(reviewer.mock.calls[0][1].settings).toMatchObject({ apiKey: "sk-old", apiBaseUrl: "https://old.example" });

    stored = { proxyMode: "local", apiKey: "sk-new", apiBaseUrl: "https://new.example" };
    await expect(call()).resolves.toMatchObject({ behavior: "allow" });
    expect(reviewer.mock.calls[1][1].settings).toMatchObject({ apiKey: "sk-new", apiBaseUrl: "https://new.example" });
  });

  it("reads the chat's live metadata on every resolve", () => {
    const readMeta = vi.fn(() => ({}));
    const resolve = liveApiSettingsResolver("codex", readMeta);
    resolve();
    resolve();
    expect(readMeta).toHaveBeenCalledTimes(2);
  });

  it("settings that cannot be resolved escalate to a person without running the reviewer", async () => {
    const { reviewer, call, trackingId } = canUseToolWith(() => {
      throw new Error("unreadable");
    });
    const result = call();
    await new Promise((r) => setTimeout(r, 0));
    expect(reviewer).not.toHaveBeenCalled();
    expect(getPendingRequest(trackingId)?.eventData).toMatchObject({ reviewerVerdict: "escalate" });
    respondToPermission(trackingId, false);
    await expect(result).resolves.toMatchObject({ behavior: "deny" });
  });
});
