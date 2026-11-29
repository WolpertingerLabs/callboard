// @vitest-environment jsdom
/**
 * Markdown images: a remote one is a placeholder until the user clicks "Load
 * image", and even then it loads through the same-origin proxy. The property
 * that matters most is negative: no `<img>` naming a remote URL may exist in
 * the DOM at any moment, including the intermediate renders of a message that
 * is still streaming in. A MutationObserver records every `<img>` ever added,
 * so a flash that a later render removes still fails the test.
 */
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import MarkdownRenderer from "./MarkdownRenderer";

afterEach(cleanup);

let n = 0;
/** A remote URL no other test has loaded (MarkdownImage remembers loads for the tab). */
const fresh = (host = "img.example") => `https://${host}/p${++n}.png?secret=s${n}`;

/** Every <img> src ever inserted under `root`, recorded as it happens. */
function recordImages(root: Node): { srcs: string[]; stop: () => void } {
  const srcs: string[] = [];
  const visit = (node: Node) => {
    if (node instanceof HTMLImageElement) srcs.push(node.getAttribute("src") ?? "");
    if (node instanceof Element) node.querySelectorAll("img").forEach((img) => srcs.push(img.getAttribute("src") ?? ""));
  };
  const observer = new MutationObserver((records) => {
    for (const r of records) {
      r.addedNodes.forEach(visit);
      if (r.type === "attributes" && r.target instanceof HTMLImageElement) srcs.push(r.target.getAttribute("src") ?? "");
    }
  });
  observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["src"] });
  return { srcs, stop: () => observer.disconnect() };
}

const isRemote = (src: string) => /^(https?:)?\/\//i.test(src) || src.startsWith("\\\\");

describe("MarkdownRenderer images", () => {
  it("shows a remote image as a placeholder with its host and alt text, and no <img>", () => {
    const url = fresh();
    const { container } = render(<MarkdownRenderer content={`Status: ![build status](${url})`} />);
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText("build status")).toBeTruthy();
    expect(screen.getByText("img.example")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Load image from img.example" })).toBeTruthy();
  });

  it("loads only the clicked image, through the same-origin proxy", () => {
    const first = fresh("one.example");
    const second = fresh("two.example");
    const { container } = render(<MarkdownRenderer content={`![a](${first}) and ![b](${second})`} />);

    fireEvent.click(screen.getByRole("button", { name: "Load image from one.example" }));

    const imgs = container.querySelectorAll("img");
    expect(imgs).toHaveLength(1);
    expect(imgs[0].getAttribute("src")).toBe(`/api/files/serve?url=${encodeURIComponent(first)}&as=image`);
    expect(imgs[0].getAttribute("referrerpolicy")).toBe("no-referrer");
    // The other one is still waiting.
    expect(screen.getByRole("button", { name: "Load image from two.example" })).toBeTruthy();
  });

  it("never puts a remote <img> in the DOM while a message streams in", () => {
    const url = fresh("stream.example");
    const full = `Here is the chart:\n\n![chart](${url})\n\nand ![badge](//badge.example/b.svg) plus ![p](/api/files/serve?url=${encodeURIComponent(fresh("proxy.example"))}).`;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const recorder = recordImages(container);

    const { rerender } = render(<MarkdownRenderer content="" />, { container });
    // One character at a time, like a stream: every partial parse renders.
    for (let i = 1; i <= full.length; i++) rerender(<MarkdownRenderer content={full.slice(0, i)} />);

    recorder.stop();
    expect(recorder.srcs.filter(isRemote)).toEqual([]);
    expect(recorder.srcs).toEqual([]);
    expect(screen.getAllByRole("button", { name: /^Load image from / })).toHaveLength(3);
    container.remove();
  });

  it("renders Callboard's own images and raster data: images directly", () => {
    const png = "data:image/png;base64,iVBORw0KGgo=";
    const { container } = render(<MarkdownRenderer content={`![up](/api/images/abc) ![dot](${png}) ![file](/api/files/serve?path=%2Ftmp%2Fa.png)`} />);
    const srcs = [...container.querySelectorAll("img")].map((i) => i.getAttribute("src"));
    expect(srcs).toEqual(["http://localhost:3000/api/images/abc", png, "http://localhost:3000/api/files/serve?path=%2Ftmp%2Fa.png"]);
    expect(screen.queryByRole("button", { name: /Load image/ })).toBeNull();
  });

  it("shows only the alt text for an image it will never load", () => {
    const { container } = render(
      <MarkdownRenderer content="![secret diagram](javascript:alert(1)) ![svg](data:image/svg+xml;base64,PHN2Zz4=) ![x](/api/chats)" />,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText("secret diagram")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Load image/ })).toBeNull();
  });

  it("does not follow the surrounding link when Load image is clicked", () => {
    const url = fresh("linked.example");
    const { container } = render(<MarkdownRenderer content={`[![shot](${url})](https://site.example/page)`} />);
    expect(container.querySelector("a")?.getAttribute("href")).toBe("https://site.example/page");
    // fireEvent returns false when the click's default action (following the
    // link) was cancelled. React handles it at the root, after the native
    // event has passed the <a>, but before the browser would navigate.
    const notCancelled = fireEvent.click(screen.getByRole("button", { name: "Load image from linked.example" }));
    expect(notCancelled).toBe(false);
    expect(container.querySelector("img")?.getAttribute("src")).toContain("&as=image");
  });

  it("offers the original instead of a broken image when the proxy fails", () => {
    const url = fresh("broken.example");
    const { container } = render(<MarkdownRenderer content={`![x](${url})`} />);
    fireEvent.click(screen.getByRole("button", { name: "Load image from broken.example" }));
    fireEvent.error(container.querySelector("img")!);
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText("Couldn’t load image")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open original" })).toBeTruthy();
  });

  it("still strips dangerous link schemes", () => {
    const { container } = render(<MarkdownRenderer content="[click](javascript:alert(1)) [ok](https://ok.example/)" />);
    const hrefs = [...container.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual(["", "https://ok.example/"]);
  });
});
