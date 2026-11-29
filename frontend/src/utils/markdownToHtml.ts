import type { Nodes as HastNodes, Properties } from "hast";
import { find, html as htmlSchema } from "property-information";
import { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";
import { classifyImageSrc } from "./markdownImages";

/**
 * Renders markdown to a plain HTML fragment for the clipboard.
 *
 * Deliberately not MarkdownRenderer: that one carries inline `var(--…)` styles,
 * syntax-highlight spans and copy buttons, none of which mean anything once
 * pasted into Slack or a doc. Bare semantic tags (`<strong>`, `<ul>`, `<pre>`,
 * `<a>`, `<table>`) are what rich-paste targets map to their own formatting.
 *
 * Same parse as on screen (remark + GFM, raw HTML in the markdown dropped, URLs
 * through react-markdown's `defaultUrlTransform` so `javascript:` links are
 * stripped), but serialized here rather than through `react-dom/server` or
 * `hast-util-to-html`: every package below already ships in the bundle via
 * react-markdown, and the alternatives added ~23 kB gzipped for one button.
 */
const processor = unified().use(remarkParse).use(remarkGfm).use(remarkRehype);

export function markdownToHtml(markdown: string): string {
  return serialize(processor.runSync(processor.parse(markdown)));
}

const VOID = new Set(["br", "hr", "img", "input"]);
const URL_PROPS = new Set(["href", "src"]);

function serialize(node: HastNodes): string {
  switch (node.type) {
    case "root":
      return node.children.map(serialize).join("");
    case "element": {
      // Footnotes' visually hidden "Footnotes" heading and ↩ backlinks: CSS
      // hides them on screen, but a paste target has no `.sr-only` rule.
      const className = node.properties.className;
      if (Array.isArray(className) && className.includes("sr-only")) return "";
      if (node.tagName === "a" && node.properties.dataFootnoteBackref !== undefined) return "";
      // A remote image would load wherever this is pasted (a mail client, a
      // doc), with no "Load image" gate there: paste it as a link instead. An
      // image that never loads on screen pastes as its alt text.
      if (node.tagName === "img") {
        const alt = typeof node.properties.alt === "string" ? node.properties.alt : "";
        const image = classifyImageSrc(typeof node.properties.src === "string" ? node.properties.src : undefined);
        if (image.kind === "remote") return `<a href="${escape(image.url)}">${escape(alt || image.url)}</a>`;
        if (image.kind === "blocked") return escape(alt);
      }
      const open = `<${node.tagName}${attributes(node.properties)}>`;
      return VOID.has(node.tagName) ? open : `${open}${node.children.map(serialize).join("")}</${node.tagName}>`;
    }
    case "text":
      return escape(node.value);
    default:
      // Comments, doctypes and `raw` (remark-rehype drops raw HTML unless
      // asked not to) have no place in a pasted message.
      return "";
  }
}

function attributes(props: Properties): string {
  let out = "";
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue;
    const info = find(htmlSchema, key);
    if (value === true) {
      out += ` ${info.attribute}`;
      continue;
    }
    let text = Array.isArray(value) ? value.join(info.commaSeparated ? ", " : " ") : String(value);
    if (URL_PROPS.has(key)) {
      // Unsafe protocols come back as "" — drop the attribute rather than emit an empty link.
      text = defaultUrlTransform(text);
      if (!text) continue;
    }
    out += ` ${info.attribute}="${escape(text)}"`;
  }
  return out;
}

function escape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
