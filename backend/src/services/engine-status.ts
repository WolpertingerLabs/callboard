/**
 * One {@link EngineStatus} per engine, assembled from what the tree already
 * knows rather than from new probes.
 *
 * Read `shared/types/engines.ts` first for *why* this is three orthogonal facts
 * and not an "installed" boolean. This module is the assembly: every source
 * below already existed and is reused, so a status here cannot disagree with
 * what a chat actually does.
 *
 * | Fact | Source |
 * |---|---|
 * | Claude Code runtime | `getClaudeCodeExecutablePath()` — the same call `services/claude.ts` passes to the SDK |
 * | Claude Code credentials | `getSdkInfoAsync()`'s account info, + `isClaudeCodeSubscriptionRoutedThroughOpenRouter()` |
 * | Codex credentials | `getCodexAuthSource()` + `isCodexRoutedThroughOpenRouter()` / `isCodexSubscriptionRoutedThroughOpenRouter()` |
 * | Codex login CLI on PATH | `resolveBinaryPath()` (`utils/binary-path.ts`) |
 * | Bundled versions | the package's own `package.json` on disk — see {@link bundledPackageVersion} |
 * | Pinned vs ranged | callboard's own manifest — see {@link callboardDependencyRange} |
 * | Latest versions | `services/npm-registry.ts` |
 *
 * Nothing here throws. Every probe is individually guarded, because the caller
 * is a settings page: a status that says "unknown" is useful, a 500 is not.
 *
 * And "unknown" means unknown. Where callboard cannot observe a fact — an
 * embedded runtime's ambient key, say — the answer is
 * `"unknown"`, not `false`. A `false` that can never become `true` on any
 * machine is the dishonest-✓ column with its sign flipped.
 *
 * @see plans/engine-availability-and-install.md — Phase 1
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { EngineBinaryOverride, EngineCredentials, EngineInstallCapability, EngineStatus, EngineVersionDrift } from "shared/types/index.js";
import { getCodexAuthSource, isCodexRoutedThroughOpenRouter, isCodexSubscriptionRoutedThroughOpenRouter } from "../agents/adapters/codex/codexAuth.js";
import { DEFAULT_PI_PROVIDER_ID } from "../agents/adapters/pi/optionsAdapter.js";
import { createLogger } from "../utils/logger.js";
import { resolveEffectiveSettings, type EffectiveSettings } from "./effective-settings.js";
import { getCodexExecutableOverride, isClaudeCodeRoutedThroughOpenRouter, isClaudeCodeSubscriptionRoutedThroughOpenRouter } from "./agent-settings.js";
import { resetClaudeBinaryCache, resolveClaudeBinary, type ClaudeBinaryResolution } from "./claude-binary.js";
import { EXPECTED_CODEX_CLI_VERSION } from "../agents/adapters/codex/sessionParser.js";
import { bundledPackageVersion as readPackageVersion } from "../utils/package-version.js";
import { binaryVersion, resetBinaryVersionCache } from "../utils/binary-version.js";
import { resetBinaryPathCache, resolveBinaryPath, type BinaryPathCheck } from "../utils/binary-path.js";
import { installGuidanceFor } from "./engine-install-recipes.js";
import { getLatestVersions, isNewerVersion } from "./npm-registry.js";
import { forceRefreshSdkInfo, getSdkInfoAsync, refreshSdkInfoCache } from "./sdk-info.js";
import { lastUnprotectedCodexChat, probeCodexSandboxProfile, resetCodexSandboxProbe } from "./codex-sandbox-probe.js";
import { CONTROL_PATHS_UNPROTECTED } from "./protected-paths.js";

const log = createLogger("engine-status");

// ── Package versions ────────────────────────────────────────────────

/**
 * Version of an installed npm package, read from its manifest on disk.
 *
 * Moved to `utils/package-version.ts` in Phase 4 so the Codex adapter can use
 * the same implementation without an adapter→service→adapter cycle; re-exported
 * here because this module's callers and its test suite have always reached for
 * it under this name. The reasoning for why `require("<pkg>/package.json")` does
 * not work — and the dead drift check that proved it — lives on the util.
 */
export { bundledPackageVersion } from "../utils/package-version.js";

/**
 * The version range callboard's own manifest declares for a dependency.
 *
 * This is what separates "a newer release exists and a Callboard update will
 * bring it" from "a newer release exists and Callboard is pinned to this one
 * until a maintainer moves the pin".
 * `@earendil-works/pi-coding-agent` is pinned *exactly*; `@openai/codex-sdk`
 * carries a caret. Stating the wrong one of those as a remedy is worse than
 * stating no remedy — see Decision 2 in the plan.
 *
 * Walks up from this module looking for callboard's own `package.json` (which
 * is one layout in a workspace checkout and another under a global install, so
 * a fixed `../..` is not enough). Returns `undefined` if it cannot be found or
 * the package is not a declared dependency.
 */
