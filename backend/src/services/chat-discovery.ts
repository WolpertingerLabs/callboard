import { getSessionProviders } from "../agents/factory.js";
import type { SessionProvider, DiscoveredSession } from "../agents/ports/SessionProvider.js";
import { isIgnoredProjectFolder } from "../utils/paths.js";
import { createYielder } from "../utils/discovery-scan.js";

export type OwnedSession = DiscoveredSession & { providerKind: string };
/**
 * No hit cap. An adapter that stops advancing is explicitly incomplete.
 *
 * Providers are walked concurrently; each one's walk is async and shared by
 * concurrent callers (see `utils/discovery-scan.ts`), so this never holds the
 * event loop for the corpus.
 */
export async function discoverChatCorpus(providers: readonly SessionProvider[] = getSessionProviders()) {
  const perProvider = await Promise.all(providers.map((provider) => drainProvider(provider)));
  const sessions = perProvider.flatMap((p) => p.sessions);
  const warnings = perProvider.flatMap((p) => p.warnings);
  sessions.sort(
    (a, b) =>
      b.updatedAt.getTime() - a.updatedAt.getTime() ||
      a.sessionId.localeCompare(b.sessionId) ||
      a.providerKind.localeCompare(b.providerKind) ||
      a.filePath.localeCompare(b.filePath),
  );
  return { sessions, warnings };
}

async function drainProvider(provider: SessionProvider): Promise<{ sessions: OwnedSession[]; warnings: string[] }> {
  const sessions: OwnedSession[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();
  /** One ignore verdict per folder, not per session: a full drain is every transcript. */
  const ignoredFolders = new Map<string, boolean>();
  const maybeYield = createYielder();
  let offset = 0;
  try {
    for (;;) {
      // Built-in providers scan/sort before slicing. Request the complete
      // snapshot once, rather than rewalking it for every thousand rows.
      // Still drain adapters that impose their own page size, with stall checks.
      const page = await provider.discoverSessions({ limit: Number.MAX_SAFE_INTEGER, offset });
      if (page.partial || provider.discoveryIncomplete) warnings.push(`${provider.kind}: discovery coverage incomplete`);
      if (page.warnings) warnings.push(...page.warnings.map((w) => `${provider.kind}: ${w}`));
      let added = 0;
      for (const s of page.sessions) {
        const pause = maybeYield();
        if (pause) await pause;
        const key = JSON.stringify([s.sessionId, s.filePath]);
        if (seen.has(key)) continue;
        seen.add(key);
        added++;
        if (!s.folder) {
          warnings.push(`${provider.kind}: working directory unavailable for ${s.sessionId}`);
          continue;
        }
        let ignored = ignoredFolders.get(s.folder);
        if (ignored === undefined) ignoredFolders.set(s.folder, (ignored = isIgnoredProjectFolder(s.folder)));
        if (!ignored) sessions.push({ ...s, providerKind: provider.kind });
      }
      offset += page.sessions.length;
      if (offset >= page.total) break;
      if (!added) {
        warnings.push(`${provider.kind}: discovery stopped before reported total`);
        break;
      }
    }
  } catch (error) {
    warnings.push(`${provider.kind}: discovery failed: ${String(error)}`);
  }
  return { sessions, warnings };
}
