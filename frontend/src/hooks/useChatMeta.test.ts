import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { parseChatMeta, providerKindOf, useChatMeta } from "./useChatMeta";

const NATIVE = {
  parentThreadId: "thread-1",
  inferredParentChatId: "chat-parent",
  lifecycle: "active",
  management: "read-only",
  controlNote: "note",
};

describe("parseChatMeta", () => {
  it("reads every field the chat page uses", () => {
    const meta = parseChatMeta(
      JSON.stringify({
        provider: "codex",
        jobRunId: "run-1",
        nativeAgent: NATIVE,
        parentChatId: "chat-explicit",
        // A stale key from the retired ACP harness: ignored, not surfaced.
        acpProviderId: "opencode",
        model: "gpt-5",
        effort: "high",
        defaultPermissions: { fileRead: "allow" },
        agentAlias: "forge",
      }),
    );
    expect(meta).toEqual({
      provider: "codex",
      jobRunId: "run-1",
      nativeAgent: NATIVE,
      parentChatId: "chat-explicit",
      treeParentChatId: "chat-explicit",
      model: "gpt-5",
      effort: "high",
      defaultPermissions: { fileRead: "allow" },
      agentAlias: "forge",
    });
  });

  it("falls back to the legacy forkedFrom for the tree parent, as the server's getParentChatId does", () => {
    const legacy = parseChatMeta(JSON.stringify({ forkedFrom: "old-parent" }));
    expect(legacy.parentChatId).toBeUndefined();
    expect(legacy.treeParentChatId).toBe("old-parent");
    expect(parseChatMeta(JSON.stringify({ parentChatId: "p", forkedFrom: "f" })).treeParentChatId).toBe("p");
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["an empty string", ""],
    ["malformed JSON", "{not json"],
    ["truncated JSON", '{"provider":"codex"'],
    ["JSON null", "null"],
    ["a JSON number", "42"],
    ["a JSON string", '"codex"'],
    ["a JSON array", '["codex"]'],
  ])("reads %s as carrying nothing", (_label, metadata) => {
    const meta = parseChatMeta(metadata);
    expect(meta.provider).toBeNull();
    expect(meta.jobRunId).toBeUndefined();
    expect(meta.nativeAgent).toBeUndefined();
    expect(meta.parentChatId).toBeUndefined();
    expect(meta.model).toBeUndefined();
    expect(meta.effort).toBeUndefined();
    expect(meta.defaultPermissions).toBeUndefined();
    expect(meta.agentAlias).toBeUndefined();
  });

  it("reads the review-chain toggles only as explicit true, and omits them when both are off", () => {
    expect(parseChatMeta(JSON.stringify({ modelReview: true })).review).toEqual({ modelReview: true, parentAnswers: false });
    expect(parseChatMeta(JSON.stringify({ parentAnswers: true, modelReview: "yes" })).review).toEqual({ modelReview: false, parentAnswers: true });
    expect(parseChatMeta(JSON.stringify({ modelReview: null })).review).toBeUndefined();
  });

  it("reads who answers the chat's questions, omitting the default and anything unknown", () => {
    expect(parseChatMeta(JSON.stringify({ questionRouting: "parent" })).questionRouting).toBe("parent");
    expect(parseChatMeta(JSON.stringify({ questionRouting: "parent_decides" })).questionRouting).toBe("parent_decides");
    for (const value of ["user", "robots", true, null]) expect(parseChatMeta(JSON.stringify({ questionRouting: value })).questionRouting).toBeUndefined();
  });

  it("drops fields of the wrong type rather than passing them on", () => {
    const meta = parseChatMeta(JSON.stringify({ provider: 7, jobRunId: 1, parentChatId: {}, acpProviderId: false, model: null, effort: 3, agentAlias: [] }));
    expect(meta).toEqual(parseChatMeta("{}"));
  });

  it("keeps an empty model (an explicit 'no override'), but not an empty provider, parent or alias", () => {
    const meta = parseChatMeta(JSON.stringify({ provider: "", model: "", parentChatId: "", agentAlias: "" }));
    expect(meta.provider).toBeNull();
    expect(meta.model).toBe("");
    expect(meta.parentChatId).toBeUndefined();
    expect(meta.agentAlias).toBeUndefined();
  });

  it("treats falsy nativeAgent and defaultPermissions as absent", () => {
    const meta = parseChatMeta(JSON.stringify({ nativeAgent: null, defaultPermissions: 0 }));
    expect(meta.nativeAgent).toBeUndefined();
    expect(meta.defaultPermissions).toBeUndefined();
  });

  it("passes an unrecognized provider through raw — the badge names retired harnesses", () => {
    expect(parseChatMeta(JSON.stringify({ provider: "openrouter" })).provider).toBe("openrouter");
  });
});

describe("providerKindOf", () => {
  it.each(["codex", "pi"])("keeps %s", (kind) => {
    expect(providerKindOf(kind)).toBe(kind);
  });

  it.each([null, "claude-code", "openrouter", "cline", "acp", "something-new"])("collapses %s to claude-code", (raw) => {
    expect(providerKindOf(raw)).toBe("claude-code");
  });
});

describe("useChatMeta", () => {
  it("parses once per metadata string, so derived objects keep their identity across renders", () => {
    const metadata = JSON.stringify({ nativeAgent: NATIVE });
    const { result, rerender } = renderHook(({ m }) => useChatMeta(m), { initialProps: { m: metadata } });
    const first = result.current;
    rerender({ m: metadata });
    expect(result.current).toBe(first);
    expect(result.current.nativeAgent).toBe(first.nativeAgent);

    rerender({ m: JSON.stringify({ nativeAgent: NATIVE }) }); // equal text, new string: same value
    expect(result.current).toBe(first);

    rerender({ m: JSON.stringify({ provider: "pi" }) });
    expect(result.current).not.toBe(first);
    expect(result.current.provider).toBe("pi");
  });

  it("survives malformed metadata", () => {
    const { result } = renderHook(() => useChatMeta("{oops"));
    expect(result.current.provider).toBeNull();
  });
});
