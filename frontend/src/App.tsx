import { useState, useEffect, useCallback } from "react";
import { BrowserRouter, Routes, Route, Navigate, matchPath } from "react-router";
import SplitLayout from "./components/SplitLayout";
import Login from "./pages/Login";
import ArtifactPage from "./pages/ArtifactPage";
import { ARTIFACT_STANDALONE_ROUTE } from "./components/artifactStandalone";
import CodeLoginModal from "./components/CodeLoginModal";
import StaleBundleBanner from "./components/StaleBundleBanner";
import { SessionProvider } from "./contexts/SessionContext";
import { SpaceProvider } from "./contexts/SpaceContext";
import { useVisualViewportHeight } from "./hooks/useVisualViewportHeight";
import { clearGitRequestCache } from "./components/git/useGitRequest";
import { clearGitPageCache } from "./pages/Git";
import { checkClaudeStatus, type ClaudeAuthStatus } from "./api";
import { getThemeMode, getCustomThemeName } from "./utils/localStorage";
import { performLogout } from "./utils/logout";
import { getTheme } from "./api";
import type { ThemeMode } from "./utils/localStorage";
import type { CustomTheme } from "./api";

let cachedCustomTheme: CustomTheme | null = null;

function applyTheme(mode: ThemeMode) {
  const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  const resolved = mode === "system" ? (prefersDark ? "dark" : "light") : mode;
  document.documentElement.dataset.theme = resolved;

  const root = document.documentElement;
  const customName = getCustomThemeName();

  if (!customName) {
    // Clear any custom properties that were previously set
    if (cachedCustomTheme) {
      const vars = { ...cachedCustomTheme.dark, ...cachedCustomTheme.light };
      for (const key of Object.keys(vars)) {
        root.style.removeProperty(`--${key}`);
      }
      cachedCustomTheme = null;
    }
    return;
  }

  if (cachedCustomTheme && cachedCustomTheme.name === customName) {
    applyCustomThemeVars(cachedCustomTheme, resolved);
    return;
  }

  getTheme(customName)
    .then((theme) => {
      cachedCustomTheme = theme;
      applyCustomThemeVars(theme, resolved);
    })
    .catch(() => {
      cachedCustomTheme = null;
    });
}

/**
 * Write one mode's theme variables as inline styles on <html>.
 *
 * **Clearing the other mode first is the load-bearing half.** These are inline
 * styles, so they beat both `:root` and `[data-theme="light"]` — which is how a
 * custom theme works at all, and also how it breaks. Nothing requires the two
 * modes to define the same keys: only five are checked for at generation time,
 * and the theme surface filter runs over each mode independently. So a theme
 * whose `dark` names `--warning` and whose `light` does not used to leave the
 * dark `--warning` sitting inline after a switch to light, where it outranked
 * the light stylesheet value that should have taken over.
 *
 * That is not a cosmetic gap: the contrast engine models light mode as
 * `{...BUILTIN.light, ...theme.light}`, so a leaked dark value is a colour it
 * never measured. A theme audited clean could render sub-AA, and the audit would
 * have no way to know. Exported for the test that pins it.
 */
export function applyCustomThemeVars(theme: CustomTheme, resolvedMode: string) {
  const root = document.documentElement;
  const vars = resolvedMode === "light" ? theme.light : theme.dark;
  const other = resolvedMode === "light" ? theme.dark : theme.light;
  for (const key of Object.keys(other)) {
    if (!(key in vars)) root.style.removeProperty(`--${key}`);
  }
  for (const [key, value] of Object.entries(vars)) {
    root.style.setProperty(`--${key}`, value);
  }
}

/** Force-reload the custom theme from server (after create/edit/delete). */
export function reloadCustomTheme() {
  // Clean up old theme vars before clearing cache
  // (applyTheme's cleanup relies on cachedCustomTheme, so do it here first)
  if (cachedCustomTheme) {
    const root = document.documentElement;
    const vars = { ...cachedCustomTheme.dark, ...cachedCustomTheme.light };
    for (const key of Object.keys(vars)) {
      root.style.removeProperty(`--${key}`);
    }
  }
  cachedCustomTheme = null;
  applyTheme(getThemeMode());
}

