import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, unlinkSync } from "fs";
import { join } from "path";
import { DATA_DIR } from "../utils/paths.js";
import { createLogger } from "../utils/logger.js";
import type { CustomTheme, ThemeListItem } from "shared/types/index.js";
import { auditTheme } from "./theme-contrast.js";
import { withoutUnsafeThemeValues } from "./theme-variables.js";
import { assertSafeThemeValues } from "./theme-write.js";

const log = createLogger("theme-file-service");
const THEMES_DIR = join(DATA_DIR, "themes");

function ensureThemesDir(): void {
  if (!existsSync(THEMES_DIR)) {
    mkdirSync(THEMES_DIR, { recursive: true });
  }
}

function sanitizeFilename(name: string): string {
  return name.replace(/[^a-zA-Z0-9_\- ]/g, "").trim();
}

function themePath(name: string): string {
  return join(THEMES_DIR, `${sanitizeFilename(name)}.json`);
}

/**
 * A theme read from disk, minus any value that could make the browser fetch
 * something (see `isUnsafeThemeValue`). Every write path refuses those, but a
 * file written before that rule, or edited by hand, may still carry one. The
 * offending variables are dropped with a warning and the rest of the theme is
 * kept: they fall back to the built-in value, the same as any variable a
 * theme leaves out.
 */
function loadedTheme(theme: CustomTheme, file: string): CustomTheme {
  const dark = withoutUnsafeThemeValues(theme.dark);
  const light = withoutUnsafeThemeValues(theme.light);
  const removed = [...new Set([...dark.removed, ...light.removed])];
  if (removed.length === 0) return theme;
  log.warn(`Theme file "${file}": ignoring ${removed.length} variable(s) whose value could load an external resource — ${removed.join(", ")}`);
  return { ...theme, dark: dark.kept, light: light.kept };
}

class ThemeFileService {
  listThemes(): ThemeListItem[] {
    ensureThemesDir();
    try {
      const files = readdirSync(THEMES_DIR).filter((f) => f.endsWith(".json"));
      return files
        .map((f): ThemeListItem | null => {
          try {
            const content = readFileSync(join(THEMES_DIR, f), "utf8");
            const theme = loadedTheme(JSON.parse(content), f);
            return {
              name: theme.name,
              createdAt: theme.createdAt,
              updatedAt: theme.updatedAt,
              // Reported, never repaired. A stored theme is the user's; the
              // list says which pairings fall short and leaves the choice of
              // what to do about it — regenerate, edit, ignore — to them.
              contrast: auditTheme(theme),
            };
          } catch {
            return null;
          }
        })
        .filter((t): t is ThemeListItem => t !== null)
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch (err: any) {
      log.error(`Failed to list themes: ${err.message}`);
      return [];
    }
  }

  getTheme(name: string): CustomTheme | null {
    const filepath = themePath(name);
    try {
      if (!existsSync(filepath)) return null;
      const content = readFileSync(filepath, "utf8");
      return loadedTheme(JSON.parse(content), `${sanitizeFilename(name)}.json`);
    } catch (err: any) {
      log.error(`Failed to read theme "${name}": ${err.message}`);
      return null;
    }
  }

  createTheme(theme: CustomTheme): void {
    // Callers have been through prepareThemeWrite; this is the last line for any that has not.
    assertSafeThemeValues(theme.dark, theme.light);
    ensureThemesDir();
    const filepath = themePath(theme.name);
    if (existsSync(filepath)) {
      throw new Error(`Theme "${theme.name}" already exists`);
    }
    writeFileSync(filepath, JSON.stringify(theme, null, 2), "utf8");
    log.info(`Created theme "${theme.name}"`);
  }

  updateTheme(name: string, theme: CustomTheme): void {
    assertSafeThemeValues(theme.dark, theme.light);
    ensureThemesDir();
    const filepath = themePath(name);
    if (!existsSync(filepath)) {
      throw new Error(`Theme "${name}" not found`);
    }
    // If name changed, delete old file
    if (name !== theme.name) {
      unlinkSync(filepath);
    }
    const newPath = themePath(theme.name);
    writeFileSync(newPath, JSON.stringify(theme, null, 2), "utf8");
    log.info(`Updated theme "${theme.name}"`);
  }

  deleteTheme(name: string): void {
    const filepath = themePath(name);
    if (!existsSync(filepath)) {
      throw new Error(`Theme "${name}" not found`);
    }
    unlinkSync(filepath);
    log.info(`Deleted theme "${name}"`);
  }
}

export const themeFileService = new ThemeFileService();
