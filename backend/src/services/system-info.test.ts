/**
 * `/api/system-info` must answer, even when the machine underneath it does not.
 *
 * ## The failure this suite exists for
 *
 * The payload is assembled from probes started together, and `Promise.all`
 * rejects on the *first* rejection. Express 4 does not catch an async handler's
 * rejection, so one throwing probe does not produce a 500 — it produces a
 * request that **never answers**, with the good answers discarded along with
 * it. The New Chat panel reads that payload, so the visible symptom was a popup
 * that never finished loading (it carried the retired ACP vendor list then).
 *
 * `resolveClaudeBinary()` is the probe that can do it, and not hypothetically:
 * its first act is `getClaudeCodeExecutableOverride()` → `getAgentSettings()` →
 * `readAgentSettings()` (`services/agent-settings.ts`), whose first line is an
 * `ensureDataDir()` — the one from `utils/paths.ts` — sitting **above** that
 * function's try/catch rather than inside it. An `mkdirSync` EACCES — a
 * read-only `$HOME`, or `~/.callboard` deleted under a parent nobody can write —
 * throws straight out of the resolver.
 *
 * So the break is applied at `ensureDataDir`, the real place it happens, and
 * everything between there and the payload is the real code. A mock of
 * `resolveClaudeBinary` would have asserted the guard without proving there was
 * anything to guard against.
 *
 * `sdk-info` is stubbed because it spawns an Agent SDK query, and this suite is about control
 * flow, not about what is installed on the machine running it. `fetch` is
 * stubbed for the same reason: no test reaches the npm registry.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const mocks = vi.hoisted(() => ({
  /** Flipped per-case to break `ensureDataDir` the way an unwritable $HOME does. */
  dataDirBroken: false,
  getSdkInfoAsync: vi.fn(),
  /** Codex's two credential answers, stubbed so no case depends on the running machine's $CODEX_HOME. */
  codexAuthSource: null as "api-key" | "auth.json" | "config.toml" | null,
  codexRouted: false,
  /** When set, `getAgentSettings` answers with this instead of reading disk. */
  settings: null as Record<string, unknown> | null,
}));

// Partial mock: `DATA_DIR` and every other export stay real, because the
// modules under test read settings and the version-check cache through them.
// Only `ensureDataDir` is made to fail, and only when a case asks it to.
vi.mock("../utils/paths.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../utils/paths.js")>();
  return {
    ...real,
    ensureDataDir: () => {
      if (mocks.dataDirBroken) throw Object.assign(new Error("EACCES: permission denied, mkdir '/callboard'"), { code: "EACCES" });
      return real.ensureDataDir();
    },
  };
});

// Real unless a case pins settings — the broken-data-dir cases need the real
// read path to throw.
vi.mock("./agent-settings.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./agent-settings.js")>();
  return {
    ...real,
    getAgentSettings: (...args: Parameters<typeof real.getAgentSettings>) =>
      (mocks.settings ?? real.getAgentSettings(...args)) as ReturnType<typeof real.getAgentSettings>,
  };
});

vi.mock("./sdk-info.js", () => ({
  getSdkInfoAsync: mocks.getSdkInfoAsync,
  initSdkInfoCache: vi.fn(),
  refreshSdkInfoCache: vi.fn(),
}));

// Codex's credential answers come from the real `$CODEX_HOME` otherwise, which
// makes "is a routed harness reported as natively logged in?" depend on whoever
// runs the suite.
vi.mock("../agents/adapters/codex/codexAuth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/adapters/codex/codexAuth.js")>()),
  getCodexAuthSource: () => mocks.codexAuthSource,
  isCodexRoutedThroughOpenRouter: () => mocks.codexRouted,
}));

const { buildSystemInfo } = await import("./system-info.js");

const PKG_ROOT = mkdtempSync(join(tmpdir(), "callboard-system-info-"));
writeFileSync(join(PKG_ROOT, "package.json"), JSON.stringify({ name: "@wolpertingerlabs/callboard", version: "9.9.9-test" }));

beforeEach(() => {
  mocks.dataDirBroken = false;
  mocks.codexAuthSource = null;
  mocks.codexRouted = false;
  mocks.settings = null;
  vi.clearAllMocks();
  mocks.getSdkInfoAsync.mockResolvedValue({ account: null, models: [], fetchedAt: 0 });
  // No test talks to registry.npmjs.org. A rejection is also the shape an
  // offline daemon sees, which is the documented best-effort case.
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.reject(new Error("offline"))),
  );
});

afterEach(() => vi.unstubAllGlobals());

