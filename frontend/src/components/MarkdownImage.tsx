import { useState, type MouseEvent } from "react";
import { Image as ImageIcon, ImageOff } from "lucide-react";
import { classifyImageSrc } from "../utils/markdownImages";

/**
 * Remote URLs the user has chosen to load in this tab. Kept so a remount (a
 * streaming re-render, a virtualised list scrolling back) does not ask again
 * for the same exact URL. Memory only: never persisted, gone on reload.
 */
const loadedThisTab = new Set<string>();

interface Props {
  src?: string;
  alt?: string;
  title?: string;
}

/**
 * A Markdown `<img>`, rendered by the rules in utils/markdownImages.ts: local
 * images render, remote ones wait behind a "Load image" placeholder, and
 * anything else shows its alt text. Every element is a `<span>` or `<button>`
 * because Markdown images sit inside paragraphs and, sometimes, links.
 *
 * A remote image's `<img>` is only ever created after the click, and its
 * `src` is then the same-origin proxy, never the remote URL.
 */
export default function MarkdownImage({ src, alt, title }: Props) {
  const cls = classifyImageSrc(src);
  // Keyed by URL, so a component reused for a different image never inherits a load or a failure.
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const label = alt?.trim() || "Image";

  if (cls.kind === "blocked") {
    return (
      <span className="md-image-note" title="Image not shown">
        <ImageOff size={14} aria-hidden="true" />
        <span>{label}</span>
      </span>
    );
  }

  if (cls.kind === "local") {
    return <img className="md-image" src={cls.src} alt={alt ?? ""} title={title} referrerPolicy="no-referrer" />;
  }

  const stop = (e: MouseEvent) => {
    // Inside `[![…](…)](link)` the click must not also follow the link.
    e.preventDefault();
    e.stopPropagation();
  };

  if (failedSrc === cls.loadSrc) {
    return (
      <span className="md-image-gate" role="group" aria-label={`Image from ${cls.host} could not be loaded`}>
        <ImageOff size={14} aria-hidden="true" className="md-image-gate-icon" />
        <span className="md-image-gate-text">
          <span className="md-image-gate-alt">Couldn’t load image</span>
          <span className="md-image-gate-host" title={cls.url}>
            {cls.host}
          </span>
        </span>
        <button
          type="button"
          className="md-image-gate-btn"
          title={cls.url}
          onClick={(e) => {
            stop(e);
            window.open(cls.url, "_blank", "noopener,noreferrer");
          }}
        >
          Open original
        </button>
      </span>
    );
  }

  if (loadedUrl === cls.url || loadedThisTab.has(cls.url)) {
    return (
      <img
        className="md-image"
        src={cls.loadSrc}
        alt={alt ?? ""}
        title={title ?? cls.url}
        referrerPolicy="no-referrer"
        onError={() => setFailedSrc(cls.loadSrc)}
      />
    );
  }

  return (
    <span className="md-image-gate" role="group" aria-label={`Remote image from ${cls.host}, not loaded`}>
      <ImageIcon size={14} aria-hidden="true" className="md-image-gate-icon" />
      <span className="md-image-gate-text">
        <span className="md-image-gate-alt">{label}</span>
        <span className="md-image-gate-host" title={cls.url}>
          {cls.host}
        </span>
      </span>
      <button
        type="button"
        className="md-image-gate-btn"
        title={cls.url}
        aria-label={`Load image from ${cls.host}`}
        onClick={(e) => {
          stop(e);
          loadedThisTab.add(cls.url);
          setLoadedUrl(cls.url);
        }}
      >
        Load image
      </button>
    </span>
  );
}
