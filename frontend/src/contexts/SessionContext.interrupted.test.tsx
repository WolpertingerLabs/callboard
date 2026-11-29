// @vitest-environment jsdom
/**
 * `interruptedCount` from the session poll, as the context carries it: the number while the daemon sends one, and null — "no information", so
 * no banner — against a daemon that predates the field.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { SessionProvider, useSessionContext } from "./SessionContext";

/** What the fake daemon answers; `version` moves only when the test says the sessions changed. */
let reply: Record<string, unknown> = {};
/** The daemon is down: every poll fails. */
let down = false;
let asked: URLSearchParams[] = [];

function installFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      asked.push(new URLSearchParams(url.split("?")[1] ?? ""));
      if (down) throw new TypeError("Failed to fetch");
      return { ok: true, json: async () => ({ metadataVersion: 1, activeSummons: {}, ...reply }) } as unknown as Response;
    }),
  );
}

function Probe() {
  const count = useSessionContext().interruptedCount;
  return <span data-testid="count">{count === null ? "null" : String(count)}</span>;
}

const countText = () => screen.getByTestId("count").textContent;

async function settle() {
  await act(async () => {
    for (let i = 0; i < 4; i++) await Promise.resolve();
  });
}

async function nextPoll() {
  await act(async () => {
    vi.advanceTimersByTime(1_000);
  });
  await settle();
}

beforeEach(() => {
  down = false;
  asked = [];
  vi.useFakeTimers();
  installFetch();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function mount() {
  render(
    <SessionProvider>
      <Probe />
    </SessionProvider>,
  );
  await settle();
}

describe("interruptedCount", () => {
  it("is null against a daemon that does not send the field", async () => {
    reply = { version: 1, sessions: {} };
    await mount();
    expect(countText()).toBe("null");
  });

  it("reads the count sent with sessions", async () => {
    reply = { version: 1, sessions: {}, interruptedCount: 3 };
    await mount();
    expect(countText()).toBe("3");
  });

  it("follows the count when the session version moves", async () => {
    reply = { version: 1, sessions: {}, interruptedCount: 3 };
    await mount();
    reply = { version: 2, sessions: {}, interruptedCount: 0 };
    await nextPoll();
    expect(countText()).toBe("0");
  });

  it("keeps the count across an unchanged-version reply, which carries no sessions", async () => {
    reply = { version: 1, sessions: {}, interruptedCount: 2 };
    await mount();
    reply = { version: 1 };
    await nextPoll();
    expect(countText()).toBe("2");
  });

  it("hears a restarted daemon whose version collides with the one it had", async () => {
    reply = { version: 3, sessions: {}, interruptedCount: 0 };
    await mount();
    // The daemon goes down and comes back counting from 0 — and lands on the
    // same version, with chats it just flagged. A poll that echoed `v=3` would
    // be told nothing changed.
    down = true;
    await nextPoll();
    down = false;
    reply = { version: 3, sessions: {}, interruptedCount: 2 };
    await nextPoll();
    expect(asked[asked.length - 1].has("v")).toBe(false);
    expect(countText()).toBe("2");
  });
});
