/**
 * 1Password admin API, mounted on the `/api/admin` router (behind
 * `requireAuth` in server.ts) by createAdminRouter.
 *
 *   GET    /1password           state of the token, lookups and references
 *   PUT    /1password/token     { token }  save it and use it at once
 *   DELETE /1password/token     forget it and every value read with it
 *   POST   /1password/refresh   look every reference up again
 *
 * Each answers with the GET shape. None of this is a tool: any authenticated
 * caller can call any toolHandlers entry by name.
 *
 * SECURITY (checked by onepassword.server.test.ts):
 *   - The token is write-only: kept in .env and in the resolver, never put in
 *     process.env, and in no response, log line or error.
 *   - No response carries a value read from 1Password.
 *   - POST needs a JSON content type, so that a page on another port of this
 *     host (same-site, so it gets the cookie) can't send it without a
 *     preflight, which this daemon never answers. PUT and DELETE always need one.
 */
import express from 'express';

import { updateEnvFile } from '../auth/env-writer.js';
import { ConfigFileError, referenceUses, type RemoteServerConfig } from '../shared/config.js';
import { loadEnvFile } from '../shared/env-utils.js';
import type { AdminOnePassword, AdminOnePasswordUse } from './admin-types.js';
import {
  REFRESH_BUDGET,
  TOTAL_BUDGET,
  type OnePasswordResolver,
  PAUSE_CODES,
  type RefreshRefusal,
} from './onepassword/resolver.js';
import { FAILURE_TEXT, type FailureCode } from './onepassword/state.js';

const TOKEN_KEY = 'OP_SERVICE_ACCOUNT_TOKEN';
/** `ops_` and base64. A real one is around 1,000 characters. */
const TOKEN = /^ops_[A-Za-z0-9+/=_.~-]{1,10000}$/;

export interface AdminOnePasswordDeps {
  loadConfig: () => RemoteServerConfig;
  /** Absent when the app was created without 1Password support. */
  onePassword?: OnePasswordResolver;
  /** See CreateAppOptions.onePasswordTokenOutside. */
  onePasswordTokenOutside?: () => boolean;
  audit?: (action: string, details?: Record<string, unknown>) => void;
}

/** Whether the daemon's .env file has the token. Throws if it can't be read. */
const inEnvFile = (): boolean => TOKEN_KEY in loadEnvFile();

/** What the operator can do about it, where the cause alone doesn't say. */
const ADVICE: Partial<Record<FailureCode, string>> = {
  no_token: 'Set a service account token.',
  invalid_token: 'Set a service account token.',
  auth_failed: 'It may have been revoked or have expired. Set a new one.',
  unreachable: 'It is tried again automatically.',
  timeout: 'It is tried again automatically.',
  sdk_unavailable: 'Reinstall drawlatch without --omit=optional.',
  not_found: "Check the reference, and the service account's access to its vault.",
  too_many_references: 'Remove some.',
  state_unwritable: 'Check the permissions of the data directory.',
};
const DASHBOARD_TEXT: Partial<Record<FailureCode, string>> = {
  no_token: 'No 1Password token is set',
  invalid_token: 'The 1Password token is not a service account token',
  spaced_out:
    'Several lookups were made in the last few minutes, so this one waits a little. ' +
    'Refresh now skips the wait',
  budget_paused: "Held back by Drawlatch's own daily limit on 1Password requests",
};

function reasonFor(code: FailureCode | undefined): string {
  const text = DASHBOARD_TEXT[code ?? 'unknown'] ?? FAILURE_TEXT[code ?? 'unknown'];
  const advice = code && ADVICE[code];
  return `${text[0].toUpperCase()}${text.slice(1)}.${advice ? ` ${advice}` : ''}`;
}

/** Added to the config by hand while the daemon runs. */
const UNREAD = 'Read when its caller connects, or with Refresh now.';

const REFUSED: Record<RefreshRefusal, string> = {
  no_token: 'No usable 1Password token is set.',
  no_references: 'No secret uses a 1Password reference.',
  cooldown: 'References were refreshed less than a minute ago. Try again in a minute.',
  rate_limited:
    '1Password limited the number of requests. Drawlatch is waiting before asking again.',
  budget: "Drawlatch's own daily limit on 1Password requests is used up for now.",
  too_many_references: 'There are too many references for the daily request limit (165 at most).',
};

