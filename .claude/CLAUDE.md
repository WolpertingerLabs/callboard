# Callboard

User-facing setup, CLI, configuration and scripts are in `README.md`. This file covers what a contributor needs on top of that.

## Development

- When running the development server, always run it in the background using `run_in_background: true` so you can test the functionality while it's running.
- `npm run dev` uses `CALLBOARD_DATA_DIR=$HOME/.callboard-dev` and needs `DEV_PORT_SERVER=3002` in the root `.env` (see README → Development).
- Production runs on port 8000 by default and is managed with `callboard start|stop|restart|status|logs|config`.

## Linting and tests

- `npm run lint` / `lint:fix` lint only **staged** files (used in workflows). `npm run lint:all` / `lint:all:fix` lint the whole project.
- Run vitest from the repo root. Backend tests import `shared` from `shared/dist`, so run `npm run build:shared` after editing `shared/types`.

## drawlatch (`packages/drawlatch`)

Drawlatch's source lives here as an npm workspace, imported with full history from the standalone repo (`git subtree`, merge `911f37ab`). Unlike computer-use, it is not bundled: it is a real dependency, published to npm on its own as `@wolpertingerlabs/drawlatch`, and callboard's tarball installs it from the registry.

- **Its own style.** Drawlatch keeps its own eslint and prettier config (single quotes, width 100). Don't restyle it to callboard's. Root prettier tooling picks up `packages/drawlatch/.prettierrc` per file; the root `.prettierignore` limits it to what drawlatch's own `format` script covers (`src/**/*.ts` and top-level `*.{json,ts,js}`), so keep the two in step. The root `eslint.config.js` and `vitest.config.ts` ignore `packages/drawlatch/**`; lint and test it with `npm run lint:drawlatch` / `npm run test:drawlatch` (both in CI, and `npm test` includes the latter).
- **Build before you look.** Backend and dev resolve drawlatch through `node_modules/@wolpertingerlabs/drawlatch` → `packages/drawlatch` and run its built `dist/`. After editing drawlatch source, `npm run build:drawlatch`; `tsx watch` won't do it.
- **One version.** Root `package.json`'s `version` is the only one you edit: `npm version <v>` at the root, or edit it and run `npm run version:sync`. `scripts/versions.mjs` (the root `version` lifecycle script) writes it into drawlatch's and computer-use's `version`, both exact drawlatch pins (root and `backend/package.json`, no `^`), computer-use's `docker/package-lock.json` and the root lockfile. The root `.npmrc` (`git-tag-version=false`) stops `npm version` from committing or tagging. `deps:check` fails on any disagreement. Never `npm version -w` or `--workspaces`: `-w` fails with ETARGET, and `--workspaces` adds a `version` to every private workspace. The sandbox image's version label comes from the build arguments, not the Dockerfile, and its content digest ignores the version, so a bump alone doesn't mark images out of date.
- **The sandbox image's lockfile.** computer-use's `docker/package-lock.json` is its own lockfile, used by the image's `npm ci`. After bumping a computer-use dependency, or when the root lockfile moves zod or the MCP SDK, run `npm run deps:docker-lock` to regenerate it. `deps:check` fails until it matches.
- **Shared lint tooling.** drawlatch's typed lint resolves the root-hoisted `eslint` / `typescript-eslint`, not the versions its own `package.json` names, so bumping callboard's lint tooling can break `lint:drawlatch` (the 8.54 → 8.61 move flagged 22 errors). Run `npm run lint:drawlatch` after any such bump.
- **Releases** go through CI only (`.github/workflows/publish.yml`, see README → Releasing), never `npm publish` from a checkout. drawlatch must be on npm before callboard: `npm run deps:check:registry` (`check-published-deps.mjs --registry`, Node built-ins and `npm` only) fails otherwise, and always checks. `prepublishOnly` runs it with `--prepublish`, which alone honours `CALLBOARD_SKIP_REGISTRY_CHECK=1`: the workflow's gate sets that, because it runs before drawlatch is published, and the publish job runs `deps:check:registry` itself after publishing drawlatch and before publishing callboard. Anything else that runs `prepublishOnly` without the variable (a manual publish or `npm publish --dry-run`) gets the check. `npm run reload` is for installing locally; it always uses the workspace drawlatch. Every release decision is in `scripts/release-plan.mjs` and its tests. The release helpers `scripts/publish-tarball.sh` (publish job) and `scripts/push-release-tag.sh` (tag job) are idempotent (they skip a version already published from this commit, or a tag already at the right commit), so that "Re-run failed jobs" can finish a release. Every release publishes both packages at the shared version and tags the commit `v<V>`. A partial release finishes by re-running the failed run within 30 days (a re-run keeps its commit), or with a new dispatch while `main` hasn't moved; once it has, only a re-run or a version bump will.
- **Never rebase across the import merge**, and never squash- or rebase-merge a branch that contains it: that replays drawlatch's commits at the repo root. Bring `main` into a branch with `git merge`.
- **History.** `git log -- packages/drawlatch/<file>` stops at the import merge. For older history: `git log 911f37ab^2 -- <path without the packages/drawlatch/ prefix>`. `git blame` follows through on its own.

