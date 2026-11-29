import { createContext, useContext, useState, useEffect, useRef, type ReactNode } from "react";
import { observeServerBuild, INITIAL_BUILD_WATCH, MY_BUILD_ID, type BuildWatchState } from "../utils/buildIdentity";
import { pollSessions, type ActiveSessionInfo } from "../api";

export type { SessionType, ActiveSessionInfo, SummonInfo } from "../api";

interface SessionContextValue {
  /** Map of chatId → session info for all currently active sessions */
  activeSessions: Map<string, ActiveSessionInfo>;
  /**
   * Chat ids blocked on the human — a permission prompt, question, plan review
   * or open approval (`awaitingInput` on the poll). Empty against a daemon
   * that does not send it.
   */
  awaitingChatIds: Set<string>;
  /**
   * Chat ids with a chat waiting on the user somewhere below them in their
   * tree (`awaitingBelow` on the poll), whether or not the list shows that
   * chat. Empty against a daemon that does not send it.
   */
  awaitingBelowChatIds: Set<string>;
  /** Whether the connection to the server is healthy */
  connected: boolean;
  /** Incremented on chat_metadata_updated / user_summoned events — use as a dependency to trigger refetch */
  metadataVersion: number;
  /** Set of chatIds that currently have an active summon (for immediate visual feedback) */
  summonedChatIds: Set<string>;
  /**
   * The daemon's build id, once it has changed underneath this page load —
   * meaning this tab's JavaScript predates the daemon it is talking to. `null`
   * while the two are in step. See `utils/buildIdentity.ts` for the rules.
   */
  staleBuildId: string | null;
  /**
   * How many chats a Callboard restart cut off that still wait for the user's
   * Continue or Dismiss (`interruptedCount` on the poll). `null` until the
   * daemon has sent one, and always against a daemon that predates it, which
   * means "no information", not 0.
   */
  interruptedCount: number | null;
}

/** Exported for tests, which supply a value directly rather than standing up the poll. */
export const SessionContext = createContext<SessionContextValue>({
  activeSessions: new Map(),
  awaitingChatIds: new Set(),
  awaitingBelowChatIds: new Set(),
  connected: false,
  metadataVersion: 0,
  summonedChatIds: new Set(),
  staleBuildId: null,
  interruptedCount: null,
});

/**
 * Hook to access the full session context.
 */
export function useSessionContext(): SessionContextValue {
  return useContext(SessionContext);
}

/**
 * Convenience hook to check if a specific chat is currently active.
 * Returns the session info if active, or null if not.
 */
export function useIsSessionActive(chatId: string | undefined): ActiveSessionInfo | null {
  const { activeSessions } = useSessionContext();
  if (!chatId) return null;
  return activeSessions.get(chatId) ?? null;
}

/**
 * Hook to get the metadata version counter. Use as a dependency to trigger
 * refetch when chat metadata changes (status, summon, title) via polling.
 */
export function useMetadataVersion(): number {
  return useSessionContext().metadataVersion;
}

/**
 * Hook for the daemon build id this tab has fallen behind, or null.
 */
export function useStaleBuildId(): string | null {
  return useSessionContext().staleBuildId;
}

const POLL_INTERVAL_MS = 1_000;
const FAILURE_THRESHOLD = 3;

/**
 * The standalone artifact page (`/a/…`) shows no sessions, so there the poll
 * only has to carry the build id for `StaleBundleBanner`: once a minute, not
 * once a second — it may live for days as a phone home-screen tab. Read per
 * tick rather than at mount, since the provider sits outside the router.
 */
const QUIET_POLL_PATH = /^\/a\//;
const QUIET_POLL_INTERVAL_MS = 60_000;

