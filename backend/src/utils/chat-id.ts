/**
 * Whether `id` is a plain chat (or session) id: a UUID or similar
 * word-character token. Chat ids end up in file names under the data dir, and
 * Express hands routes percent-decoded values (`..%2Fvictim` arrives as
 * `../victim`), so anything else is refused before any lookup touches the disk.
 */
export function isPlainChatId(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id);
}
