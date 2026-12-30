export type PermissionLevel = "allow" | "ask" | "deny";

export interface DefaultPermissions {
  fileRead: PermissionLevel;
  fileWrite: PermissionLevel;
  codeExecution: PermissionLevel;
  webAccess: PermissionLevel;
  /** Browser Use: drive the managed browser target. Independent of `webAccess`. */
  browserControl: PermissionLevel;
  /** Computer Use: drive the desktop target. */
  computerControl: PermissionLevel;
  /** Sandbox desktop: drive the desktop in a hardened container. Independent of every other axis. */
  sandboxControl: PermissionLevel;
}

const keys = ["fileRead", "fileWrite", "codeExecution", "webAccess", "browserControl", "computerControl", "sandboxControl"] as const;
const defaults: DefaultPermissions = {
  fileRead: "ask",
  fileWrite: "ask",
  codeExecution: "ask",
  webAccess: "ask",
  browserControl: "deny",
  computerControl: "deny",
  sandboxControl: "deny",
};

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function level(value: unknown): PermissionLevel {
  return value === "allow" || value === "ask" || value === "deny" ? value : "deny";
}

/** The most permissive of the given levels (`deny` for none) — e.g. "does any control axis accept enabling". */
export function mostPermissiveLevel(...levels: PermissionLevel[]): PermissionLevel {
  if (levels.includes("allow")) return "allow";
  if (levels.includes("ask")) return "ask";
  return "deny";
}

/** Legacy records keep the old four defaults; a missing control axis (`browserControl`,
 * `computerControl`, `sandboxControl`) never grants access — it reads as `deny`, with no
 * inheritance between them.
 * Explicit malformed values fail closed. Unknown/inherited keys are discarded.
 */
export function normalizePermissions(value: unknown): DefaultPermissions {
  const source = record(value);
  const result = { ...defaults };
  for (const key of keys) {
    if (Object.hasOwn(source, key)) result[key] = level(source[key]);
  }
  return result;
}

/**
 * A chat's effective permissions, from the `defaultPermissions` value stored in
 * its metadata: normalized, or `null` when it has none — which
 * `decidePermission` reads as "ask" on every axis and "deny" for browser,
 * computer and sandbox use.
 *
 * Every ceiling a chat inherits (a `start_chat_session` child, an aside, an
 * agent, cron, trigger or job run) is applied once, when the chat is created,
 * and stored here — nothing caps it later at run time. So this is the whole of
 * what a live session decides with (`getDefaultPermissions` in
 * backend/src/services/claude.ts), and `GET /api/chats/:id/permissions`
 * reports it through the same function.
 */
export function effectivePermissions(stored: unknown): DefaultPermissions | null {
  return stored ? normalizePermissions(stored) : null;
}

/**
 * The policy a chat decides with when its stored permissions cannot be read:
 * its record exists but is unreadable, its metadata does not parse, or its
 * `defaultPermissions` is not an object. Never the creation-time or initial
 * value, which may be allow-all.
 *
 * Ask on the four built-in axes, so a person decides each call; deny on every
 * axis for an `unattended` run (an automated run — agent, cron, trigger, job
 * step), which has nobody watching to ask. Browser, computer and sandbox use
 * are always denied.
 */
export function failClosedPermissions(unattended: boolean): DefaultPermissions {
  const level: PermissionLevel = unattended ? "deny" : "ask";
  return {
    fileRead: level,
    fileWrite: level,
    codeExecution: level,
    webAccess: level,
    browserControl: "deny",
    computerControl: "deny",
    sandboxControl: "deny",
  };
}

/** Partial updates preserve omitted axes, including existing browser/computer/sandbox-control denial.
 * This is a settings merge, not a child-grant operation or authority intersection.
 */
export function mergePermissions(current: unknown, patch: unknown): DefaultPermissions {
  const result = normalizePermissions(current);
  const source = record(patch);
  for (const key of keys) {
    if (Object.hasOwn(source, key)) result[key] = level(source[key]);
  }
  return result;
}

/**
 * Who else may answer a permission "ask" before (or alongside) the human.
 *
 * Deliberately NOT new `PermissionLevel` values: these do not change what a
 * category decides, only who handles a category that decides "ask". Stored
 * next to `defaultPermissions` in chat metadata (and creation options).
 *
 * The chain, for a call whose policy is "ask":
 *
 *   ask → [model review, if `modelReview`] → [parent, if `parentAnswers` and
 *         the chat has a parent] → human
 *
 * The parent step does not hide the prompt from the human: it is raised as
 * usual and the parent may answer it too — first answer wins.
 */
export interface PermissionReviewSettings {
  /** A one-shot reviewer model screens each ask; approve is final, deny is returned to the agent, escalate passes on. */
  modelReview: boolean;
  /** The parent Callboard chat may answer this chat's permission prompts (within its own permissions). */
  parentAnswers: boolean;
}

/** Only an explicit `true` turns either setting on — absent, malformed or legacy means off. */
export function normalizeReviewSettings(value: unknown): PermissionReviewSettings {
  const source = record(value);
  return { modelReview: source.modelReview === true, parentAnswers: source.parentAnswers === true };
}

/**
 * Who handles a child chat's questions (`AskUserQuestion`), chosen by the
 * parent that spawns it and stored in the child's metadata as
 * `questionRouting` (absent = `"user"`). Separate from `parentAnswers`, which
 * is about tool permissions. See backend/src/services/parent-questions.ts.
 *
 *  - `"user"` — the user is asked, as for any chat. The parent can see the
 *    question but not answer it. The default.
 *  - `"parent"` — the question is held for the parent, which answers it.
 *  - `"parent_decides"` — the question is held for the parent, which answers
 *    it or passes it to the user.
 *
 * Whatever the mode, the user can answer a held question too, and a parent
 * that cannot answer (gone, stopped, out of time) hands it to the user.
 */
export type QuestionRouting = "user" | "parent" | "parent_decides";

export const QUESTION_ROUTINGS: readonly QuestionRouting[] = ["user", "parent", "parent_decides"];

/** Anything but a known mode reads as `"user"`: an unknown value must never hold a question back from the user. */
export function normalizeQuestionRouting(value: unknown): QuestionRouting {
  return value === "parent" || value === "parent_decides" ? value : "user";
}
