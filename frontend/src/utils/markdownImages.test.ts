import { describe, expect, it } from "vitest";
import type { Element } from "hast";
import { classifyImageSrc, imageProxyUrl, markdownUrlTransform } from "./markdownImages";

const ORIGIN = "https://callboard.test";
const kind = (src: string | undefined) => classifyImageSrc(src, ORIGIN).kind;

describe("classifyImageSrc", () => {
  it.each([
    ["https://img.example/a.png", "img.example"],
    ["http://img.example/a.png", "img.example"],
    ["HTTPS://IMG.example/a.png", "img.example"],
    ["//img.example/a.png", "img.example"],
    ["\\\\img.example\\a.png", "img.example"],
    ["  https://img.example/a.png  ", "img.example"],
    ["https://img.example:8443/a", "img.example:8443"],
    ["https://callboard.test@evil.example/a.png", "evil.example"],
    ["https://callboard.test.evil.example/a.png", "callboard.test.evil.example"],
    ["http://callboard.test/api/images/x", "callboard.test"], // other scheme, so another origin
    ["https://xn--80ak6aa92e.example/a.png", "xn--80ak6aa92e.example"],
  ])("gates %s, naming host %s", (src, host) => {
    const c = classifyImageSrc(src, ORIGIN);
    expect(c.kind).toBe("remote");
    if (c.kind !== "remote") return;
    expect(c.host).toBe(host);
    // Loaded only through the same-origin image proxy, with the URL the browser would have resolved.
    expect(c.loadSrc).toBe(imageProxyUrl(c.url));
    expect(c.loadSrc.startsWith("/api/files/serve?url=")).toBe(true);
    expect(c.loadSrc.endsWith("&as=image")).toBe(true);
  });

  it("treats the same-origin media proxy as the URL it would fetch", () => {
    const c = classifyImageSrc("/api/files/serve?url=https%3A%2F%2Fevil.example%2Fa.png%3Fs%3D1", ORIGIN);
    expect(c).toEqual({
      kind: "remote",
      url: "https://evil.example/a.png?s=1",
      host: "evil.example",
      loadSrc: imageProxyUrl("https://evil.example/a.png?s=1"),
    });
    // Absolute form, and a proxied non-http URL, too.
    expect(kind(`${ORIGIN}/api/files/serve?url=https%3A%2F%2Fevil.example%2Fa.png`)).toBe("remote");
    expect(kind("/api/files/serve?url=javascript%3Aalert(1)")).toBe("blocked");
    expect(kind("/api/files/serve?url=https%3A%2F%2Fe.example%2Fa.png&path=%2Ftmp%2Fa.png")).toBe("blocked");
  });

  it.each([
    "/api/images/abc123",
    `${ORIGIN}/api/images/abc123`,
    "/api/files/serve?path=%2Ftmp%2Fa.png&chat=c1",
    "/api/artifacts/a1/versions/2/render",
    "/api/canvas/c1/3",
    "/api/storage/k/items/pic.png",
    "/api/git/diff/file/raw?folder=%2Frepo&filename=a.png",
    "data:image/png;base64,iVBORw0KGgo=",
    "DATA:image/webp;base64,UklGRg==",
  ])("renders Callboard's own image %s directly", (src) => {
    expect(kind(src)).toBe("local");
  });

  it.each([
    undefined,
    "",
    "   ",
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    "vbscript:x",
    "data:text/html;base64,PHNjcmlwdD4=",
    "data:image/svg+xml;base64,PHN2Zz4=",
    "data:image/png,not-base64<>",
    "blob:https://callboard.test/123",
    "ftp://files.example/a.png",
    "file:///etc/passwd",
    "https://",
    "http://[::1",
    // Same origin but not an image route: never loaded.
    "/api/chats",
    "/api/images/../chats/x",
    "/api/images/a/b",
    "docs/diagram.png",
    "/api/files/serve",
  ])("blocks %s", (src) => {
    expect(kind(src)).toBe("blocked");
  });

  it("resolves before classifying, so a `..` cannot reach a non-image route", () => {
    const c = classifyImageSrc("/api/images/%2e%2e/chats", ORIGIN);
    expect(c.kind).toBe("blocked");
  });
});

describe("markdownUrlTransform", () => {
  const img: Element = { type: "element", tagName: "img", properties: {}, children: [] };
  const a: Element = { type: "element", tagName: "a", properties: {}, children: [] };

  it("lets a raster data: image through for <img src> only", () => {
    const png = "data:image/png;base64,iVBORw0KGgo=";
    expect(markdownUrlTransform(png, "src", img)).toBe(png);
    expect(markdownUrlTransform(png, "href", a)).toBe("");
    expect(markdownUrlTransform("data:image/svg+xml;base64,PHN2Zz4=", "src", img)).toBe("");
  });

  it("still strips dangerous link schemes", () => {
    expect(markdownUrlTransform("javascript:alert(1)", "href", a)).toBe("");
    expect(markdownUrlTransform("javascript:alert(1)", "src", img)).toBe("");
    expect(markdownUrlTransform("https://x.example/", "href", a)).toBe("https://x.example/");
  });
});
