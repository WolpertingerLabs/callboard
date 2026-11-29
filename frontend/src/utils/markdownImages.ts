import { defaultUrlTransform, type UrlTransform } from "react-markdown";

/**
 * Which Markdown images may load on their own, and which wait for a click.
 *
 * Markdown on screen is very often agent-written, and an agent's text can be
 * steered by whatever it read (a prompt-injected file, page or tool result).
 * An image is the one piece of Markdown that makes the browser send a request
 * as soon as it renders, with no click. If any image loaded automatically,
 * text alone would be enough to send data to a server of the attacker's
 * choosing, inside the URL. So:
 *
 *  - **local**: Callboard's own image routes, and raster `data:` images.
 *    These render at once. They are the only same-origin URLs that do: a
 *    same-origin URL is not automatically safe, because
 *    `/api/files/serve?url=…` makes the *server* fetch a remote URL.
 *  - **remote**: an http(s) URL on another origin, or the proxy route above
 *    (unwrapped to the URL it would fetch). Shown as a placeholder naming the
 *    host until the user clicks "Load image", and then loaded through the
 *    same-origin proxy (`as=image`), so the main CSP's `img-src` never has to
 *    allow another origin.
 *  - **blocked**: everything else (other schemes, other same-origin paths,
 *    malformed input). Never loaded; the alt text stands in.
 *
 * Classification runs on the URL as the browser would resolve it
 * (`new URL(src, origin)`), and what gets loaded is that resolved URL, never
 * the raw string, so `//host`, `\\host`, `https:host`, stray whitespace and
 * `..` segments cannot mean one thing here and another to the `<img>`.
 */
export type ImageSrcClass = { kind: "local"; src: string } | { kind: "remote"; url: string; host: string; loadSrc: string } | { kind: "blocked" };

/** Raster `data:` images only. SVG is left out: inert inside `<img>`, but it is a document, and nothing needs it inline. */
const SAFE_DATA_IMAGE = /^data:image\/(?:png|jpeg|gif|webp|avif);base64,[a-z0-9+/=\s]*$/i;

/**
 * Same-origin paths that serve Callboard's own image bytes, matched on the
 * resolved pathname. Each is a read of something the user already has:
 * uploads, served local files, artifacts, canvases, storage items, git files.
 */
const LOCAL_IMAGE_PATHS: readonly RegExp[] = [
  /^\/api\/images\/[^/]+$/,
  /^\/api\/artifacts\/[^/]+\/versions\/[^/]+\/render$/,
  /^\/api\/canvas\/[^/]+\/[^/]+$/,
  /^\/api\/storage\/[^/]+\/items\/[^/]+$/,
  /^\/api\/git\/diff\/file\/raw$/,
];

const SERVE_PATH = "/api/files/serve";

/** The same-origin proxy URL that loads `url` once the user has asked for it. */
export function imageProxyUrl(url: string): string {
  return `${SERVE_PATH}?url=${encodeURIComponent(url)}&as=image`;
}

function currentOrigin(): string {
  return typeof window === "undefined" ? "http://localhost" : window.location.origin;
}

function remote(href: string): ImageSrcClass {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return { kind: "blocked" };
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.host) return { kind: "blocked" };
  return { kind: "remote", url: url.href, host: url.host, loadSrc: imageProxyUrl(url.href) };
}

export function classifyImageSrc(src: string | undefined | null, origin: string = currentOrigin()): ImageSrcClass {
  if (typeof src !== "string") return { kind: "blocked" };
  const trimmed = src.trim();
  if (!trimmed) return { kind: "blocked" };
  if (/^data:/i.test(trimmed)) return SAFE_DATA_IMAGE.test(trimmed) ? { kind: "local", src: trimmed } : { kind: "blocked" };

  let url: URL;
  try {
    url = new URL(trimmed, origin);
  } catch {
    return { kind: "blocked" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { kind: "blocked" };

  if (url.origin !== new URL(origin).origin) return remote(url.href);

  // Same origin. The media proxy fetches whatever `url=` names, so it counts
  // as that URL: gated, and loaded through the image mode.
  if (url.pathname === SERVE_PATH) {
    const target = url.searchParams.get("url");
    if (target !== null) return url.searchParams.has("path") ? { kind: "blocked" } : remote(target);
    if (url.searchParams.has("path")) return { kind: "local", src: url.href };
    return { kind: "blocked" };
  }
  if (LOCAL_IMAGE_PATHS.some((re) => re.test(url.pathname))) return { kind: "local", src: url.href };
  return { kind: "blocked" };
}

/**
 * react-markdown's URL filter, except that an `<img src>` may also be a raster
 * `data:` image (`defaultUrlTransform` drops every `data:` URL). Links keep the
 * default filter, so `javascript:` and `data:` hrefs are still removed.
 */
export const markdownUrlTransform: UrlTransform = (url, key, node) =>
  key === "src" && node.tagName === "img" && SAFE_DATA_IMAGE.test(url.trim()) ? url.trim() : defaultUrlTransform(url);