export function mountAdminOnePassword(router: express.Router, deps: AdminOnePasswordDeps): void {
  const noStore: express.RequestHandler = (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  };

  const view = (resolver: OnePasswordResolver): AdminOnePassword => {
    const uses = referenceUses(deps.loadConfig());
    let saved = false;
    try {
      saved = inEnvFile();
    } catch {
      // Unreadable: then the next start won't get it from there either.
    }
    const { token, references, spent, earlierTokenInUse, ...status } = resolver.status();
    const byRef = new Map<string, AdminOnePasswordUse[]>();
    const malformed: AdminOnePasswordUse[] = [];
    for (const { ref, ...use } of uses) {
      if (ref === null) malformed.push(use);
      else byRef.set(ref, [...(byRef.get(ref) ?? []), use]);
    }
    return {
      token: {
        state: token,
        inEnvFile: saved,
        outside: deps.onePasswordTokenOutside?.() === true,
      },
      ...status,
      budget: { spent, refreshLimit: REFRESH_BUDGET, limit: TOTAL_BUDGET },
      references: [...byRef].map(([ref, users]) => {
        const record = references.get(ref);
        if (!record) {
          const reason = resolver.knows(ref) ? {} : { reason: UNREAD };
          return { ref, state: 'waiting', ...reason, uses: users };
        }
        const { state, code, ...times } = record;
        return {
          ref,
          state,
          ...(state !== 'ok' && { reason: reasonFor(code) }),
          ...times,
          ...(state === 'failed' &&
            code &&
            PAUSE_CODES.has(code) &&
            status.pause?.until !== undefined && { retryAt: status.pause.until }),
          uses: users,
        };
      }),
      ...(earlierTokenInUse && { earlierTokenInUse: true }),
      malformed,
    };
  };

  /** Run a handler with the resolver, and answer with the view. */
  const route =
    (
      act: (resolver: OnePasswordResolver, req: express.Request, res: express.Response) => boolean,
    ) =>
    (req: express.Request, res: express.Response): void => {
      if (!deps.onePassword) {
        res.status(503).json({ error: '1Password support is not running in this daemon.' });
        return;
      }
      if (!act(deps.onePassword, req, res)) return;
      try {
        res.json(view(deps.onePassword));
      } catch (err) {
        const why = err instanceof ConfigFileError ? err.message : 'the config is invalid';
        const start = req.method === 'GET' ? 'Drawlatch' : 'That was done, but Drawlatch';
        res.status(500).json({
          error: `${start} can't list the 1Password references: ${why}`,
        });
      }
    };

  router.get(
    '/1password',
    noStore,
    route(() => true),
  );

  router.put(
    '/1password/token',
    noStore,
    route((resolver, req, res) => {
      const { token } = (req.body ?? {}) as { token?: unknown };
      const text = typeof token === 'string' ? token.trim() : '';
      if (!TOKEN.test(text)) {
        res.status(400).json({
          error:
            'That is not a 1Password service account token. One starts with ops_ and has no ' +
            'spaces or quotes. Nothing was changed.',
        });
        return false;
      }
      try {
        updateEnvFile({ [TOKEN_KEY]: text });
      } catch {
        // The writer's message names the key at most, but isn't needed.
        res.status(500).json({ error: "Couldn't write the .env file. Nothing was changed." });
        return false;
      }
      resolver.setToken(text);
      deps.audit?.('onepassword_token_set');
      return true;
    }),
  );

  router.delete(
    '/1password/token',
    noStore,
    route((resolver, _req, res) => {
      // First: whatever becomes of the file, nothing uses it from here on.
      resolver.setToken(undefined);
      deps.audit?.('onepassword_token_remove');
      try {
        if (inEnvFile()) updateEnvFile({}, [TOKEN_KEY]);
      } catch {
        res.status(500).json({
          error:
            'The token and its values are no longer in use, but the .env file could not be ' +
            `written. Remove ${TOKEN_KEY} from it, or it is used again at the next start.`,
        });
        return false;
      }
      return true;
    }),
  );

  router.post(
    '/1password/refresh',
    noStore,
    route((resolver, req, res) => {
      if (!req.is('application/json')) {
        res.status(415).json({ error: 'Send application/json' });
        return false;
      }
      const answer = resolver.refreshNow();
      if (answer.ok) {
        if (!answer.joined) deps.audit?.('onepassword_refresh');
        return true;
      }
      const { reason, until } = answer;
      if (until !== undefined) {
        res.set('Retry-After', String(Math.max(1, Math.ceil((until - Date.now()) / 1000))));
      }
      res
        .status(reason === 'no_token' || reason === 'no_references' ? 409 : 429)
        .json({ error: REFUSED[reason], ...(until !== undefined && { until }) });
      return false;
    }),
  );
}
