/**
 * A path that starts with two or more slashes (or a backslash in that run:
 * `//x`, `/\x`, `\\x`) is protocol-relative to a browser: `//chat/abc` means
 * the host `chat`. react-router 7.18 refuses to navigate to one ("External
 * navigation is not allowed") where v6 collapsed it, so a hand-typed or
 * proxy-mangled `host//chat/<id>` must not reach router state.
 */

/** `pathname` with any leading run of `/` and `\` collapsed to a single `/`. */
export function collapseLeadingSlashes(pathname: string): string {
  return pathname.replace(/^[\\/]+/, "/");
}

/**
 * Rewrite the address bar in place when its path starts with such a run, so
 * the router mounts on the collapsed path. Call once, before rendering.
 * Returns whether it changed anything.
 */
export function normalizeStartupUrl(win: Pick<Window, "location" | "history"> = window): boolean {
  const { pathname, search, hash } = win.location;
  const fixed = collapseLeadingSlashes(pathname);
  if (fixed === pathname) return false;
  win.history.replaceState(win.history.state, "", fixed + search + hash);
  return true;
}
