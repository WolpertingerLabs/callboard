/**
 * The variables a stored theme may define.
 *
 * Kept apart from `quick-completion.ts` so that anything wanting the list — the
 * contrast tests, a future editor UI — can have it without dragging in the agent
 * SDK behind theme generation.
 */
/**
 * Every variable a theme is allowed to define — which is exactly every variable
 * `frontend/src/index.css` defines with a *literal* value.
 *
 * The stylesheet has two kinds of variable and the split is not stylistic:
 *
 * - **Primitives** hold a literal colour or shadow (`--accent: #705ce0`). A
 *   theme is the act of choosing these, so all of them belong here.
 * - **Derived** variables hold `var()` or `color-mix()` referring to primitives
 *   (`--chatlist-badge-triggered-bg: color-mix(in srgb, var(--status-triggered)
 *   15%, transparent)`). They exist *so that* a theme reaches the chat-list and
 *   board layers without naming them. Listing one here would let a theme pin it
 *   to a flat value and cut the very cascade it was built for.
 *
 * Two literal-but-colourless entries (`--chatlist-header-bg`, `--chatlist-item-bg`,
 * both `transparent`) are excluded: there is no colour to choose. So are the
 * non-visual tokens `--font-mono`, `--radius` and `--safe-bottom`, which are
 * typography and geometry rather than palette.
 *
 * The list was never *wrong* — every name on it satisfies that rule. It was
 * simply frozen: `--bg-sidebar`, `--bg-popout`, `--info-bg`, `--status-green`
 * and `--badge-provider-codex-bg` were added to the stylesheet afterwards and
 * never added here, so a stored theme would override half of a feature's colours
 * and inherit the other half. `quick-completion.themeVariables.test.ts` parses
 * index.css and fails if the two ever drift again, which is the only thing that
 * makes "complete" a durable claim rather than a moment.
 */
export const THEME_VARIABLE_NAMES = [
  "bg",
  "bg-sidebar",
  "bg-popout",
  "surface",
  "border",
  "text",
  "text-muted",
  "accent",
  "accent-hover",
  "user-bg",
  "assistant-bg",
  "code-bg",
  "danger",
  "error",
  "success",
  "warning",
  "bg-secondary",
  "text-secondary",
  "border-light",
  "text-on-accent",
  "text-on-danger",
  "accent-bg",
  "accent-light",
  "aside-highlight-bg",
  "aside-highlight-active-bg",
  "danger-bg",
  "danger-border",
  "warning-bg",
  "success-bg",
  "info-bg",
  "overlay-bg",
  "shadow-sm",
  "shadow-md",
  "shadow-lg",
  "diff-added-bg",
  "diff-added-border",
  "diff-added-text",
  "diff-added-line-bg",
  "diff-removed-bg",
  "diff-removed-border",
  "diff-removed-text",
  "diff-removed-line-bg",
  "diff-hunk-bg",
  "toggle-knob",
  "status-active",
  "status-triggered",
  "status-green",
  "badge-info",
  "badge-info-bg",
  "badge-trigger",
  "badge-worktree",
  "badge-provider-codex-bg",
  "badge-provider-pi-bg",
  "badge-env-text",
  "badge-env-bg",
  "badge-env-border",
  "badge-sse-text",
  "badge-sse-bg",
  "builtin-user-bg",
  "builtin-user-border",
  "builtin-assistant-bg",
  "builtin-assistant-border",
  "builtin-text",
];

/**
 * Literal-valued variables a theme may NOT define, because they are not the
 * theme's to choose: they paint over user content rather than over the UI's
 * surfaces, so each holds one value in both modes of the stylesheet.
 *
 * - `--media-control-*` — the scrim and ink of the fullscreen/close buttons laid
 *   over rendered images, video and canvases. They must read on any picture.
 * - `--canvas-bg` — the page behind an HTML canvas iframe, which documents are
 *   authored against (white, the browser default).
 *
 * Left out of THEME_VARIABLE_NAMES so a stored theme's write drops them, the
 * audit does not report them missing, and the generator is never asked for
 * them. `theme-contrast.stylesheet.test.ts` checks each is literal and
 * identical in both modes — the property that justifies the exclusion.
 */
export const THEME_INVARIANT_VARIABLES = ["media-control-bg", "media-control-bg-strong", "media-control-text", "canvas-bg"] as const;

/**
 * CSS that makes the browser fetch something: `url()` and the image functions
 * that take one (`image()`, `image-set()` and its `-webkit-` form,
 * `cross-fade()`, `element()`, `src()`), plus `@import`. A theme is applied as
 * inline custom properties on `<html>`, and custom properties are substituted
 * wherever the stylesheet uses them, so a value like this would make the app
 * request whatever it names. Themes can be written by agents (`update_theme`,
 * `generate_theme`), which makes that a way to send data to an outside server
 * without the user doing anything. The main SPA CSP's `img-src` backs this up;
 * this keeps the value from being stored at all.
 *
 * A backslash is refused outright: CSS escapes (`u\72l(`) would otherwise
 * spell any of the above past the pattern, and no colour, length or shadow a
 * theme sets needs one.
 */
const FETCHING_CSS = /\\|@import|(?:^|[^a-z0-9_-])(?:url|image|-webkit-image-set|image-set|cross-fade|element|src)\s*\(/i;

/** True if `value` is not a string or could make the browser fetch something; see {@link FETCHING_CSS}. */
export function isUnsafeThemeValue(value: unknown): boolean {
  return typeof value !== "string" || FETCHING_CSS.test(value);
}

/** `vars` without its unsafe values, and the names that were removed. */
export function withoutUnsafeThemeValues<T extends Record<string, unknown>>(vars: T | undefined): { kept: Record<string, string>; removed: string[] } {
  const kept: Record<string, string> = {};
  const removed: string[] = [];
  for (const [name, value] of Object.entries(vars ?? {})) {
    if (isUnsafeThemeValue(value)) removed.push(name);
    else kept[name] = value as string;
  }
  return { kept, removed };
}
