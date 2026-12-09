import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useRef, useState, type ReactNode } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { ChatGalleryProvider, sortByDocumentOrder, useGalleryCount, useGalleryItem, useOpenLatestInGallery } from "./ChatGallery";
import { ImageThumbnails } from "../MessageBubble";
import MediaRenderer, { type RenderFileData } from "../MediaRenderer";

afterEach(cleanup);

const dialog = () => screen.getByRole("dialog", { name: "Media viewer" });
const counter = () => within(dialog()).queryByText(/^\d+ \/ \d+$/)?.textContent ?? null;
/** The image currently shown: the one in the slot that is not aria-hidden. */
const currentSrc = () => dialog().querySelector('[aria-hidden="false"] img')?.getAttribute("src");

function media(overrides: Partial<RenderFileData> = {}): RenderFileData {
  return {
    type: "render_file",
    file_path: "/tmp/chart.png",
    media_type: "image",
    mime_type: "image/png",
    display_mode: "inline",
    file_size: 1234,
    ...overrides,
  };
}

function Chat({ children }: { children: ReactNode }) {
  return <ChatGalleryProvider>{children}</ChatGalleryProvider>;
}

describe("sortByDocumentOrder", () => {
  it("orders entries by their position in the document", () => {
    const root = document.createElement("div");
    const [a, b, c] = ["a", "b", "c"].map((id) => {
      const el = document.createElement("span");
      el.id = id;
      root.appendChild(el);
      return el;
    });
    document.body.appendChild(root);
    try {
      expect(sortByDocumentOrder([{ el: c }, { el: a }, { el: b }]).map((e) => (e.el as HTMLElement).id)).toEqual(["a", "b", "c"]);
    } finally {
      root.remove();
    }
  });
});