/**
 * Provider that polls /api/sessions/poll every second and keeps an
 * in-memory map of all active chat sessions.
 *
 * The server returns version counters with each response. When versions
 * haven't changed, the response is tiny and no state updates occur
 * (zero re-renders). Full session/summon payloads are only included
 * when the corresponding version counter has changed.
 *
 * The daemon's build id rides the same request on the same terms — echoed back
 * in `b`, returned in `build` only when it differs — which is what lets this
 * provider notice that the server was upgraded under a tab that never
 * reloaded. It reports that as `staleBuildId` and does nothing else about it;
 * offering the reload is `StaleBundleBanner`'s job, and taking it is the
 * user's.
 */
export function SessionProvider({ children }: { children: ReactNode }) {
  const [sessions, setSessions] = useState<Map<string, ActiveSessionInfo>>(new Map());
  const [awaitingChatIds, setAwaitingChatIds] = useState<Set<string>>(new Set());
  const [awaitingBelowChatIds, setAwaitingBelowChatIds] = useState<Set<string>>(new Set());
  const [connected, setConnected] = useState(false);
  const [metadataVersion, setMetadataVersion] = useState(0);
  const [summonedChatIds, setSummonedChatIds] = useState<Set<string>>(new Set());
  // What `summonedChatIds` holds, readable from the poll without a state updater.
  const summonedRef = useRef<Set<string>>(summonedChatIds);
  const [staleBuildId, setStaleBuildId] = useState<string | null>(null);
  const [interruptedCount, setInterruptedCount] = useState<number | null>(null);

  // Track server versions and connection state in refs to avoid triggering re-renders on every poll
  const lastVersionRef = useRef<number | undefined>(undefined);
  const lastMetaVersionRef = useRef<number | undefined>(undefined);
  const buildWatchRef = useRef<BuildWatchState>(INITIAL_BUILD_WATCH);
  const consecutiveFailuresRef = useRef(0);
  const connectedRef = useRef(false);
  const pollRef = useRef<() => Promise<void>>();

  useEffect(() => {
    let mounted = true;

    let lastPollAt = 0;
    const poll = async () => {
      lastPollAt = Date.now();
      try {
        const params = new URLSearchParams();
        if (lastVersionRef.current !== undefined) params.set("v", String(lastVersionRef.current));
        if (lastMetaVersionRef.current !== undefined) params.set("mv", String(lastMetaVersionRef.current));
        // Echo the daemon build id we already hold, so it stays silent while we
        // agree and the steady-state response keeps its ~40 bytes.
        if (buildWatchRef.current.baseline !== undefined) params.set("b", buildWatchRef.current.baseline);

        const data = await pollSessions(params);
        if (!mounted) return;

        consecutiveFailuresRef.current = 0;
        if (!connectedRef.current) {
          connectedRef.current = true;
          setConnected(true);
        }

        // Build id — has the daemon moved out from under this bundle?
        // `MY_BUILD_ID` is passed rather than defaulted so a test can substitute
        // a real build id for the dev sentinel vitest would otherwise supply.
        const nextWatch = observeServerBuild(buildWatchRef.current, typeof data.build === "string" ? data.build : undefined, MY_BUILD_ID);
        if (nextWatch !== buildWatchRef.current) {
          buildWatchRef.current = nextWatch;
          setStaleBuildId((prev) => (prev === (nextWatch.staleBuildId ?? null) ? prev : (nextWatch.staleBuildId ?? null)));
        }

        // Sessions changed — rebuild the map
        if (data.sessions !== undefined && data.version !== lastVersionRef.current) {
          setSessions(new Map<string, ActiveSessionInfo>(Object.entries(data.sessions)));
          // Same version, same payload: replaced together so the two never disagree.
          setAwaitingChatIds(new Set(Array.isArray(data.awaitingInput) ? data.awaitingInput : []));
          setAwaitingBelowChatIds(new Set(Array.isArray(data.awaitingBelow) ? data.awaitingBelow : []));
          // Sent with `sessions`, under the same version. Absent (an older
          // daemon) reads as null — no banner — rather than as 0.
          const nextInterrupted = typeof data.interruptedCount === "number" ? data.interruptedCount : null;
          setInterruptedCount((prev) => (prev === nextInterrupted ? prev : nextInterrupted));
        }
        lastVersionRef.current = data.version;

        // Metadata changed — bump local counter and diff summons
        if (data.metadataVersion !== lastMetaVersionRef.current) {
          lastMetaVersionRef.current = data.metadataVersion;
          setMetadataVersion((v) => v + 1);

          if (data.activeSummons) {
            const serverSummons = data.activeSummons;
            const prev = summonedRef.current;
            const ids = Object.keys(serverSummons);

            // Fire browser notifications for newly-appeared summons — here, not
            // inside a state updater, which React may run twice.
            for (const chatId of ids) {
              if (!prev.has(chatId)) {
                const summon = serverSummons[chatId];
                if (summon?.urgency === "urgent" && typeof Notification !== "undefined" && Notification.permission === "granted") {
                  new Notification("Agent needs your attention", {
                    body: summon.message,
                    tag: `summon-${chatId}`,
                  });
                }
              }
            }

            // A new Set only when membership changed, so consumers don't re-render for nothing.
            if (ids.length !== prev.size || ids.some((chatId) => !prev.has(chatId))) {
              const next = new Set(ids);
              summonedRef.current = next;
              setSummonedChatIds(next);
            }
          }
        }
      } catch {
        if (!mounted) return;
        // A failed poll is usually the daemon going down — a restart, a crash.
        // The new process counts its versions from 0 again, so the version
        // this tab holds can collide with the new daemon's and the reply would
        // say "nothing changed" over a different registry (and a fresh
        // `interruptedCount`, which matters most right after a restart). Ask
        // without one next time: a single full payload after any failure.
        lastVersionRef.current = undefined;
        lastMetaVersionRef.current = undefined;
        consecutiveFailuresRef.current++;
        if (consecutiveFailuresRef.current >= FAILURE_THRESHOLD && connectedRef.current) {
          connectedRef.current = false;
          setConnected(false);
        }
      }
    };

    pollRef.current = poll;

    // Immediate first poll, then every POLL_INTERVAL_MS
    poll();
    const interval = setInterval(() => {
      if (QUIET_POLL_PATH.test(window.location.pathname) && Date.now() - lastPollAt < QUIET_POLL_INTERVAL_MS) return;
      poll();
    }, POLL_INTERVAL_MS);

    // On tab resume (or network restore while visible), force an immediate
    // full poll so downstream consumers get accurate session state without
    // waiting up to POLL_INTERVAL_MS. Resetting version refs ensures the
    // server returns full payloads instead of "nothing changed" responses —
    // the browser may have missed version bumps while the tab was suspended.
    //
    // `buildWatchRef` is pointedly *not* reset here. A hidden tab is precisely
    // when a daemon gets restarted — close the laptop, `npm i -g`, open it
    // again — and dropping the baseline would make the daemon's new id look
    // like a first observation and get seeded in silence. The one signal worth
    // keeping across a suspend is the one this would throw away.
    const handleResume = () => {
      if (document.visibilityState === "visible") {
        lastVersionRef.current = undefined;
        lastMetaVersionRef.current = undefined;
        pollRef.current?.();
      }
    };

    document.addEventListener("visibilitychange", handleResume);
    window.addEventListener("online", handleResume);

    return () => {
      mounted = false;
      clearInterval(interval);
      document.removeEventListener("visibilitychange", handleResume);
      window.removeEventListener("online", handleResume);
    };
  }, []);

  return (
    <SessionContext.Provider
      value={{ activeSessions: sessions, awaitingChatIds, awaitingBelowChatIds, connected, metadataVersion, summonedChatIds, staleBuildId, interruptedCount }}
    >
      {children}
    </SessionContext.Provider>
  );
}