## Wire compatibility

`shared/types/stream.ts` is a published interface, not an internal type — a browser tab can be running a bundle older than the daemon it is talking to. The authoritative rules and their reasoning are the doc-comment block at the top of that file. The short version:

- Fields are added, never removed, never renamed.
- Optional never becomes required.
- New `type`/enum values are gated behind a capability — `session.supports(CLIENT_CAPS.someCapability)`, from `shared/types/protocol.ts`.
- The semantics of an existing field never change. New meaning → new field.

The asymmetry that keeps this cheap: **adding an optional field needs no gate** (old clients ignore keys they don't know), but **adding an enum value does** (an old client hits its `switch` default and drops the event entirely). Reach for a new optional field first.

Enforced by `shared/types/stream.test.ts` against the committed `wire-surface.snapshot.json`. A failure there means the wire surface changed; read the rules before regenerating the snapshot.

## Settings access — `resolveEffectiveSettings`

Anything that sends work to a model provider gets its endpoint, credentials, prompt-cache switch and default models from `resolveEffectiveSettings(scope)` (`backend/src/services/effective-settings.ts`), never from `getAgentSettings()`. The scope says whose work it is: `background`, `new-chat` (with the provider), or `chat` (with its metadata). The helpers that read those fields (`getApiEnvOverrides`, the OpenRouter-routing predicates, `resolveCodexExecutionRoute`, reasoning resolution, `quickCompletion`, `runChatModelCompletion`, …) require the branded `EffectiveSettings`, so a call site that skips the scope fails to compile. Resolve once per unit of work (`sendMessage` does it once per turn) and pass it down. An unreadable settings file fails closed: `resolveEffectiveSettings` throws `SettingsUnreadableError` for `chat` and `new-chat`, and for `background` unless the caller passes `ifUnreadable: "defaults"`, which is only for work that sends no content to a provider (status cards, catalog listings). Writes refuse too: every read-modify-write in `agent-settings.ts` goes through `loadSettingsForWrite()` (saving the fallback would wipe the stored settings), and only a missing path counts as absent (a dangling symlink or EACCES is unreadable; only `PUT /api/agent-settings` may save through a dangling link). Read errors are reduced by `describeSettingsReadError` so no file contents reach a response or log. A call made on a chat's behalf (its title, review or summary) uses that chat's scope. `settings-access.test.ts` lists the few files allowed to read the stored settings directly, for global settings such as proxy, auth and binaries. Per-chat API profiles (`plans/api-config-profiles.md`) build on this.

**API profiles** (`plans/api-config-profiles.md`) are what the scope selects. Each provider's top-level fields are its Default profile. Named profiles (`apiProfiles`, listed per provider in `API_PROFILE_FIELDS`) replace *all* of that provider's fields, so a blank field stays blank and is never filled from Default. A chat stores its profile as `metadata.apiProfileId` only when it isn't Default. A missing profile throws `ApiProfileMissingError` and never falls back. A new `AgentSettings` field fails to compile until it's added to `API_PROFILE_FIELDS` or `GLOBAL_SETTING_FIELDS`. Profile credentials are masked per profile, and a mask is only resolved against the same field of the same profile (`routes/api-profiles.ts`). A chat on a named profile never takes a credential or endpoint from the daemon's environment, Claude Code's settings files or another harness: every route variable present is blanked by pattern (`isClaudeRouteVar` / `isCodexRouteVar` in `agent-settings.ts`, checked against the bundled CLI by `claude-route-vars.test.ts`), both in the process env and as flag-level `--settings` (`api-profile-spawn.ts`, which also pins the daemon's proxies, prompt-content telemetry off and no credential helpers). Its content never leaves the profile implicitly: a hand-off to another engine, a fork, a job step or an agent tool needs an explicit `apiProfile`, and MCP tools never switch a chat's profile. A named profile is `contentPolicy: "contained"` by default: an agent's hand-offs from it must stay on it or its `allowedHandoffProfiles` (`api_profile_contained`), chats it hands content to carry `metadata.contentOrigin` so the policy follows the content, and MCP tools that read another chat's content (`readRefusal`) respect it too (plan §12).

**OpenRouter model lists** are per key (`plans/openrouter-per-key-models.md`). To *offer* models or pick a default, go through `openrouter-surface-models.ts`, which fetches `/models/user` with the key of the engine and profile in question and labels the public list as `list: "public"` when it can't. `openRouterModelSource` is the only place that pairs a key with a host. *Facts* about a model already chosen (reasoning efforts) come from the public catalog (`openrouter-models.ts`), which never sends a key. No list validates or changes a saved model. In the UI, every model picker passes the API profile its work will run with (`""` = the active one, `null` = not known yet, which shows "Loading…" and no list; get it from `settledApiProfile`, which means loading only: a failed profile listing falls back, and a native engine's list needs no wait), `modelPickerSource` decides between the OpenRouter and native list, every list renders through the one `ModelCombobox` so the input never remounts when its list changes, and `useModelCatalog` keys each per-key list by surface and profile, so one key's list never shows under another. Never log an error from a keyed fetch: `fetch` quotes a bad header value, i.e. the key.

## Workspace keying — `cwd` vs `workspaceId`

A **workspace** (`shared/types/workspace.ts`, `~/.callboard/workspaces/`) is where work happens: a `cwd`, its git isolation, and its lifecycle. Several workspaces may share one `cwd`; that is supported, not a bug. Everything cached, stored or keyed belongs on exactly one side of this line:

- Anything the **directory** determines keys on `cwd` — git status, diff, file contents, branch list, worktree resolution, file-explorer listings, folder trust for repo Claude config (`backend/src/services/repo-config-trust.ts`). Two workspaces on one checkout seeing the same git state is _correct_.
- Anything the **workspace** owns keys on `workspaceId` — drafts, view state, composer attachments, per-context UI, diff-mode overrides, expand/collapse state.

**Do not collapse the two.** Re-keying a directory-backed query by workspace makes two views of one git tree disagree; re-keying owned state by path leaks it between workspaces on the same folder.

Two corollaries:

- `workspaceId` is **opaque**. Never parse it back into a path, and never assume a chat has one: workspace records are only written when a chat starts in a worktree, so most chats are path-only. Prefer the workspace when present and fall back to `folder`/`displayFolder` when absent.
- **Listings of directories key on the directory.** `viewForDirectory` in `backend/src/services/workspace-views.ts` resolves one `cwd` to one view, with the workspace record supplying identity only when exactly one record claims it. Grouping a directory listing by `Chat.workspaceId` would split a folder's chats across identically named rows for every chat that predates its workspace record.

## Theming

Every colour, shadow and visual token in the UI is a CSS custom property.

- **Definitions:** `frontend/src/index.css` — `:root` (dark, the default) and `[data-theme="light"]`, in commented sections. That file is the authoritative list of variables.
- **Application:** `applyTheme()` in `frontend/src/App.tsx` sets `data-theme` on `<html>`; the mode (`"light" | "dark" | "system"`) is stored via `frontend/src/utils/localStorage.ts` and chosen in `frontend/src/pages/settings/GeneralSettings.tsx`.
- **Custom themes:** files in `~/.callboard/themes/`. A theme may define any subset of the literal-valued variables (`THEME_VARIABLE_NAMES` in `backend/src/services/theme-variables.ts`); anything it omits inherits from `index.css`, and derived (`var()`/`color-mix()`) variables are filtered out. Every write goes through `backend/src/services/theme-write.ts`, which checks WCAG AA contrast (only the HTTP API can opt out).

Rules for components:

- **Never hardcode colours** (`#fff`, `rgba(...)`, etc.) in `.tsx` files. Use `var(--name)`. The one exception is `TEAM_COLORS` in `MessageBubble.tsx`, 16 fixed identity colours.
- Use `var(--text-on-accent)` for text on accent backgrounds, `var(--shadow-*)` for box-shadows and `var(--overlay-bg)` for overlays.
- To add a colour, define the variable in both `:root` and `[data-theme="light"]`, then mirror it in `BUILTIN_PALETTE` (`backend/src/services/theme-contrast-palette.ts`) and, if its value is a literal, `THEME_VARIABLE_NAMES`. `backend/src/services/theme-contrast.stylesheet.test.ts` fails until they match — it is a backend test, so a frontend-only run won't catch it.
- Diff styles use `var(--diff-*)`, which already change per theme; no light-mode override selectors are needed.
