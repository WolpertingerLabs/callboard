/**
 * The admin dashboard (`frontend/`) uses react-router v7 from the
 * `react-router` package. `react-router-dom` is v7's re-export shim (gone in
 * v8), and a stale import or `vi.mock` of it would pull in a second router or
 * silently stop applying. The frontend has no lint or tests of its own, so
 * this lives here.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const FRONTEND_SRC = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'frontend',
  'src',
);

const SOURCE_EXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return SOURCE_EXT.test(entry.name) ? [full] : [];
  });
}

// Any module specifier: import/export … from, import(), require(), vi.mock().
const STALE_SPECIFIER = /(['"`])react-router-dom(\/[^'"`]*)?\1/;

/** Routers that take `useTransitions`; v6's synchronous updates need it `false`. */
const ROUTERS = new Set(['BrowserRouter', 'MemoryRouter', 'HashRouter']);

interface RouterUse {
  file: string;
  line: number;
  router: string;
  pinned: boolean;
}

/** Every JSX `<BrowserRouter>`/`<MemoryRouter>`/`<HashRouter>` in `text`, comments excluded. */
function routerUses(file: string, text: string): RouterUse[] {
  const kind = /\.(tsx|jsx)$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const found: RouterUse[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(source);
      const router = tag.split('.').pop() ?? tag;
      if (ROUTERS.has(router)) {
        const pinned = node.attributes.properties.some(
          (attr) =>
            ts.isJsxAttribute(attr) &&
            attr.name.getText(source) === 'useTransitions' &&
            attr.initializer !== undefined &&
            ts.isJsxExpression(attr.initializer) &&
            attr.initializer.expression?.kind === ts.SyntaxKind.FalseKeyword,
        );
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        found.push({ file, line: line + 1, router, pinned });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe('frontend router imports', () => {
  const files = sourceFiles(FRONTEND_SRC);

  it('finds the frontend sources', () => {
    expect(files.length).toBeGreaterThan(10);
  });

  it('never names react-router-dom', () => {
    const offenders = files
      .filter((file) => STALE_SPECIFIER.test(fs.readFileSync(file, 'utf8')))
      .map((file) => path.relative(FRONTEND_SRC, file));
    expect(offenders).toEqual([]);
  });

  it("keeps v6's synchronous location updates on every router", () => {
    const uses = files.flatMap((file) =>
      routerUses(path.relative(FRONTEND_SRC, file), fs.readFileSync(file, 'utf8')),
    );
    // The app's own router, so a rename can't leave this checking nothing.
    expect(uses.some((u) => u.file === 'main.tsx' && u.router === 'BrowserRouter')).toBe(true);
    const unpinned = uses.filter((u) => !u.pinned).map((u) => `${u.file}:${u.line} ${u.router}`);
    expect(unpinned).toEqual([]);
  });
});

describe('routerUses', () => {
  const pinned = (text: string) => routerUses('x.tsx', text).map((u) => u.pinned);

  it('accepts the flag among other props, in any order', () => {
    expect(
      pinned('<BrowserRouter future={{}} useTransitions={false} basename="/a">x</BrowserRouter>'),
    ).toEqual([true]);
    expect(pinned('<MemoryRouter useTransitions={false} initialEntries={["/"]} />')).toEqual([
      true,
    ]);
  });

  it('rejects a missing, true or non-literal flag', () => {
    expect(pinned('<BrowserRouter>x</BrowserRouter>')).toEqual([false]);
    expect(pinned('<HashRouter useTransitions={true} />')).toEqual([false]);
    expect(pinned('<HashRouter useTransitions />')).toEqual([false]);
    expect(pinned('<BrowserRouter useTransitions={flag}>x</BrowserRouter>')).toEqual([false]);
  });

  it('ignores routers inside comments', () => {
    const text = [
      '// <BrowserRouter>',
      '/* <MemoryRouter> */',
      'const a = <>{/* <BrowserRouter useTransitions={false}> */}<BrowserRouter>x</BrowserRouter></>;',
    ].join('\n');
    expect(routerUses('x.tsx', text).map((u) => [u.line, u.pinned])).toEqual([[3, false]]);
  });

  it('sees namespaced routers', () => {
    expect(pinned('<RR.MemoryRouter>x</RR.MemoryRouter>')).toEqual([false]);
  });
});
