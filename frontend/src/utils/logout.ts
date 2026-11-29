/**
 * Sign out, and report whether the session really ended.
 *
 * The server can refuse a logout: it only accepts one from a Callboard page on
 * its own origin (backend/src/utils/same-origin.ts), which a reverse proxy
 * that rewrites `Host` breaks. Showing the login page then would be a lie, as
 * the session stays valid, so a refused logout keeps the tab signed in and
 * says why.
 *
 * - The server answered OK: signed out.
 * - It answered with an error: ask `/api/auth/check`. Signed out only if that
 *   says the session is gone (expired, already signed out elsewhere);
 *   otherwise not, with the server's message.
 * - The request never got an answer: signed out, as before. Nothing says the
 *   session survived, and a tab that cannot reach the server is no use signed in.
 */
export type LogoutResult = { signedOut: true } | { signedOut: false; error: string };

const FALLBACK_ERROR = "Callboard refused to sign you out, so this session is still active.";

export async function performLogout(fetchImpl: typeof fetch = fetch): Promise<LogoutResult> {
  let res: Response;
  try {
    res = await fetchImpl("/api/auth/logout", { method: "POST", credentials: "include" });
  } catch {
    return { signedOut: true };
  }
  if (res.ok) return { signedOut: true };

  const refusal = await res
    .json()
    .then((body: unknown) => (body && typeof (body as { error?: unknown }).error === "string" ? (body as { error: string }).error : undefined))
    .catch(() => undefined);
  try {
    const check = await fetchImpl("/api/auth/check", { credentials: "include" });
    const body = (await check.json()) as { authenticated?: unknown };
    if (body.authenticated === false) return { signedOut: true };
  } catch {
    // Unknown: say it failed rather than pretend it worked.
  }
  return { signedOut: false, error: refusal ?? FALLBACK_ERROR };
}
