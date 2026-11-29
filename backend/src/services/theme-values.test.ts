/**
 * Theme values that would make the browser fetch something (`url()` and
 * friends) are refused on every write path and filtered on every load.
 *
 * A theme is applied as inline custom properties on `<html>`, and agents can
 * write themes, so such a value would be a way for an agent to make the user's
 * browser contact an outside server. The write paths covered: the gate itself
 * (`prepareThemeWrite`, which `generate_theme` also goes through), the HTTP
 * create/update routes, the `update_theme` MCP tool, and the file service's
 * own writes. On load, an old or hand-edited file keeps its other variables
 * and loses only the offending ones.
 */
import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Request, Response } from "express";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-theme-values-"));
process.env.CALLBOARD_DATA_DIR = tmpRoot;
const themesDir = join(tmpRoot, "themes");
mkdirSync(themesDir, { recursive: true });

const { isUnsafeThemeValue, THEME_VARIABLE_NAMES } = await import("./theme-variables.js");
const { prepareThemeWrite, UnsafeThemeValueError } = await import("./theme-write.js");
const { themeFileService } = await import("./theme-file-service.js");
const { themesRouter } = await import("../routes/themes.js");
const { buildAgentToolsSpec } = await import("./agent-tools.js");
const { BUILTIN_PALETTE } = await import("./theme-contrast-palette.js");

afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

const UNSAFE = [
  "url(https://collector.example/p.png)",
  "URL( 'https://collector.example/p.png' )",
  "#000 url(x)",
  "image-set('a.png' 1x)",
  "-webkit-image-set(url(a.png) 1x)",
  "image(a.png)",
  "cross-fade(url(a.png), url(b.png), 50%)",
  "element(#x)",
  "src('a.png')",
  "@import 'https://x.example/a.css'",
  "u\\72l(https://collector.example/p.png)",
  "\\75 rl(x)",
];

const SAFE = [
  "#1a1625",
  "rgba(240, 144, 48, 0.1)",
  "hsl(210 40% 50%)",
  "0 1px 2px rgba(0,0,0,0.2), 0 0 0 1px #fff",
  "8px",
  "color-mix(in srgb, #fff 20%, transparent)",
  "linear-gradient(90deg, #000, #fff)",
  "transparent",
];

describe("isUnsafeThemeValue", () => {
  it.each(UNSAFE)("refuses %s", (value) => expect(isUnsafeThemeValue(value)).toBe(true));
  it.each(SAFE)("allows %s", (value) => expect(isUnsafeThemeValue(value)).toBe(false));
  it("refuses a value that is not a string", () => {
    expect(isUnsafeThemeValue(42)).toBe(true);
    expect(isUnsafeThemeValue({})).toBe(true);
  });
});

const surface = (palette: Record<string, string>) => Object.fromEntries(THEME_VARIABLE_NAMES.map((n) => [n, palette[n]]));
const CLEAN = await prepareThemeWrite({ dark: surface(BUILTIN_PALETTE.dark), light: surface(BUILTIN_PALETTE.light) });
const BAD = "url(https://collector.example/p.png)";

describe("prepareThemeWrite", () => {
  it("refuses an unsafe incoming value in either mode, naming it", async () => {
    await expect(prepareThemeWrite({ dark: { ...CLEAN.dark, bg: BAD }, light: CLEAN.light })).rejects.toThrow(UnsafeThemeValueError);
    await expect(prepareThemeWrite({ dark: CLEAN.dark, light: { ...CLEAN.light, surface: BAD } })).rejects.toThrow(/--surface/);
  });

  it("refuses even with the HTTP-only contrast opt-out", async () => {
    await expect(prepareThemeWrite({ dark: { bg: BAD }, light: {}, allowBelowAA: true })).rejects.toThrow(UnsafeThemeValueError);
  });

  it("refuses an unsafe value already in the theme being updated", async () => {
    await expect(prepareThemeWrite({ dark: { bg: "#000000" }, existing: { dark: { ...CLEAN.dark, border: BAD }, light: CLEAN.light } })).rejects.toThrow(
      /--border/,
    );
  });
});

