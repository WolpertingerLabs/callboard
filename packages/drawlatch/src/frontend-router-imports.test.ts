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

const FRONTEND_SRC = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'frontend',
  'src',
);

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx|js|jsx|mts|cts)$/.test(entry.name) ? [full] : [];
  });
}

// Any module specifier: import/export … from, import(), require(), vi.mock().
const STALE_SPECIFIER = /(['"`])react-router-dom(\/[^'"`]*)?\1/;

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

  it("keeps v6's synchronous location updates on the app's router", () => {
    const main = fs.readFileSync(path.join(FRONTEND_SRC, 'main.tsx'), 'utf8');
    expect(main).toMatch(/<BrowserRouter\s+useTransitions=\{false\}\s*>/);
  });
});