let callboardManifestCache: Record<string, string> | null | undefined;
function callboardDependencies(): Record<string, string> | null {
  if (callboardManifestCache !== undefined) return callboardManifestCache;

  callboardManifestCache = null;
  try {
    let dir = dirname(fileURLToPath(import.meta.url));
    for (let depth = 0; depth < 8; depth++) {
      const manifest = join(dir, "package.json");
      if (existsSync(manifest)) {
        const pkg = JSON.parse(readFileSync(manifest, "utf-8"));
        // Skip the workspace sub-manifests (backend/package.json) on the way up.
        if (pkg?.name === "@wolpertingerlabs/callboard") {
          callboardManifestCache = (pkg.dependencies ?? {}) as Record<string, string>;
          break;
        }
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch (err) {
    log.debug(`could not read callboard's own manifest: ${err instanceof Error ? err.message : String(err)}`);
  }
  return callboardManifestCache;
}

/**
 * The declared range for `pkg`, plus whether it pins one exact version.
 *
 * Field named to match {@link EngineRuntime} so it can be spread straight into
 * one — note that a spread bypasses TypeScript's excess-property check, so a
 * mismatched name here would be dropped silently rather than caught at compile
 * time. `engine-status.test.ts` asserts the field arrives.
 */
function callboardDependencyRange(pkg: string): { dependencyRange?: string; pinned?: boolean } {
  const declared = callboardDependencies()?.[pkg];
  if (typeof declared !== "string" || !declared.trim()) return {};
  const dependencyRange = declared.trim();
  // An exact pin is a bare version: no comparator, no wildcard, no range union.
  const pinned = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(dependencyRange);
  return { dependencyRange, pinned };
}

/**
 * Is the SDK's bundled native binary actually on disk for this platform?
 *
 * The Agent SDK ships its binary as eight **optional** per-platform
 * dependencies (`@anthropic-ai/claude-agent-sdk-linux-x64`, `-darwin-arm64`, …,
 * plus `-musl` variants on linux). Optional means skippable: `--omit=optional`,
 * a partial install, or a platform with no published package all leave the
 * bundle absent — at which point claiming Claude Code is installed is a claim
 * about a binary that is not there.
 *
 * Any matching variant counts; the SDK picks between glibc and musl itself.
 */
export function bundledClaudeBinaryPresent(): boolean {
  const candidates = [
    `${CLAUDE_AGENT_SDK_PACKAGE}-${process.platform}-${process.arch}`,
    `${CLAUDE_AGENT_SDK_PACKAGE}-${process.platform}-${process.arch}-musl`,
  ];
  return candidates.some((pkg) => readPackageVersion(pkg) !== undefined);
}

/** Forget the cached `--version` results, manifest read, and any in-flight assembly. */
export function resetEngineStatusCache(): void {
  resetBinaryVersionCache();
  callboardManifestCache = undefined;
  inFlight.clear();
}

/**
 * Forget every process-lifetime answer to "is this engine installed".
 *
 * **Four** caches memoize that question, and until Phase 2 none was reachable
 * outside its own module. That was correct while nothing could change PATH
 * under a running daemon — and it stops being correct the moment a user
 * installs something and asks Callboard to look again, which is exactly what
 * `POST /api/engines/refresh` does:
 *
 * - `utils/binary-path.ts` — the cached `which` behind Codex login detection
 *   (it began in the retired ACP harness, where it also cached vendor CLIs'
 *   `--version` output);
 * - `claude-binary.ts` — the `which claude` / well-known-directory lookup that
 *   now answers for chats, the status card, the About page and the login prompt
 *   alike. It was two caches in two modules until those two resolvers were
 *   merged;
 * - this module — the cached `claude --version` (in `utils/binary-version.ts`,
 *   which since the system-info parallelization is also what answers that
 *   endpoint's `claudeCliVersion` — so a Recheck covers a CLI upgrade for the
 *   About page too) and the manifest reads. That cache also expires on its own
 *   now, because Claude Code upgrades itself in place and About offers no
 *   Recheck of its own; dropping it here is what makes the button *immediate*
 *   rather than what makes the answer eventually right;
 * - `sdk-info.ts` — the **account info**, and this one is the reason the button
 *   was previously a lie. It is populated once at boot and invalidated from
 *   exactly one other place (the agent-settings save route), so the Credentials
 *   row could not move: a user who followed this card's own instruction to run
 *   `claude auth login` and press Recheck got "Not configured" until they
 *   restarted the daemon. Measured before the fix — three POSTs logged
 *   `Fetching SDK info` zero additional times.
 *
 * Three of the four are variable assignments. The fourth is not: `refreshSdkInfoCache`
 * spawns an Agent SDK query. That cost is accepted here and nowhere else — this
 * is an explicit button press, not a poll, and {@link refreshEngineStatuses}
 * bounds how often it can happen. Ordering matters: the executable-path cache is
 * dropped *first*, so the re-spawn uses the path the user just installed rather
 * than the one this call is invalidating.
 *
 * Fire-and-forget by design. `refreshSdkInfoCache` publishes its promise into
 * `sdk-info`'s module state synchronously, so the `getSdkInfoAsync()` that
 * happens moments later during assembly awaits *this* fetch rather than
 * starting a second one — while a caller that never reaches that line is not
 * left holding a rejection.
 */
export function resetEngineProbeCaches(opts: { recheck?: boolean } = {}): void {
  resetClaudeBinaryCache();
  resetBinaryPathCache();
  resetEngineStatusCache();
  resetCodexSandboxProbe();
  // A settings save (the default) changed the configuration, so the SDK info is
  // dropped and a failed re-fetch shows no models rather than the previous
  // configuration's. A Recheck looks again at the same configuration, so a
  // failure keeps the model list it had (reported as failed in the picker);
  // `restart` so it does not join a fetch spawned on the path just dropped.
  const sdkRefresh = opts.recheck ? forceRefreshSdkInfo({ restart: true }) : refreshSdkInfoCache();
  sdkRefresh.catch((err) => log.warn(`SDK info refresh failed: ${err instanceof Error ? err.message : String(err)}`));
}

/**
 * Called after each real Recheck probe has started. `model-catalog-refresh.ts`
 * registers here to refresh every provider's model list — a binary or login
 * change is exactly when catalogs go stale. A listener rather than an import so
 * this module stays free of the catalog services (and their mocks).
 */
const recheckListeners: Array<() => void> = [];

export function onEngineRecheck(listener: () => void): void {
  recheckListeners.push(listener);
}

/** How long after a real probe a second `POST /api/engines/refresh` is served from cache instead. */
export const MIN_REFRESH_INTERVAL_MS = 10_000;

let lastProbeAt = 0;
let lastProbeResult: EngineStatus[] | null = null;
let refreshInFlight: Promise<EngineRefreshResult> | null = null;

/**
 * Orders runs by when they *started*, so the throttle replays the newest probe
 * rather than whichever one happened to settle last.
 *
 * Two runs can overlap: a forced one (the install runner) neither joins nor
 * becomes `refreshInFlight`, and it clears `getEngineStatuses`' in-flight map,
 * so it assembles alongside a Recheck already under way. The ordering that loses
 * is the likely one — the Recheck probed before the install finished, the forced
 * run after — and if the Recheck settled last it would overwrite "installed"
 * with "missing" for the rest of the window. Same remedy as `cacheGeneration` in
 * `utils/binary-version.ts`.
 *
 * `probeGeneration` counts runs started; `publishedGeneration` is the run whose
 * result `lastProbeResult` holds. A run publishes only if it is newer than that,
 * so an older run that settles late cannot replace a newer one, but it *can*
 * still publish if the newer one threw — its answer is then the freshest there is.
 */
let probeGeneration = 0;
let publishedGeneration = 0;

/** What `POST /api/engines/refresh` answers with. */
export interface EngineRefreshResult {
  engines: EngineStatus[];
  /** Did this call actually drop the caches and re-probe, or was it coalesced/throttled? */
  probed: boolean;
  /** When `probed` is false, roughly how long until a probe would run. */
  retryAfterMs?: number;
}

export interface EngineRefreshOptions {
  /** This client's install capability, so the returned guidance offers a button only where one is honest. */
  capability?: EngineInstallCapability;
  /**
   * Ignore both the minimum interval and the in-flight share, and probe now.
   *
   * Exactly one caller sets this, and it is not a user: the install runner, once
   * `npm install -g` has exited 0. That refresh is the *only* thing standing
   * between a zero exit and the UI claiming an engine is installed, so it cannot
   * be allowed to return a cached answer — a fast, npm-cache-warm install
   * finishing within {@link MIN_REFRESH_INTERVAL_MS} of the user's last Recheck
   * would otherwise be verified against statuses probed before it ran, and
   * report success on evidence that predates the event.
   *
   * It is bounded by the thing it follows: one forced probe per completed
   * install, and installs are a module-level singleton.
   */
  force?: boolean;
}

/**
 * Decorate a probed list with *this client's* install capability.
 *
 * Kept out of the assembly and out of the caches on purpose. Capability is a
 * property of the requester — a browser on the LAN and the same browser
 * arriving over Tailscale or a reverse proxy get different answers from one
 * daemon — while the probe result is a property of the machine. Caching them
 * together would let whichever client happened to warm the cache decide what
 * every later client is offered, and the first of those two mistakes hands a
 * remote client a button.
 *
 * With no capability there is nothing to decorate and the input array comes back
 * **by identity**, which is what keeps the single-flight guarantee observable
 * (`engine-refresh-throttle.test.ts` asserts concurrent callers share one array,
 * not merely one probe).
 */
function withInstallCapability(engines: EngineStatus[], capability: EngineInstallCapability | undefined): EngineStatus[] {
  if (!capability) return engines;
  return engines.map((engine) => {
    const install = installGuidanceFor(engine, capability);
    return install ? { ...engine, install } : engine;
  });
}

/**
 * Re-probe every engine, at most once per {@link MIN_REFRESH_INTERVAL_MS}.
 *
 * ## Why this needs a throttle at all
 *
 * A GET is nearly free after the first one — the caches are the whole point.
 * A POST is the opposite by construction: it *deletes* those caches, so it pays
 * for `which claude`, `which codex`, two `--version` spawns, an SDK
 * query and five registry fetches, **every time**. Measured on the unthrottled
 * version: three GETs produced one spawn; three POSTs produced four, one more
 * per call. Two of those spawns are synchronous on a single-threaded server, so
 * the cost is not merely CPU — one POST held the event loop long enough that an
 * unrelated `/api/auth/check` issued half a second later took six seconds.
 *
 * The generic 300-requests-per-minute API limiter is roughly sixty times too
 * loose for an endpoint that shape.
 *
 * ## What it does instead
 *
 * - **Single-flight.** Concurrent callers share one assembly rather than each
 *   starting their own. The previous cut actively destroyed the dedup that
 *   protected the GET, because `resetEngineStatusCache()` clears the in-flight
 *   map — so two simultaneous POSTs meant two full probe sets.
 * - **Minimum interval.** Inside the window the cached statuses come back
 *   immediately, with `probed: false` so the UI can say a probe did not happen
 *   rather than implying one did. Coalescing rather than a 429: the caller
 *   pressed a button, and refusing them while holding a perfectly good answer
 *   would be worse than telling them it is a moment old.
 */
export async function refreshEngineStatuses(opts: EngineRefreshOptions = {}): Promise<EngineRefreshResult> {
  if (refreshInFlight && !opts.force) {
    const shared = await refreshInFlight;
    return { ...shared, engines: withInstallCapability(shared.engines, opts.capability) };
  }

  const now = Date.now();
  const elapsed = now - lastProbeAt;
  if (!opts.force && lastProbeAt > 0 && elapsed < MIN_REFRESH_INTERVAL_MS) {
    // The result of the probe that *did* run, not a fresh assembly of it.
    // Re-assembling would re-read settings and re-consult the registry cache
    // for an answer that cannot have changed since — and it would make the
    // throttled path cost something, which is the whole thing being avoided.
    // The fallback covers the one case where there is nothing to replay: a
    // first refresh that threw still moved `lastProbeAt`.
    const engines = lastProbeResult ?? (await getEngineStatuses());
    return { engines: withInstallCapability(engines, opts.capability), probed: false, retryAfterMs: MIN_REFRESH_INTERVAL_MS - elapsed };
  }

  lastProbeAt = now;
  const generation = ++probeGeneration;
  const run = (async (): Promise<EngineRefreshResult> => {
    resetEngineProbeCaches({ recheck: true });
    for (const listener of recheckListeners) {
      try {
        listener();
      } catch (err) {
        log.warn(`model catalog refresh after Recheck failed to start: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const engines = await getEngineStatuses({ refresh: true });
    // Only the shared cache is guarded. A superseded run still answers its own
    // caller(s) with what it probed: they asked, and that is what it saw.
    if (generation > publishedGeneration) {
      lastProbeResult = engines;
      publishedGeneration = generation;
    }
    return { engines, probed: true };
  })().finally(() => {
    // A forced probe never became the shared in-flight promise, so it must not
    // clear one it does not own — otherwise an install finishing mid-Recheck
    // would drop the latch that is coalescing that Recheck's callers.
    if (refreshInFlight === run) refreshInFlight = null;
  });
  if (!opts.force) refreshInFlight = run;
  const result = await run;
  return { ...result, engines: withInstallCapability(result.engines, opts.capability) };
}

/**
 * Test seam: forget when the last real probe ran, so the next refresh is not throttled.
 *
 * Also retires every run already in flight, so one started before the reset
 * cannot settle afterwards and repopulate the cache this just emptied.
 */
export function resetEngineRefreshThrottle(): void {
  lastProbeAt = 0;
  lastProbeResult = null;
  refreshInFlight = null;
  publishedGeneration = ++probeGeneration;
}

// ── The engine table ────────────────────────────────────────────────

/**
 * The npm package whose published version answers "is there a newer one" for
 * each engine.
 *
 * For the bundled engines that is the dependency callboard ships; for Claude
 * Code it is the *native CLI* package (`@anthropic-ai/claude-code`), because
 * that is the install a user can actually perform — the Agent SDK moves only
 * when callboard does. Phase 2's recipe registry will name the same packages
 * for its `npm-global` commands.
 */
const CLAUDE_CODE_CLI_PACKAGE = "@anthropic-ai/claude-code";
const CLAUDE_AGENT_SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";
const CODEX_SDK_PACKAGE = "@openai/codex-sdk";
const PI_PACKAGE = "@earendil-works/pi-coding-agent";

// ── Binary overrides ────────────────────────────────────────────────

/**
 * Turn a checked override path into the shape the card renders — running it for
 * a version only when it is the binary that actually wins.
 *
 * The `state === "active"` guard is the whole function. A rejected path is not
 * spawned here for the same reason it is not spawned by a chat: Callboard
 * decided it will not run it, and running it anyway to decorate a row would make
 * this module's central promise — that a status cannot disagree with what a chat
 * does — false in the one case where the disagreement matters.
 */
async function describeOverride(check: BinaryPathCheck | undefined): Promise<EngineBinaryOverride | undefined> {
  if (!check || check.state === null) return undefined;
  const override: EngineBinaryOverride = { path: check.path, state: check.state, detail: check.detail };
  if (override.state !== "active") return override;
  const version = await binaryVersion(check.path);
  return version ? { ...override, version } : override;
}

/**
 * Does the Codex binary in effect match the rollout version the parser targets?
 *
 * The check the plan assigned to Phase 4, moved out of a log line nobody reads
 * and into the card. The stake is not cosmetic: `sessionParser.ts` hand-decodes
 * an undocumented, version-dependent JSONL format, and a change to it does not
 * throw — it drops messages from a resumed chat, quietly. That is precisely the
 * failure the `EXPECTED_CODEX_CLI_VERSION` constant exists to make diagnosable,
 * and the check that read it had never once run (see
 * `CodexSessionProvider.checkSdkVersionOnce`).
 *
 * An **override** is the reason this needs its own function rather than a
 * constant comparison at boot: point `codexPathOverride` at a `codex` two
 * releases ahead of the bundled SDK and the drift is real, present, and invisible
 * to any check that only ever looks at Callboard's own `node_modules`.
 *
 * Returns `undefined` when the versions match, and — deliberately — also when
 * the effective version could not be read at all. "Could not tell" is not
 * drift, and warning on it would put a permanent amber row on every machine
 * where an override happens to print an unusual `--version` banner.
 */
function codexVersionDrift(actual: string | undefined, source: "bundled" | "override", overridePath?: string): EngineVersionDrift | undefined {
  if (!actual || actual === EXPECTED_CODEX_CLI_VERSION) return undefined;
  const what = source === "override" ? `The \`codex\` at \`${overridePath}\` reports ${actual}` : `Callboard's bundled \`@openai/codex-sdk\` is ${actual}`;
  return {
    expected: EXPECTED_CODEX_CLI_VERSION,
    actual,
    source,
    // Which chats are at risk, stated in the direction the versions actually
    // run. `EXPECTED_CODEX_CLI_VERSION` is what the *parser* targets, so a
    // drifted binary writes a format Callboard was not written to read **from
    // now on** — the rollouts at risk are the ones this binary is about to
    // write, not the ones a matching version already wrote. And the parser
    // renders every Codex transcript, not just a resume, so the symptom is not
    // limited to continuing an old chat.
    detail:
      `${what}, and Callboard's rollout parser was written against ${EXPECTED_CODEX_CLI_VERSION}. ` +
      `Codex's session format is undocumented and changes between releases, so transcripts this binary writes from now on may render with turns missing rather than fail loudly. ` +
      `Chats recorded by a matching version still read correctly. If a Codex transcript looks short, this is the first thing to check.`,
  };
}

/**
 * Where a user-installed CLI resolves on the daemon's PATH, or `undefined`.
 *
 * Uses `resolveBinaryPath` (`utils/binary-path.ts`) — a cached, shell-free
 * `which` that {@link resetEngineProbeCaches} invalidates, so a `codex`
 * installed and then Rechecked is seen. Wrapped rather than called directly so
 * the intent reads at the call site: this is about whether `<cli> login` is a
 * command the user has.
 */
async function resolveUserCliPath(command: string): Promise<string | undefined> {
  try {
    return (await resolveBinaryPath(command)) ?? undefined;
  } catch {
    return undefined;
  }
}

// ── Credentials ─────────────────────────────────────────────────────

/**
 * Claude Code credentials, from the SDK's own account info.
 *
 * The account info is what the SDK reports it authenticated *with*, so this
 * agrees with what a chat does by construction rather than by re-deriving it
 * from settings. OpenRouter routing is checked first because in that mode the
 * account info describes the *gateway* credential, not a Claude login.
 *
 * Every field on the SDK's `AccountInfo` is optional, and which ones are present
 * depends on how the user authenticated — so the whole shape has to be walked,
 * not one field of it:
 *
 * - `tokenSource` is absent on a subscription login, which returns `email` /
 *   `organization` / `subscriptionType` / `apiProvider` instead. Keying on it
 *   reports a signed-in Max account as unconfigured.
 * - `apiProvider` names the active backend, and its own doc says that for a
 *   **third-party** provider — bedrock, vertex, foundry, anthropicAws, mantle,
 *   gateway — *the other fields are absent* and auth is external (AWS creds,
 *   gcloud ADC, an enterprise gateway). A Bedrock user is fully authenticated
 *   with none of the four fields above set, so without this branch they are
 *   told to run `claude auth login`, which would not help them.
 * - `apiKeySource` is one of `user | project | org | temporary | oauth`. Four of
 *   those are keys; `oauth` is a subscription login, and labelling it "API key"
 *   names the wrong credential.
 * - Both of those fields are *free strings*, and on a machine with no
 *   credentials at all the SDK returns the literal `"none"` rather than omitting
 *   them — measured against a daemon booted with an empty `HOME`. A present-but-
 *   `"none"` field is truthy, so keying on presence alone reported an
 *   unauthenticated machine as `configured: true, source: "none"`. See
 *   {@link namedSource}.
 */

/**
 * A source field's value, or `undefined` when it names no source.
 *
 * `"none"` is the SDK's way of saying "nothing here", spelled as a value rather
 * than as an absence. Treating it as a source is how a card ends up asserting a
 * credential that does not exist — and it is exactly the state the install
 * guidance for Claude Code has to be able to see.
 */
function namedSource(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.toLowerCase() === "none") return undefined;
  return trimmed;
}

/**
 * One sentence for both routed rows, and for `codexAuthNote` in
 * `services/system-info.ts` — three places a user can read the same claim, so
 * it is worth one place to keep it true.
 *
 * "or with the OpenRouter credentials already in your environment" is the half
 * that had to be added: neither routing predicate requires a key stored here,
 * and in the branch that does not, callboard injects no credential at all. See
 * each call site for how its predicate reaches that state.
 */
const OPENROUTER_ROUTED_NOTE =
  "Routed through OpenRouter — authenticated with the OpenRouter key on this tab, or with the OpenRouter credentials already in your environment when none is stored here.";

/**
 * The note on a row whose subscription login is sent via OpenRouter ("Route
 * subscription through OpenRouter"). Shared with `codexAuthNote` in
 * `services/system-info.ts` through {@link CODEX_SUBSCRIPTION_VIA_OPENROUTER_NOTE}.
 */
export const SUBSCRIPTION_VIA_OPENROUTER_NOTE =
  "Signed in with your subscription; requests go through OpenRouter using the key on the OpenRouter tab. Models from the subscription's provider bill your plan; other providers' models bill OpenRouter credits.";

/** The Codex row's version: the same, plus the known upstream failure. */
export const CODEX_SUBSCRIPTION_VIA_OPENROUTER_NOTE = `${SUBSCRIPTION_VIA_OPENROUTER_NOTE} Experimental: OpenRouter currently rejects Codex ChatGPT-plan traffic (403).`;

/**
 * Claude Code's credentials, walked out of the SDK's account info — the block
 * above this one is the reasoning for every branch.
 *
 * **Exported because `/api/auth/claude-status` — the login modal's whole input
 * — has to answer from the same evidence.** That endpoint used to answer from
 * `claude auth status` alone, a CLI that knows nothing about an API key
 * configured in Settings, so an API-key user was told to log in forever while
 * this function was saying `configured: true, source: "API key
 * (ANTHROPIC_API_KEY)"` on the same daemon at the same moment. Two answers to
 * one question is the bug; having one of them is the fix. See
 * `services/claude-auth-status.ts`.
 */
export async function claudeCodeCredentials(): Promise<EngineCredentials> {
  // The status card describes what a chat started now, naming no profile, would use.
  let settings: EffectiveSettings | undefined;
  try {
    settings = resolveEffectiveSettings({ kind: "background", ifUnreadable: "defaults" });
  } catch {
    settings = undefined;
  }
  try {
    if (settings && isClaudeCodeRoutedThroughOpenRouter(settings)) {
      // Both of that predicate's doors are named, because only one of them puts
      // a credential in the env: with no stored key it returns true off
      // `detectClaudeCodeOpenRouterEnv` alone, and `getApiEnvOverrides` then
      // sets no ANTHROPIC_AUTH_TOKEN — the inherited one authenticates. Naming
      // only the stored key told that user they had one here.
      return { configured: true, source: "openrouter", note: OPENROUTER_ROUTED_NOTE };
    }
  } catch {
    // Settings unreadable — fall through to the SDK's answer.
  }

  let subscriptionViaOpenRouter = false;
  try {
    subscriptionViaOpenRouter = settings !== undefined && isClaudeCodeSubscriptionRoutedThroughOpenRouter(settings);
  } catch {
    // Settings unreadable — report the SDK's answer undecorated.
  }
  const answer = await sdkClaudeCodeCredentials();
  if (!subscriptionViaOpenRouter || answer.configured === "unknown") return answer;
  // The SDK probe ran with the routed env, so its account is the one routed
  // chats use. Decorate rather than replace: the login is still the credential.
  if (answer.configured) return { ...answer, source: `${answer.source} via OpenRouter`, note: SUBSCRIPTION_VIA_OPENROUTER_NOTE };
  return { ...answer, note: [answer.note, '"Route subscription through OpenRouter" still needs this login.'].filter(Boolean).join(" ") };
}

/** The SDK's own answer, before any OpenRouter decoration. */
async function sdkClaudeCodeCredentials(): Promise<EngineCredentials> {
  try {
    const { account } = await getSdkInfoAsync();
    const tokenSource = namedSource(account?.tokenSource);
    if (tokenSource) return { configured: true, source: tokenSource };
    const apiKeySource = namedSource(account?.apiKeySource);
    if (apiKeySource) {
      return apiKeySource === "oauth" ? { configured: true, source: "subscription (OAuth)" } : { configured: true, source: `API key (${apiKeySource})` };
    }
    if (account?.subscriptionType) return { configured: true, source: `${account.subscriptionType} subscription` };
    if (account?.email) return { configured: true, source: "subscription" };
    if (account?.apiProvider && account.apiProvider !== "firstParty") {
      // A 3P backend authenticates outside the SDK entirely, so there is nothing
      // else to report — and nothing for callboard to advise.
      return {
        configured: true,
        source: account.apiProvider,
        note: `Authenticated against ${account.apiProvider} with credentials from your environment (AWS, gcloud, or an enterprise gateway), not through Callboard.`,
      };
    }
    return {
      configured: false,
      // `claude auth login`, not `claude login` — the CLI's subcommand is under
      // `auth`, and it is what README.md and CodeLoginModal both tell users to
      // run. A note that names a command the binary does not have is the same
      // failure as one that names a command the user cannot reach.
      note: "The Agent SDK reported no account. Run `claude auth login` once in a terminal — which needs the native CLI — or set an API key or auth token on this tab.",
    };
  } catch {
    return { configured: "unknown", note: "Could not read account info from the Agent SDK." };
  }
}

/** Codex credentials — the same three paths `/api/system-info`'s `codexConfigured` reports, plus OpenRouter routing. */
function codexCredentials(settings: EffectiveSettings | undefined): EngineCredentials {
  let source: string | null = null;
  try {
    source = settings ? getCodexAuthSource(settings) : null;
  } catch {
    source = null;
  }

  try {
    if (settings && isCodexRoutedThroughOpenRouter(settings)) {
      // Same two doors as the Claude Code row above, differently reached: this
      // predicate's env half is an endpoint override plus a detected env, and
      // there `getApiEnvOverrides` sets no OPENROUTER_API_KEY — the injected
      // provider block's `env_key` picks up the ambient one.
      return { configured: true, source: source ?? "config.toml", note: OPENROUTER_ROUTED_NOTE };
    }
  } catch {
    // Settings unreadable — the auth-source answer above still stands.
  }

  try {
    if (settings && isCodexSubscriptionRoutedThroughOpenRouter(settings)) {
      // `requires_openai_auth` uses auth.json's bearer — a config.toml-only
      // setup has no ChatGPT login to forward.
      if (source === "auth.json") return { configured: true, source: "auth.json via OpenRouter", note: CODEX_SUBSCRIPTION_VIA_OPENROUTER_NOTE };
      return {
        configured: false,
        note: '"Route subscription through OpenRouter" sends your ChatGPT login, and there is no stored one ($CODEX_HOME/auth.json). Run `codex login` — it needs the Codex CLI installed globally.',
      };
    }
  } catch {
    // Settings unreadable — fall through.
  }

  if (source) return { configured: true, source };
  return {
    configured: false,
    // `codex login` is named with the condition attached rather than bare: the
    // bundled binary is nested inside Callboard's node_modules and never reaches
    // the user's PATH, so on a clean install that command does not exist yet.
    // The install recipe on the card is what closes that gap.
    note: "No stored login, no API key on this tab, and no model_provider in $CODEX_HOME/config.toml. `codex login` is the subscription path, but it needs the Codex CLI installed globally — Callboard's bundled copy never reaches your PATH.",
  };
}

/**
 * Credentials for an embedded runtime (pi).
 *
 * A key held by callboard is observable, so it reports `true`. A *blank* key is
 * not the same as no credential: the runtime then falls back to the backend
 * process's own environment, and which variable that is depends on the
 * configured provider id. Callboard did not look and could not have — so the
 * answer is `"unknown"`, not `false`. Reporting "Not configured" over a note
 * that says a chat may still work is a row arguing with itself.
 */
function embeddedCredentials(label: string, providerId: string, apiKey: string | undefined): EngineCredentials {
  if (apiKey?.trim()) return { configured: true, source: "settings", note: `Key set for provider "${providerId}".` };
  return {
    configured: "unknown",
    note: `No key set here for provider "${providerId}", so ${label} falls back to its own environment lookup. Callboard cannot see which variable that is, so it cannot say whether a chat will authenticate — set a key here to be sure.`,
  };
}

// ── Assembly ────────────────────────────────────────────────────────

/**
 * One in-flight assembly per `refresh` mode, shared by concurrent callers.
 *
 * A single request fans out to five outbound registry fetches and (on a cold
 * cache) a `--version` spawn, and `?refresh=1` skips the cache that would
 * otherwise absorb a repeat. Nothing throttles the caller: two settings tabs, a
 * reload landing on top of a load, or — from Phase 2 — a Recheck button someone
 * leans on, all multiply that. Sharing the promise makes the duplicate calls
 * free instead of merely fast, and costs one map entry.
 *
 * Keyed by mode rather than shared across both, so a `?refresh=1` is never
 * served the cached answer it explicitly asked to bypass.
 */
const inFlight = new Map<boolean, Promise<EngineStatus[]>>();

/**
 * Every engine's status.
 *
 * @param opts.refresh bypass the npm-registry version cache (`?refresh=1`).
 *   It does **not** re-probe PATH or re-read settings caches — those resets are
 *   Phase 2, and inventing half of one here would make a successful install read
 *   as a failure in a way that looks fixed.
 * @param opts.capability this client's Phase-3 install capability. Absent ⇒ the
 *   statuses come back exactly as Phase 2 assembled them, with copy-only
 *   guidance and no claim either way about a button. Deliberately **not** part
 *   of the cache key — see {@link withInstallCapability}.
 */
export async function getEngineStatuses(opts: { refresh?: boolean; capability?: EngineInstallCapability } = {}): Promise<EngineStatus[]> {
  const refresh = Boolean(opts.refresh);
  const existing = inFlight.get(refresh);
  if (existing) return withInstallCapability(await existing, opts.capability);

  // Deletes its own entry and not merely "the entry at this key": Phase 2's
  // refresh endpoint clears this map mid-flight, so by the time an older
  // assembly settles the slot may already belong to a newer one.
  const run: Promise<EngineStatus[]> = assembleEngineStatuses(refresh).finally(() => {
    if (inFlight.get(refresh) === run) inFlight.delete(refresh);
  });
  inFlight.set(refresh, run);
  return withInstallCapability(await run, opts.capability);
}

async function assembleEngineStatuses(refresh: boolean): Promise<EngineStatus[]> {
  let settings: EffectiveSettings | undefined;
  try {
    settings = resolveEffectiveSettings({ kind: "background", ifUnreadable: "defaults" });
  } catch {
    settings = undefined;
  }

  // One batched registry call for every package on the page, so the fan-out is
  // a single cache read/write rather than one per engine.
  const packages = [CLAUDE_CODE_CLI_PACKAGE, CODEX_SDK_PACKAGE, PI_PACKAGE];
  const latest = await getLatestVersions(packages, { refresh });

  /**
   * The four version fields, only where there is something to say.
   *
   * `pkg` may be undefined (an external CLI with no npm distribution), and that
   * is not the same as a registry that could not be reached — the caller gets
   * no `latestVersion` either way, so the *absence of a lookup* is signalled by
   * a runtime with no `package` field rather than by a false claim here.
   */
  const versionFields = (version: string | undefined, pkg: string | undefined) => {
    const answer = pkg ? latest[pkg] : undefined;
    const latestVersion = answer?.version;
    return {
      ...(version ? { version } : {}),
      ...(latestVersion ? { latestVersion } : {}),
      ...(latestVersion && answer?.checkedAt ? { latestVersionCheckedAt: new Date(answer.checkedAt).toISOString() } : {}),
      ...(latestVersion && answer?.stale ? { latestVersionStale: true } : {}),
      ...(version && latestVersion ? { updateAvailable: isNewerVersion(version, latestVersion) } : {}),
    };
  };

  const engines: EngineStatus[] = [];

  // Claude Code — the only engine whose *preferred* runtime is external. A
  // native `claude` on PATH wins when there is one; otherwise the SDK's bundled
  // per-platform binary runs. That binary is an OPTIONAL dependency, so
  // "installed" is checked rather than assumed — with neither, the engine
  // genuinely cannot run.
  //
  // One resolution, for every consumer. `resolveClaudeBinary()` is the same
  // call `claude.ts` spawns a chat through and the same one
  // `/api/auth/claude-status` runs `auth status` against — so the Runtime row,
  // the login prompt and the About page cannot name three different binaries,
  // which is exactly what they could do before those two resolvers were merged.
  // It carries the checked override with it, so a *rejected* one is still
  // reportable: from every other field on this row it looks identical to never
  // having set the field at all.
  const claude: ClaudeBinaryResolution = await resolveClaudeBinary().catch(() => ({}));
  const sdkVersion = readPackageVersion(CLAUDE_AGENT_SDK_PACKAGE);
  const claudeOverride = await describeOverride(claude.override);
  engines.push({
    id: "claude-code",
    label: "Claude Code",
    runtime: {
      kind: "external-preferred",
      package: CLAUDE_CODE_CLI_PACKAGE,
      command: "claude",
      ...(claude.path ? { resolvedPath: claude.path } : {}),
      ...(claude.source ? { resolvedFrom: claude.source } : {}),
      fallbackPackage: CLAUDE_AGENT_SDK_PACKAGE,
      ...(sdkVersion ? { fallbackVersion: sdkVersion } : {}),
      ...(claudeOverride ? { override: claudeOverride } : {}),
    },
    installed: Boolean(claude.path) || bundledClaudeBinaryPresent(),
    // `userCliPath` — "a `claude` the user could type" — is now always the same
    // binary as `resolvedPath`, because the wider lookup that used to find one
    // the SDK could not (`~/.local/bin`, `$CLAUDE_BINARY`) *is* the resolver.
    // Left populated so `installGuidanceFor` keeps reading a field that means
    // what its name says.
    ...(claude.path ? { userCliPath: claude.path } : {}),
    ...versionFields(claude.path ? await binaryVersion(claude.path) : undefined, CLAUDE_CODE_CLI_PACKAGE),
    credentials: await claudeCodeCredentials(),
  });

  // Codex — bundled binary, and since Phase 4 genuinely overridable. The real
  // gate is still auth — and whether the user can *reach* `codex login`, which is
  // a PATH question and is therefore looked up rather than inferred from the
  // bundled layout.
  //
  // `getCodexExecutableOverride` is the same function `claude.ts` resolves a
  // chat's binary through, so "what this card says runs" and "what runs" are one
  // call, not two implementations that agree today.
  const codexUserCli = await resolveUserCliPath("codex");
  const codexOverride = await describeOverride(
    (() => {
      try {
        return getCodexExecutableOverride(settings);
      } catch {
        return undefined;
      }
    })(),
  );
  const codexActive = codexOverride?.state === "active" ? codexOverride : undefined;
  // The version of what actually runs, not of what is on disk in `node_modules`.
  // When an override wins, the bundled version is no longer a fact about this
  // machine's Codex — it is a fact about a copy nothing executes.
  //
  // Hence a conditional and **not** `codexActive?.version ?? readPackageVersion(…)`,
  // which is what this was: an active override whose `--version` said nothing
  // recognisable fell through to the bundled number, so the card attributed
  // `0.146.0` to a binary it had got no version out of and then issued a drift
  // verdict on evidence about a different file. "Callboard did not look" and
  // "Callboard looked at something else" are the two answers this branch exists
  // to keep apart. Undefined is the honest one, and the card renders it as
  // Unknown with no drift row.
  //
  // Comparing an overriding *CLI*'s version against `@openai/codex-sdk`'s npm
  // latest is sound rather than sloppy: the CLI and the SDK are published in
  // lockstep off one version line (`@openai/codex` and `@openai/codex-sdk` were
  // both 0.146.0 bundled and both 0.149.0 latest when this was written), so the
  // Latest row stays a like-for-like comparison either way.
  const codexEffectiveVersion = codexActive ? codexActive.version : readPackageVersion(CODEX_SDK_PACKAGE);
  const drift = codexVersionDrift(codexEffectiveVersion, codexActive ? "override" : "bundled", codexActive?.path);
  // The binary a chat runs (an active override, else the bundled one) — the
  // same answer buildCodexExtras acts on. Cached per binary.
  const probed = CONTROL_PATHS_UNPROTECTED ? undefined : await probeCodexSandboxProfile(codexActive?.path);
  const unprotectedChat = lastUnprotectedCodexChat();
  const sandboxProfile = probed && { ...probed, ...(unprotectedChat && { lastUnprotectedChat: unprotectedChat }) };
  engines.push({
    id: "codex",
    label: "Codex",
    runtime: {
      kind: "bundled-overridable",
      package: CODEX_SDK_PACKAGE,
      // Set only for an active override, so a consumer reading `overridePath`
      // alone still cannot be told a rejected path is what runs.
      ...(codexActive ? { overridePath: codexActive.path } : {}),
      ...(codexOverride ? { override: codexOverride } : {}),
      ...callboardDependencyRange(CODEX_SDK_PACKAGE),
    },
    installed: true,
    ...(codexUserCli ? { userCliPath: codexUserCli } : {}),
    ...versionFields(codexEffectiveVersion, CODEX_SDK_PACKAGE),
    ...(drift ? { drift } : {}),
    ...(sandboxProfile ? { sandboxProfile } : {}),
    credentials: codexCredentials(settings),
  });

  // pi — an in-process library. Nothing to install, nothing to point
  // elsewhere, and no separate account: the credential is whatever its model
  // provider wants. It is pinned exactly in callboard's manifest, which is
  // why `dependencyRange` travels with it: "a newer release exists" is a very
  // different statement when the manifest will never resolve to it.
  engines.push({
    id: "pi",
    label: "pi",
    runtime: { kind: "bundled", package: PI_PACKAGE, ...callboardDependencyRange(PI_PACKAGE) },
    installed: true,
    ...versionFields(readPackageVersion(PI_PACKAGE), PI_PACKAGE),
    credentials: embeddedCredentials("pi", settings?.piProviderId?.trim() || DEFAULT_PI_PROVIDER_ID, settings?.piApiKey),
  });

  // The copyable command, last, so the decision reads the finished status rather
  // than a half-built one. `installGuidanceFor` returns undefined for every
  // engine that is fine and for every engine that is bundled, which is most of
  // them most of the time — see engine-install-recipes.ts for the three gates.
  return engines.map((engine) => {
    const install = installGuidanceFor(engine);
    return install ? { ...engine, install } : engine;
  });
}
