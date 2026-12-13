/**
 * The frontend uses `react-router` (v7), not `react-router-dom`.
 *
 * - A `vi.mock` of react-router-dom left behind mocks a module nothing
 *   imports any more, so it silently stops applying and the test runs against
 *   the real router. Nothing in src may name `react-router-dom` as a module.
 * - Tests take MemoryRouter from `testing/router.tsx`, which pins the same
 *   navigation timing App.tsx gives its BrowserRouter (`useTransitions={false}`).
 *   react-router's own MemoryRouter would quietly test different timing.
 *
 * Module specifiers are read from the parsed source, so a comment or a string
 * fixture that mentions the old package is not a hit.
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import pkg from "../package.json";

const SRC = __dirname;
const OLD_PACKAGE = "react-router-dom";
const isOldPackage = (specifier: string) => specifier === OLD_PACKAGE || specifier.startsWith(`${OLD_PACKAGE}/`);
const ROUTER_MEMORY_IMPORT = /import\s*\{[^}]*\bMemoryRouter\b[^}]*\}\s*from\s*["']react-router["']/;
const HELPER = join("testing", "router.tsx");
/** `vi.<name>(specifier, …)` calls whose first argument names a module. */
const VI_MODULE_CALLS = new Set(["mock", "doMock", "unmock", "doUnmock", "importActual", "importMock"]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sourceFiles(full);
    return /\.(tsx?|mts|cts)$/.test(entry.name) ? [full] : [];
  });
}

/** Every module specifier in the file: import/export … from, import(), require(), and vi.mock & co. */
function moduleSpecifiers(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found: string[] = [];
  const literal = (node: ts.Node | undefined) => {
    if (node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))) found.push(node.text);
  };
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) literal(node.moduleSpecifier);
    else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const isModuleCall =
        callee.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(callee) && callee.text === "require") ||
        (ts.isPropertyAccessExpression(callee) &&
          ts.isIdentifier(callee.expression) &&
          callee.expression.text === "vi" &&
          VI_MODULE_CALLS.has(callee.name.text));
      if (isModuleCall) literal(node.arguments[0]);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) literal(node.argument.literal);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const files = sourceFiles(SRC).map((file) => ({ rel: file.slice(SRC.length + 1), text: readFileSync(file, "utf8") }));

describe("router imports", () => {
  it("never name react-router-dom as a module", () => {
    // Only a file that contains the name can name it as a module; parsing the rest
    // (hundreds of files) took ~9s under CI coverage and timed the test out.
    const candidates = files.filter((f) => f.text.includes(OLD_PACKAGE));
    expect(candidates.filter((f) => moduleSpecifiers(f.rel, f.text).some(isOldPackage)).map((f) => f.rel)).toEqual([]);
    expect(Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })).not.toContain(OLD_PACKAGE);
  });

  it("catches the shapes a stale reference takes, and ignores comments and fixtures", () => {
    const hits = (text: string) => moduleSpecifiers("probe.tsx", text).filter(isOldPackage).length;
    expect(hits(`import { Link } from "${OLD_PACKAGE}";`)).toBe(1);
    expect(hits(`vi.mock("${OLD_PACKAGE}", () => ({}));`)).toBe(1);
    expect(hits(`vi.mock(\`${OLD_PACKAGE}\`, async (o) => ({ ...(await o<typeof import("${OLD_PACKAGE}")>()) }));`)).toBe(2);
    expect(hits(`const m = await vi.importActual('${OLD_PACKAGE}/dom');`)).toBe(1);
    expect(hits(`// was "${OLD_PACKAGE}"\n/* "${OLD_PACKAGE}" */\nexpect(cmd).toContain("${OLD_PACKAGE}");`)).toBe(0);
  });

  it("take MemoryRouter from testing/router.tsx", () => {
    expect(files.filter((f) => f.rel !== HELPER && ROUTER_MEMORY_IMPORT.test(f.text)).map((f) => f.rel)).toEqual([]);
  });
});
