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