const file = (name: string) => join(themesDir, `${name}.json`);
function seed(name: string, dark: Record<string, string>, light: Record<string, string>) {
  writeFileSync(file(name), JSON.stringify({ name, dark, light, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }), "utf8");
}

describe("themeFileService", () => {
  it("drops only the offending variables of a theme already on disk", () => {
    seed("Old", { ...CLEAN.dark, bg: BAD }, { ...CLEAN.light, border: "image-set('a.png' 1x)" });
    const loaded = themeFileService.getTheme("Old")!;
    expect(loaded).not.toBeNull();
    expect(loaded.dark).not.toHaveProperty("bg");
    expect(loaded.light).not.toHaveProperty("border");
    expect(loaded.dark.accent).toBe(CLEAN.dark.accent);
    expect(loaded.light.surface).toBe(CLEAN.light.surface);
    // The listing still shows it.
    expect(themeFileService.listThemes().map((t) => t.name)).toContain("Old");
  });

  it("refuses to write an unsafe value itself", () => {
    const theme = { name: "Direct", dark: { bg: BAD }, light: {}, createdAt: "", updatedAt: "" };
    expect(() => themeFileService.createTheme(theme)).toThrow(UnsafeThemeValueError);
    expect(existsSync(file("Direct"))).toBe(false);
    seed("Direct2", CLEAN.dark, CLEAN.light);
    const before = readFileSync(file("Direct2"), "utf8");
    expect(() => themeFileService.updateTheme("Direct2", { ...theme, name: "Direct2" })).toThrow(UnsafeThemeValueError);
    expect(readFileSync(file("Direct2"), "utf8")).toBe(before);
  });
});

function handlerFor(path: string, method: "post" | "put") {
  return (themesRouter as any).stack.find((layer: any) => layer.route?.path === path && layer.route.methods[method]).route.stack[0].handle as (
    req: Request,
    res: Response,
    next: (err?: unknown) => void,
  ) => void;
}

function invoke(path: string, method: "post" | "put", req: Partial<Request>): Promise<{ code: number; body: any }> {
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(payload: any) {
        resolve({ code: this.statusCode, body: payload });
        return this;
      },
    };
    handlerFor(path, method)(req as Request, res as unknown as Response, reject);
  });
}

describe("HTTP routes", () => {
  it("POST /api/themes refuses with 400 and writes nothing", async () => {
    const { code, body } = await invoke("/", "post", { body: { name: "Posted", dark: { ...CLEAN.dark, bg: BAD }, light: CLEAN.light } });
    expect(code).toBe(400);
    expect(body.variables).toEqual(["bg"]);
    expect(existsSync(file("Posted"))).toBe(false);
  });

  it("PUT /api/themes/:name refuses with 400 and leaves the file alone", async () => {
    seed("Put", CLEAN.dark, CLEAN.light);
    const before = readFileSync(file("Put"), "utf8");
    const { code } = await invoke("/:name", "put", { params: { name: "Put" } as any, body: { light: { surface: BAD }, allowBelowAA: true } });
    expect(code).toBe(400);
    expect(readFileSync(file("Put"), "utf8")).toBe(before);
  });
});

describe("update_theme (MCP)", () => {
  it("refuses, says why, and leaves the file alone", async () => {
    seed("Agent", CLEAN.dark, CLEAN.light);
    const before = readFileSync(file("Agent"), "utf8");
    const spec = buildAgentToolsSpec("test-agent");
    const tool = spec.tools.find((t) => t.name === "update_theme")!;
    const result = await tool.handler({ name: "Agent", dark: { "text-muted": BAD } } as never);
    const text = (result.content as Array<{ text: string }>).map((c) => c.text).join("");
    expect(text).toContain("Theme not saved");
    expect(text).toContain("--text-muted");
    expect(readFileSync(file("Agent"), "utf8")).toBe(before);
  });
});