describe("ChatGalleryProvider", () => {
  it("swipes across every message's images, in display order", () => {
    render(
      <Chat>
        <ImageThumbnails imageIds={["m1a", "m1b"]} />
        <ImageThumbnails imageIds={["m2a"]} />
      </Chat>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open image 2 of 2" }));
    expect(counter()).toBe("2 / 3");
    expect(currentSrc()).toBe("/api/images/m1b");

    fireEvent.click(within(dialog()).getByRole("button", { name: "Next item" }));
    expect(counter()).toBe("3 / 3");
    expect(currentSrc()).toBe("/api/images/m2a");
  });

  it("orders by DOM position, not by the order images registered in", () => {
    const { rerender } = render(
      <Chat>
        <ImageThumbnails key="later" imageIds={["later"]} />
      </Chat>,
    );
    // Mounted second, but drawn first.
    rerender(
      <Chat>
        <ImageThumbnails key="earlier" imageIds={["earlier"]} />
        <ImageThumbnails key="later" imageIds={["later"]} />
      </Chat>,
    );
    fireEvent.click(screen.getAllByRole("button", { name: "Open image" })[1]);
    expect(counter()).toBe("2 / 2");
    expect(currentSrc()).toBe("/api/images/later");
  });

  it("drops an image that unmounts", () => {
    const { rerender } = render(
      <Chat>
        <ImageThumbnails key="a" imageIds={["a"]} />
        <ImageThumbnails key="b" imageIds={["b"]} />
      </Chat>,
    );
    rerender(
      <Chat>
        <ImageThumbnails key="b" imageIds={["b"]} />
      </Chat>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open image" }));
    expect(currentSrc()).toBe("/api/images/b");
    expect(within(dialog()).queryByRole("button", { name: "Next item" })).toBeNull();
  });

  it("keeps the open viewer's list fixed while new images arrive", () => {
    const { rerender } = render(
      <Chat>
        <ImageThumbnails key="a" imageIds={["a", "b"]} />
      </Chat>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open image 1 of 2" }));
    expect(counter()).toBe("1 / 2");
    rerender(
      <Chat>
        <ImageThumbnails key="new" imageIds={["new"]} />
        <ImageThumbnails key="a" imageIds={["a", "b"]} />
      </Chat>,
    );
    expect(counter()).toBe("1 / 2");
    expect(currentSrc()).toBe("/api/images/a");
  });

  it("registering images does not re-render other gallery consumers", () => {
    let renders = 0;
    function Consumer() {
      renders++;
      const ref = useRef<HTMLSpanElement>(null);
      useGalleryItem(ref, { src: "/consumer.png", alt: "consumer" });
      return <span ref={ref} />;
    }
    const consumer = <Consumer />;
    // Same child slots in both renders, so the consumer is updated in place
    // rather than remounted.
    const { rerender } = render(
      <Chat>
        {consumer}
        {null}
      </Chat>,
    );
    const before = renders;
    rerender(
      <Chat>
        {consumer}
        <ImageThumbnails imageIds={["x", "y", "z"]} />
      </Chat>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open image 1 of 3" }));
    expect(counter()).toBe("2 / 4");
    fireEvent.click(within(dialog()).getByRole("button", { name: "Close viewer" }));
    expect(renders).toBe(before);
  });

  it("leaves out an image removed in the same commit as the open", () => {
    function Transcript() {
      const [showSibling, setShowSibling] = useState(true);
      return (
        // The tap that opens the viewer also removes the other image, so both
        // land in one commit — before the removed image's unregister runs.
        <div onClick={() => setShowSibling(false)}>
          <ImageThumbnails key="tapped" imageIds={["tapped"]} />
          {showSibling && <ImageThumbnails key="gone" imageIds={["gone"]} />}
        </div>
      );
    }
    render(
      <Chat>
        <Transcript />
      </Chat>,
    );
    fireEvent.click(screen.getAllByRole("button", { name: "Open image" })[0]);
    expect(currentSrc()).toBe("/api/images/tapped");
    expect(within(dialog()).queryByRole("button", { name: "Next item" })).toBeNull();
  });

  it("closes the viewer when the chat changes", () => {
    const { rerender } = render(
      <ChatGalleryProvider resetKey="chat-b">
        <ImageThumbnails imageIds={["b1", "b2"]} />
      </ChatGalleryProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open image 1 of 2" }));
    expect(counter()).toBe("1 / 2");
    rerender(
      <ChatGalleryProvider resetKey="chat-a">
        <ImageThumbnails imageIds={["a1"]} />
      </ChatGalleryProvider>,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps the viewer open across re-renders of the same chat", () => {
    const { rerender } = render(
      <ChatGalleryProvider resetKey="chat-b">
        <ImageThumbnails imageIds={["b1", "b2"]} />
      </ChatGalleryProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open image 1 of 2" }));
    rerender(
      <ChatGalleryProvider resetKey="chat-b">
        <ImageThumbnails imageIds={["b1", "b2"]} />
      </ChatGalleryProvider>,
    );
    expect(counter()).toBe("1 / 2");
  });

  it("closes and opens again at a different image", () => {
    render(
      <Chat>
        <ImageThumbnails imageIds={["a", "b", "c"]} />
      </Chat>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open image 3 of 3" }));
    expect(counter()).toBe("3 / 3");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open image 1 of 3" }));
    expect(counter()).toBe("1 / 3");
  });
});

describe("MediaRenderer in the chat gallery", () => {
  function loadMedia() {
    // The fullscreen button appears once the inline media has loaded.
    document.querySelectorAll("img, video").forEach((el) => fireEvent.load(el));
  }

  it("a rendered image joins the gallery alongside attached images", () => {
    render(
      <Chat>
        <ImageThumbnails imageIds={["upload"]} />
        <MediaRenderer data={media({ caption: "Quarterly chart" })} />
      </Chat>,
    );
    loadMedia();
    fireEvent.click(screen.getByTitle("Fullscreen"));
    expect(counter()).toBe("2 / 2");
    expect(within(dialog()).getByText("Quarterly chart")).toBeTruthy();
    expect(currentSrc()).toBe(`/api/files/serve?path=${encodeURIComponent("/tmp/chart.png")}`);

    fireEvent.click(within(dialog()).getByRole("button", { name: "Previous item" }));
    expect(currentSrc()).toBe("/api/images/upload");
  });

  it("tapping the inline image opens the gallery", () => {
    render(
      <Chat>
        <MediaRenderer data={media({ caption: "Tap me" })} />
      </Chat>,
    );
    fireEvent.click(screen.getByAltText("Tap me"));
    expect(dialog()).toBeTruthy();
  });

  it("an untrusted image stays out of the gallery until the user chooses to view it", () => {
    render(
      <Chat>
        <ImageThumbnails imageIds={["upload"]} />
        <MediaRenderer data={media({ untrusted: true })} />
      </Chat>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open image" }));
    expect(within(dialog()).queryByRole("button", { name: "Next item" })).toBeNull();
    fireEvent.click(within(dialog()).getByRole("button", { name: "Close viewer" }));

    fireEvent.click(screen.getByRole("button", { name: "View anyway" }));
    fireEvent.click(screen.getByRole("button", { name: "Open image" }));
    expect(counter()).toBe("1 / 2");
  });

  it("an image that failed to load leaves the gallery", () => {
    render(
      <Chat>
        <ImageThumbnails imageIds={["upload"]} />
        <MediaRenderer data={media({ caption: "Broken" })} />
      </Chat>,
    );
    fireEvent.error(screen.getByAltText("Broken"));
    fireEvent.click(screen.getByRole("button", { name: "Open image" }));
    expect(within(dialog()).queryByRole("button", { name: "Next item" })).toBeNull();
  });

  it("display_mode fullscreen never opens the gallery by itself", () => {
    render(
      <Chat>
        <ImageThumbnails imageIds={["before"]} />
        <MediaRenderer data={media({ display_mode: "fullscreen", caption: "Hint" })} />
      </Chat>,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    // It is in the gallery all the same, for the user to open.
    loadMedia();
    fireEvent.click(screen.getByTitle("Fullscreen"));
    expect(counter()).toBe("2 / 2");
  });

  it("outside a chat, display_mode fullscreen opens no viewer either", () => {
    render(<MediaRenderer data={media({ display_mode: "fullscreen", caption: "Hint" })} />);
    expect(screen.getAllByAltText("Hint")).toHaveLength(1);
  });

  describe("header access (useGalleryCount, useOpenLatestInGallery)", () => {
    function Header() {
      const count = useGalleryCount();
      const openLatest = useOpenLatestInGallery();
      const ref = useRef<HTMLButtonElement>(null);
      return (
        <button ref={ref} type="button" onClick={() => openLatest?.(ref.current)}>
          {`gallery ${count}`}
        </button>
      );
    }

    it("counts registered items as they mount and unmount", () => {
      const { rerender } = render(
        <Chat>
          <Header />
          <ImageThumbnails key="a" imageIds={["a", "b"]} />
        </Chat>,
      );
      expect(screen.getByRole("button", { name: "gallery 2" })).toBeTruthy();
      rerender(
        <Chat>
          <Header />
          <ImageThumbnails key="a" imageIds={["a", "b"]} />
          <MediaRenderer key="m" data={media({ caption: "Late" })} />
        </Chat>,
      );
      expect(screen.getByRole("button", { name: "gallery 3" })).toBeTruthy();
      rerender(
        <Chat>
          <Header />
        </Chat>,
      );
      expect(screen.getByRole("button", { name: "gallery 0" })).toBeTruthy();
    });

    it("media behind the untrusted gate doesn't count until it is shown", () => {
      render(
        <Chat>
          <Header />
          <MediaRenderer data={media({ untrusted: true, caption: "Gated" })} />
        </Chat>,
      );
      expect(screen.getByRole("button", { name: "gallery 0" })).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "View anyway" }));
      expect(screen.getByRole("button", { name: "gallery 1" })).toBeTruthy();
    });

    it("opens at the newest item in document order, and returns focus to the header button", () => {
      render(
        <Chat>
          <Header />
          <ImageThumbnails imageIds={["first", "second"]} />
          <ImageThumbnails imageIds={["newest"]} />
        </Chat>,
      );
      const header = screen.getByRole("button", { name: "gallery 3" });
      header.focus();
      fireEvent.click(header);
      expect(counter()).toBe("3 / 3");
      expect(currentSrc()).toBe("/api/images/newest");
      fireEvent.click(within(dialog()).getByRole("button", { name: "Close viewer" }));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.activeElement).toBe(header);
    });

    it("without a provider: a zero count and nothing to open", () => {
      render(<Header />);
      expect(screen.getByRole("button", { name: "gallery 0" })).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "gallery 0" }));
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });

  describe("video", () => {
    const clip = (overrides: Partial<RenderFileData> = {}) =>
      media({ media_type: "video", mime_type: "video/mp4", file_path: "/tmp/clip.mp4", caption: "Clip", ...overrides });
    const clipSrc = `/api/files/serve?path=${encodeURIComponent("/tmp/clip.mp4")}`;
    const currentVideo = () => dialog().querySelector<HTMLVideoElement>('[aria-hidden="false"] video');
    const loadVideos = () => document.querySelectorAll("video").forEach((el) => fireEvent.loadedMetadata(el));
    let pauseSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    });
    afterEach(() => {
      cleanup(); // unmount (which pauses) while pause is still stubbed
      vi.restoreAllMocks();
    });

    it("joins the gallery in DOM order between images, as a native video slide", () => {
      render(
        <Chat>
          <ImageThumbnails imageIds={["before"]} />
          <MediaRenderer data={clip()} />
          <ImageThumbnails imageIds={["after"]} />
        </Chat>,
      );
      loadVideos();
      fireEvent.click(screen.getByTitle("Fullscreen"));
      expect(counter()).toBe("2 / 3");
      const v = currentVideo()!;
      expect(v.getAttribute("src")).toBe(clipSrc);
      expect(v.controls).toBe(true);
      expect(v.hasAttribute("playsinline")).toBe(true);
      expect(within(dialog()).getByText("Clip")).toBeTruthy();

      fireEvent.click(within(dialog()).getByRole("button", { name: "Previous item" }));
      expect(currentSrc()).toBe("/api/images/before");
      fireEvent.click(within(dialog()).getByRole("button", { name: "Next item" }));
      fireEvent.click(within(dialog()).getByRole("button", { name: "Next item" }));
      expect(currentSrc()).toBe("/api/images/after");
    });

    it("the expand button opens the gallery at its own video, pauses the inline one, and gets focus back on close", () => {
      render(
        <Chat>
          <MediaRenderer data={clip({ file_path: "/tmp/one.mp4", caption: "One" })} />
          <MediaRenderer data={clip()} />
        </Chat>,
      );
      loadVideos();
      const inline = document.querySelectorAll("video")[1];
      const expand = screen.getAllByTitle("Fullscreen")[1];
      expand.focus();
      fireEvent.click(expand);
      expect(counter()).toBe("2 / 2");
      expect(currentVideo()!.getAttribute("src")).toBe(clipSrc);
      expect(pauseSpy.mock.contexts).toContain(inline);
      // FullscreenFrame stays closed: only the inline videos and the viewer's.
      expect(document.querySelectorAll("video")).toHaveLength(4);

      fireEvent.click(within(dialog()).getByRole("button", { name: "Close viewer" }));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.activeElement).toBe(expand);
    });

    it("navigating away from a video slide pauses it", () => {
      render(
        <Chat>
          <MediaRenderer data={clip()} />
          <ImageThumbnails imageIds={["after"]} />
        </Chat>,
      );
      loadVideos();
      fireEvent.click(screen.getByTitle("Fullscreen"));
      const slide = currentVideo()!;
      pauseSpy.mockClear();
      fireEvent.click(within(dialog()).getByRole("button", { name: "Next item" }));
      expect(pauseSpy.mock.contexts).toContain(slide);
    });

    it("an untrusted video stays out of the gallery until the user chooses to view it", () => {
      render(
        <Chat>
          <ImageThumbnails imageIds={["upload"]} />
          <MediaRenderer data={clip({ untrusted: true })} />
        </Chat>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Open image" }));
      expect(within(dialog()).queryByRole("button", { name: "Next item" })).toBeNull();
      fireEvent.click(within(dialog()).getByRole("button", { name: "Close viewer" }));

      fireEvent.click(screen.getByRole("button", { name: "View anyway" }));
      fireEvent.click(screen.getByRole("button", { name: "Open image" }));
      expect(counter()).toBe("1 / 2");
    });

    it("a video that failed to load leaves the gallery", () => {
      render(
        <Chat>
          <ImageThumbnails imageIds={["upload"]} />
          <MediaRenderer data={clip()} />
        </Chat>,
      );
      // A browser fires `error` on whichever element holds the failing URL; a
      // <source> child's error doesn't bubble. The URL must be on the <video>.
      const v = document.querySelector("video")!;
      expect(v.getAttribute("src")).toBe(clipSrc);
      expect(v.querySelector("source")).toBeNull();
      fireEvent.error(v);
      expect(screen.getByText("Failed to load video: clip.mp4")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Open image" }));
      expect(within(dialog()).queryByRole("button", { name: "Next item" })).toBeNull();
    });

    it("opening any item pauses every inline video, not just the opened one's", () => {
      render(
        <Chat>
          <MediaRenderer data={clip({ file_path: "/tmp/one.mp4", caption: "One" })} />
          <ImageThumbnails imageIds={["pic"]} />
          <MediaRenderer data={clip()} />
        </Chat>,
      );
      const inline = [...document.querySelectorAll("video")];
      fireEvent.click(screen.getByRole("button", { name: "Open image" }));
      for (const v of inline) expect(pauseSpy.mock.contexts).toContain(v);
    });

    it("a video slide becoming current pauses the inline videos again", () => {
      render(
        <Chat>
          <ImageThumbnails imageIds={["pic"]} />
          <MediaRenderer data={clip()} />
        </Chat>,
      );
      const inline = document.querySelector("video")!;
      fireEvent.click(screen.getByRole("button", { name: "Open image" }));
      pauseSpy.mockClear();
      fireEvent.click(within(dialog()).getByRole("button", { name: "Next item" }));
      expect(pauseSpy.mock.contexts).toContain(inline);
    });

    it("the slide starts where the inline video was, and the inline copy is not played", () => {
      const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
      render(
        <Chat>
          <MediaRenderer data={clip()} />
        </Chat>,
      );
      const inline = document.querySelector("video")!;
      inline.currentTime = 42;
      fireEvent.click(screen.getByTitle("Fullscreen"));
      const slide = currentVideo()!;
      fireEvent.loadedMetadata(slide);
      expect(slide.currentTime).toBe(42);
      expect(play).not.toHaveBeenCalled();
    });

    it("display_mode fullscreen never opens the gallery at a video by itself", () => {
      render(
        <Chat>
          <ImageThumbnails imageIds={["before"]} />
          <MediaRenderer data={clip({ display_mode: "fullscreen" })} />
        </Chat>,
      );
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(pauseSpy).not.toHaveBeenCalled();
    });
  });

  it("audio keeps the FullscreenFrame viewer", () => {
    render(
      <Chat>
        <MediaRenderer data={media({ media_type: "audio", mime_type: "audio/mpeg", file_path: "/tmp/voice.mp3" })} />
      </Chat>,
    );
    document.querySelectorAll("audio").forEach((el) => fireEvent.loadedMetadata(el));
    fireEvent.click(screen.getByTitle("Fullscreen"));
    expect(screen.queryByRole("dialog", { name: "Media viewer" })).toBeNull();
    expect(document.querySelectorAll("audio")).toHaveLength(2);
  });

  it("outside a chat, an image still opens FullscreenFrame", () => {
    render(<MediaRenderer data={media({ caption: "Standalone" })} />);
    loadMedia();
    fireEvent.click(screen.getByTitle("Fullscreen"));
    expect(screen.queryByRole("dialog", { name: "Media viewer" })).toBeNull();
    expect(screen.getAllByAltText("Standalone")).toHaveLength(2);
  });
});
