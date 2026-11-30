import { describe, expect, it, vi } from "vitest";
vi.mock("../agents/factory.js", () => ({ getSessionProviders: () => [] }));
import { discoverChatCorpus } from "./chat-discovery.js";
import type { SessionProvider } from "../agents/ports/SessionProvider.js";
const entries = Array.from({ length: 10050 }, (_, i) => ({
  sessionId: String(i),
  folder: "/work/repo",
  displayFolder: "/work/repo",
  filePath: "/log/" + i,
  createdAt: new Date(0),
  updatedAt: new Date(i),
}));
describe("complete provider traversal", () => {
  it("enumerates beyond the former 9999 cap and merges providers globally", async () => {
    const p = {
      kind: "codex",
      discoverSessions: ({ limit, offset }: { limit: number; offset: number }) => ({ sessions: entries.slice(offset, offset + limit), total: entries.length }),
    } as unknown as SessionProvider;
    const result = await discoverChatCorpus([p]);
    expect(result.sessions).toHaveLength(10050);
    expect(result.sessions[0].sessionId).toBe("10049");
    expect(result.warnings).toEqual([]);
  });
  it("reports a stalled adapter or provider error rather than silently claiming completion", async () => {
    const p = { kind: "codex", discoverSessions: () => ({ sessions: entries.slice(0, 10), total: 50 }) } as unknown as SessionProvider;
    expect((await discoverChatCorpus([p])).warnings).toHaveLength(1);
    p.discoverSessions = () => {
      throw Error("offline");
    };
    expect((await discoverChatCorpus([p])).warnings[0]).toContain("offline");
  });
});

it("requests a complete provider corpus in one scan, not one sweep per thousand rows", async () => {
  const discoverSessions = vi.fn(({ limit, offset }) => ({ sessions: entries.slice(offset, offset + limit), total: entries.length }));
  expect((await discoverChatCorpus([{ kind: "claude-code", discoverSessions } as unknown as SessionProvider])).sessions).toHaveLength(10050);
  expect(discoverSessions).toHaveBeenCalledTimes(1);
});