describe("buildSystemInfo", () => {
  it("reads its own version out of the package root it was handed", async () => {
    // `pkgRoot` is a parameter rather than derived here precisely so this is
    // checkable: a module that moved a directory deeper would otherwise start
    // silently reporting "unknown".
    const info = await buildSystemInfo({ pkgRoot: PKG_ROOT });
    expect(info.version).toBe("9.9.9-test");
    // The retired ACP harness's vendor list is no longer sent; old bundles read
    // `info.acpProviders ?? []`.
    expect(info).not.toHaveProperty("acpProviders");
    expect(typeof info.claudeCliVersion).toBe("string");
  });

  it("reports that this daemon serves API profiles, so a client can tell it from an older one", async () => {
    const info = await buildSystemInfo({ pkgRoot: PKG_ROOT });
    expect(info.apiProfiles).toBe(true);
  });

  it("still answers when the data directory cannot be created", async () => {
    // The whole point. `ensureDataDir` throws from inside `resolveClaudeBinary`,
    // and this must resolve rather than reject — a rejection here is a hung
    // request, not an error response.
    mocks.dataDirBroken = true;

    const info = await buildSystemInfo({ pkgRoot: PKG_ROOT });

    // The failing probe degrades to exactly what a machine with no `claude`
    // reports, which is honest: Callboard could not start a chat in this state
    // either.
    expect(info.claudeCliBinary).toBeUndefined();
    expect(info.claudeCliVersion).toBe("not installed");
  });

  it("does not discard the sibling probes' answers when one of them fails", async () => {
    // The part that actually broke the UI. A sibling probe (the retired ACP
    // harness's vendor list, at the time) had already succeeded; `Promise.all`
    // threw it away to report a failure in an unrelated probe.
    mocks.dataDirBroken = true;

    const info = await buildSystemInfo({ pkgRoot: PKG_ROOT });

    expect(info.version).toBe("9.9.9-test");
    expect(info.nodeVersion).toBe(process.version);
  });

  it("reports every routing mode off when settings are unreadable", async () => {
    // The same broken data dir takes `getAgentSettings()` down too, and that
    // one was already guarded — this pins that the guard still stands now the
    // resolver no longer throws past it.
    mocks.dataDirBroken = true;

    const info = await buildSystemInfo({ pkgRoot: PKG_ROOT });

    // The retired Cline harness used to add `clineProviderId` here.
    expect(info).not.toHaveProperty("clineProviderId");
    expect(info.claudeCodeUseOpenRouter).toBe(false);
    expect(info.codexUseOpenRouter).toBe(false);
  });

  it("survives an SDK info lookup that rejects", async () => {
    // `fetchSdkInfo` swallows its own failures, so this covers the throw it
    // cannot: one on the way *in*, before its try block is entered.
    mocks.getSdkInfoAsync.mockRejectedValue(new Error("SDK unavailable"));

    const info = await buildSystemInfo({ pkgRoot: PKG_ROOT });

    expect(info.account).toBeUndefined();
    expect(info.models).toBeUndefined();
    expect(info.version).toBe("9.9.9-test");
  });

  it("omits latestVersion rather than failing when the registry is unreachable", async () => {
    const info = await buildSystemInfo({ pkgRoot: PKG_ROOT });
    expect(info.latestVersion).toBeUndefined();
  });

  it("does not report a native Codex login that OpenRouter routing invented", async () => {
    // `codexConfigured` is forced true so the New Chat provider gate lets Codex
    // through on an OpenRouter key alone — that part is deliberate. Forcing
    // `codexAuthSource` alongside it was not: Settings → API renders this row
    // under a picker offering to switch back to the ChatGPT login, and told a
    // user with no auth.json and no config.toml they were "Configured via
    // config.toml". They switch back and Codex fails.
    mocks.codexRouted = true;
    mocks.codexAuthSource = null;

    const info = await buildSystemInfo({ pkgRoot: PKG_ROOT });

    expect(info.codexConfigured).toBe(true);
    expect(info.codexAuthSource).toBeNull();
    expect(info.codexAuthNote).toMatch(/OpenRouter/);
  });

  it("keeps a real native login visible while routed, and still says what is running", async () => {
    // The other half: the note qualifies the forced flag, it does not erase an
    // answer `getCodexAuthSource` actually found. Both are asserted because
    // they answer different questions — what authenticates a chat now, against
    // what "switch back" would land on — so the note is *not* conditional on
    // the source being absent, and a reader of the field's doc-comment should
    // not have to guess which.
    mocks.codexRouted = true;
    mocks.codexAuthSource = "auth.json";

    const info = await buildSystemInfo({ pkgRoot: PKG_ROOT });

    expect(info.codexAuthSource).toBe("auth.json");
    expect(info.codexAuthNote).toMatch(/OpenRouter/);
  });

  it("keeps the OpenRouter picker flags off when a subscription is routed through OpenRouter", async () => {
    // That mode keeps the native model namespace; the *UseOpenRouter flags
    // switch the pickers to OpenRouter's catalog.
    mocks.settings = { claudeCodeSubscriptionViaOpenRouter: true, codexSubscriptionViaOpenRouter: true, openRouterApiKey: "sk-or" };
    mocks.codexAuthSource = "auth.json";

    const info = await buildSystemInfo({ pkgRoot: PKG_ROOT });

    expect(info.claudeCodeUseOpenRouter).toBe(false);
    expect(info.codexUseOpenRouter).toBe(false);
    expect(info.codexConfigured).toBe(true);
    expect(info.codexAuthNote).toMatch(/experimental/);
  });

  it("needs a ChatGPT login for a routed Codex subscription — config.toml does not count", async () => {
    mocks.settings = { codexSubscriptionViaOpenRouter: true, openRouterApiKey: "sk-or" };
    mocks.codexAuthSource = "config.toml";

    const info = await buildSystemInfo({ pkgRoot: PKG_ROOT });

    expect(info.codexConfigured).toBe(false);
  });

  it("says nothing about routing when nothing is routed", async () => {
    mocks.codexAuthSource = "auth.json";

    const info = await buildSystemInfo({ pkgRoot: PKG_ROOT });

    expect(info.codexConfigured).toBe(true);
    expect(info.codexAuthNote).toBeUndefined();
  });

  it.each([
    ["1", true],
    ["true", true],
    ["0", false],
    ["", false],
  ])("DISABLE_PROMPT_CACHING=%j in the environment: promptCachingDisabledByEnv is %s", async (value, expected) => {
    vi.stubEnv("DISABLE_PROMPT_CACHING", value);
    try {
      expect((await buildSystemInfo({ pkgRoot: PKG_ROOT })).promptCachingDisabledByEnv).toBe(expected);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reports its own version as unknown for a package root with no manifest", async () => {
    // Not a crash, and not a fabricated number.
    const empty = mkdtempSync(join(tmpdir(), "callboard-no-manifest-"));
    try {
      const info = await buildSystemInfo({ pkgRoot: empty });
      expect(info.version).toBe("unknown");
      expect(info.sdkVersion).toBe("unknown");
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  describe("readAloudAvailable", () => {
    it("is true when the account-wide OpenRouter key is set", async () => {
      mocks.settings = { proxyMode: "local", openRouterApiKey: "sk-or-test" };
      expect((await buildSystemInfo({ pkgRoot: PKG_ROOT })).readAloudAvailable).toBe(true);
    });

    it("is false with no key, and with a whitespace-only key", async () => {
      mocks.settings = { proxyMode: "local" };
      expect((await buildSystemInfo({ pkgRoot: PKG_ROOT })).readAloudAvailable).toBe(false);
      mocks.settings = { proxyMode: "local", openRouterApiKey: "   " };
      expect((await buildSystemInfo({ pkgRoot: PKG_ROOT })).readAloudAvailable).toBe(false);
    });

    it("ignores the per-harness OpenRouter keys — read aloud bills the account-wide one", async () => {
      mocks.settings = { proxyMode: "local", claudeCodeOpenRouterApiKey: "sk-or-test", codexOpenRouterApiKey: "sk-or-test" };
      expect((await buildSystemInfo({ pkgRoot: PKG_ROOT })).readAloudAvailable).toBe(false);
    });

    it("is false when settings are unreadable", async () => {
      mocks.dataDirBroken = true;
      expect((await buildSystemInfo({ pkgRoot: PKG_ROOT })).readAloudAvailable).toBe(false);
    });
  });

  describe("voiceInputAvailable", () => {
    it("is true when the account-wide OpenRouter key is set", async () => {
      mocks.settings = { proxyMode: "local", openRouterApiKey: "sk-or-test" };
      expect((await buildSystemInfo({ pkgRoot: PKG_ROOT })).voiceInputAvailable).toBe(true);
    });

    it("is false with no key, and with a whitespace-only key", async () => {
      mocks.settings = { proxyMode: "local" };
      expect((await buildSystemInfo({ pkgRoot: PKG_ROOT })).voiceInputAvailable).toBe(false);
      mocks.settings = { proxyMode: "local", openRouterApiKey: "   " };
      expect((await buildSystemInfo({ pkgRoot: PKG_ROOT })).voiceInputAvailable).toBe(false);
    });

    it("ignores the per-harness OpenRouter keys — voice bills the account-wide one", async () => {
      mocks.settings = { proxyMode: "local", claudeCodeOpenRouterApiKey: "sk-or-test", codexOpenRouterApiKey: "sk-or-test" };
      expect((await buildSystemInfo({ pkgRoot: PKG_ROOT })).voiceInputAvailable).toBe(false);
    });

    it("is false when settings are unreadable", async () => {
      mocks.dataDirBroken = true;
      expect((await buildSystemInfo({ pkgRoot: PKG_ROOT })).voiceInputAvailable).toBe(false);
    });
  });
});
