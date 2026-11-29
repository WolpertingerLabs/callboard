// @vitest-environment jsdom
/**
 * `interruptedCount` from the session poll, as `useInterruptedCount()` reads
 * it: the number while the daemon sends one, and null — "no information", so
 * no banner — against a daemon that predates the field.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { SessionProvider, useInterruptedCount } from "./SessionContext";

/** What the fake daemon answers; `version` moves only when the test says the sessions changed. */
let reply: Record<string, unknown> = {};

function installFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, json: async () => ({ metadataVersion: 1, activeSummons: {}, ...reply }) }) as unknown as Response),
  );
}

function Probe() {
  const count = useInterruptedCount();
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

describe("useInterruptedCount", () => {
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
});