export default function App() {
  // Size the app to the visual viewport so the mobile keyboard doesn't cover the composer.
  useVisualViewportHeight();

  const [authed, setAuthed] = useState<boolean | null>(null);
  const [serverError, setServerError] = useState("");

  // Claude Code login state (default true to prevent flash)
  const [claudeLoggedIn, setClaudeLoggedIn] = useState(true);
  const [claudeStatus, setClaudeStatus] = useState<ClaudeAuthStatus | undefined>(undefined);
  const [showClaudeModal, setShowClaudeModal] = useState(false);

  // Theme management
  useEffect(() => {
    applyTheme(getThemeMode());

    const onThemeChange = () => applyTheme(getThemeMode());
    window.addEventListener("theme-change", onThemeChange);

    const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
    const onSystemChange = () => {
      if (getThemeMode() === "system") applyTheme("system");
    };
    mediaQuery.addEventListener("change", onSystemChange);

    return () => {
      window.removeEventListener("theme-change", onThemeChange);
      mediaQuery.removeEventListener("change", onSystemChange);
    };
  }, []);

  useEffect(() => {
    fetch("/api/auth/check", { credentials: "include" })
      .then((r) => r.json())
      .then((d) => {
        setAuthed(d.authenticated);
        if (d.error) setServerError(d.error);
      })
      .catch(() => setAuthed(false));
  }, []);

  // Check Claude Code auth status after Callboard login
  useEffect(() => {
    if (!authed) return;

    checkClaudeStatus()
      .then((status) => {
        setClaudeLoggedIn(status.loggedIn);
        setClaudeStatus(status);
        // Not over the standalone artifact page: it runs no chats, and a
        // sessionStorage dismissal would not survive into the next tab it opens in.
        if (!status.loggedIn && !matchPath(ARTIFACT_STANDALONE_ROUTE, window.location.pathname)) {
          // Show modal unless dismissed this session
          try {
            if (!sessionStorage.getItem("claude-login-dismissed")) {
              setShowClaudeModal(true);
            }
          } catch {
            setShowClaudeModal(true);
          }
        }
      })
      .catch(() => {
        // If check fails, don't block the user — just skip the modal
      });
  }, [authed]);

  const handleClaudeStatusChange = useCallback((status: ClaudeAuthStatus) => {
    setClaudeLoggedIn(status.loggedIn);
    setClaudeStatus(status);
  }, []);

  const handleShowClaudeModal = useCallback(() => {
    setShowClaudeModal(true);
  }, []);

  const handleCloseClaudeModal = useCallback(() => {
    setShowClaudeModal(false);
  }, []);

  if (authed === null) return null; // loading

  if (!authed) return <Login onLogin={() => setAuthed(true)} serverError={serverError} />;

  const handleLogout = () => {
    // Logging out does not reload the page, so anything a module remembers
    // for the tab would still be there for the next login: forget it here.
    const signedOut = () => {
      clearGitRequestCache();
      clearGitPageCache();
      setAuthed(false);
    };
    // A refused logout leaves the session valid, so the tab stays signed in
    // and says why rather than showing the login page. See utils/logout.ts.
    void performLogout().then((result) => {
      if (result.signedOut) signedOut();
      else window.alert(result.error);
    });
  };

  return (
    <SessionProvider>
      {/* useTransitions={false}: location updates apply at once, as in v6, not in a
          React transition (v7's default). Chat's view key, the aside panel's
          navigation and SpaceContext's POP handling were written against that
          timing; tests get the same through testing/router.tsx. */}
      <BrowserRouter useTransitions={false}>
        {/* Inside the router: the active space lives in ?space= and follows /chat/:id. */}
        <SpaceProvider>
          <Routes>
            {/* Existing chat routes */}
            <Route path="/" element={<SplitLayout onLogout={handleLogout} claudeLoggedIn={claudeLoggedIn} onShowClaudeModal={handleShowClaudeModal} />} />
            <Route
              path="/chat/new"
              element={<SplitLayout onLogout={handleLogout} claudeLoggedIn={claudeLoggedIn} onShowClaudeModal={handleShowClaudeModal} />}
            />
            <Route
              path="/chat/:id"
              element={<SplitLayout onLogout={handleLogout} claudeLoggedIn={claudeLoggedIn} onShowClaudeModal={handleShowClaudeModal} />}
            />
            <Route
              path="/settings"
              element={<SplitLayout onLogout={handleLogout} claudeLoggedIn={claudeLoggedIn} onShowClaudeModal={handleShowClaudeModal} />}
            />
            <Route
              path="/settings/:tab"
              element={<SplitLayout onLogout={handleLogout} claudeLoggedIn={claudeLoggedIn} onShowClaudeModal={handleShowClaudeModal} />}
            />

            {/* Git branches overview - rendered inside SplitLayout */}
            <Route path="/git" element={<SplitLayout onLogout={handleLogout} claudeLoggedIn={claudeLoggedIn} onShowClaudeModal={handleShowClaudeModal} />} />
            {/* The old Board tab's address, kept so bookmarks land on its successor */}
            <Route path="/board" element={<Navigate to="/git" replace />} />

            {/* Agent routes - rendered inside SplitLayout */}
            <Route path="/agents" element={<SplitLayout onLogout={handleLogout} claudeLoggedIn={claudeLoggedIn} onShowClaudeModal={handleShowClaudeModal} />} />
            <Route
              path="/agents/new"
              element={<SplitLayout onLogout={handleLogout} claudeLoggedIn={claudeLoggedIn} onShowClaudeModal={handleShowClaudeModal} />}
            />
            <Route
              path="/agents/:alias/*"
              element={<SplitLayout onLogout={handleLogout} claudeLoggedIn={claudeLoggedIn} onShowClaudeModal={handleShowClaudeModal} />}
            />

            {/* One artifact filling the window, outside the app chrome. Logged out, the
              Login screen renders in place at this same URL, so signing in lands here. */}
            <Route path={ARTIFACT_STANDALONE_ROUTE} element={<ArtifactPage />} />
          </Routes>
        </SpaceProvider>
      </BrowserRouter>
      <CodeLoginModal isOpen={showClaudeModal} onClose={handleCloseClaudeModal} onStatusChange={handleClaudeStatusChange} status={claudeStatus} />
      {/* Outside the router on purpose: the news that the daemon moved is not
          about the route, and navigating should not re-mount (or clear) it. */}
      <StaleBundleBanner />
    </SessionProvider>
  );
}
