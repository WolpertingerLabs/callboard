/**
 * Marks the settings object `readAgentSettings()` hands back when the settings
 * file exists but could not be read (unparseable, permission denied, a torn
 * in-place write). That object is `{ proxyMode: "local" }`: harmless for the
 * global readers, which treat it as "defaults", but for anything sending
 * content to a model provider it means "no endpoint, no key, no routing" —
 * the ambient process env or the subscription login, which is exactly where a
 * chat whose settings say otherwise must not go.
 *
 * The mark rides on the object's identity, so `resolveEffectiveSettings` can
 * tell this read failed without reading the file a second time (and racing a
 * write in between). A leaf module, so the settings store need not import the
 * settings door (see `settings-access.test.ts`).
 */
const unreadable = new WeakMap<object, string>();

/** Called by the settings store on the fallback object of a failed read. */
export function markUnreadableSettings<T extends object>(settings: T, error: string): T {
  unreadable.set(settings, error);
  return settings;
}

/** The read error behind `settings`, if it is the fallback of a failed read. */
export function unreadableSettingsError(settings: object): string | undefined {
  return unreadable.get(settings);
}

/**
 * The settings file exists but could not be read, so there is no telling which
 * endpoint and credentials this work should use, or what a save would
 * overwrite. Thrown rather than run on the ambient env, or saved over the
 * stored settings; nothing has been sent or written when it is.
 */
export class SettingsUnreadableError extends Error {
  readonly code = "SETTINGS_UNREADABLE";
  constructor(
    readonly readError: string,
    action: "send" | "save" = "send",
  ) {
    super(
      action === "save"
        ? `Callboard's settings file (agent-settings.json) could not be read (${readError}), so nothing was saved: saving now would replace every stored setting with defaults. Fix or restore the file, then retry.`
        : `Callboard's settings file (agent-settings.json) could not be read (${readError}), so nothing was sent to a model provider. Fix or restore the file, then retry.`,
    );
    this.name = "SettingsUnreadableError";
  }
}

/**
 * Why the settings file could not be read, safe to store, log and show. V8's
 * `JSON.parse` errors can quote the input: `Unexpected token '}', ..."6789","x":}"
 * is not valid JSON` carries the tail of whatever precedes the bad token (a
 * key, typically), and the token itself is an input character. That message
 * goes to the Settings page, 503 bodies and an agent's MCP tool result (which
 * is sent to a provider), so a parse error keeps only its structure: where, and
 * a fixed description. Never a character of the file. Other errors (EACCES, a
 * dangling link) describe the path, not the contents, and pass through.
 */
export function describeSettingsReadError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (!(err instanceof SyntaxError)) return message;
  if (/^Unexpected end of JSON input/.test(message)) return "Invalid JSON: unexpected end of input";
  // The quoted-excerpt form names no position; its excerpt is the leak.
  if (/is not valid JSON$/.test(message)) return "Invalid JSON: unexpected token";
  const at = /\bat position (\d+)(?: \(line (\d+) column (\d+)\))?$/.exec(message);
  if (at) return `Invalid JSON at position ${at[1]}${at[2] ? ` (line ${at[2]} column ${at[3]})` : ""}`;
  return "Invalid JSON";
}
