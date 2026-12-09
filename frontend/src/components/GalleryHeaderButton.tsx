/**
 * The chat header's images-and-videos button: opens the chat-wide gallery
 * (ChatGallery's lightbox, which swipes across every image and video in the
 * transcript) at the newest one. Focus comes back here when it closes.
 *
 * Rendered only while the gallery holds something — the count is read from
 * the gallery's registry, so media behind the untrusted-content gate or that
 * failed to load (which never register) don't count. Must sit inside the
 * chat's `ChatGalleryProvider`.
 */
import { useRef } from "react";
import { Image as ImageIcon } from "lucide-react";
import { useGalleryCount, useOpenLatestInGallery } from "./gallery/ChatGallery";
import { HEADER_LIST_BUTTON_STYLE } from "./useHeaderMenu";

export default function GalleryHeaderButton() {
  const count = useGalleryCount();
  const openLatest = useOpenLatestInGallery();
  const ref = useRef<HTMLButtonElement>(null);
  if (!openLatest || count === 0) return null;
  const label = `${count} ${count === 1 ? "image or video" : "images and videos"}`;
  return (
    <button
      ref={ref}
      type="button"
      onClick={() => openLatest(ref.current)}
      aria-label={`Open the gallery: ${label} in this chat`}
      title={`Images and videos in this chat (${count})`}
      style={{ ...HEADER_LIST_BUTTON_STYLE, flexShrink: 0 }}
    >
      <ImageIcon size={16} aria-hidden />
      <span>{count}</span>
    </button>
  );
}
