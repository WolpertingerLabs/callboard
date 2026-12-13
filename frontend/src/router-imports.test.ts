/**
 * The frontend uses `react-router` (v7), not `react-router-dom`.
 *
 * - A `vi.mock` of react-router-dom left behind mocks a module nothing
 *   imports any more, so it silently stops applying and the test runs against
 *   the real router. Nothing in src may name `react-router-dom` as a module.
 * - Tests take MemoryRouter from `testing/router.tsx`, which pins the same
 *   navigation timing App.tsx gives its BrowserRouter (`useTransitions={false}`).
 *   react-router's own MemoryRouter would quietly test different timing.
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pkg from "../package.json";

const SRC = __dirname;
const OLD_PACKAGE = ["react", "router", "dom"].join("-");
/** The old package (or a subpath) as a quoted module specifier: import, export, vi.mock, import(). */
const OLD_SPECIFIER = new RegExp(`["']${OLD_PACKAGE}(?:/[^"']*)?["']`);
const ROUTER_MEMORY_IMPORT = /import\s*\{[^}]*\bMemoryRouter\b[^}]*\}\s*from\s*["']react-router["']/;
const HELPER = join("testing", "router.tsx");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sourceFiles(full);
    return /\.(tsx?|mts|cts)$/.test(entry.name) ? [full] : [];
  });
}

const files = sourceFiles(SRC).map((file) => ({ rel: file.slice(SRC.length + 1), text: readFileSync(file, "utf8") }));

describe("router imports", () => {
  it("never name react-router-dom as a module", () => {
    expect(files.filter((f) => OLD_SPECIFIER.test(f.text)).map((f) => f.rel)).toEqual([]);
    expect(Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })).not.toContain(OLD_PACKAGE);
  });

  it("take MemoryRouter from testing/router.tsx", () => {
    expect(files.filter((f) => f.rel !== HELPER && ROUTER_MEMORY_IMPORT.test(f.text)).map((f) => f.rel)).toEqual([]);
  });
});
