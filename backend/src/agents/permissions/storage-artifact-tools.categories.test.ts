/**
 * Permission gates for the twelve storage/artifact tools.
 *
 * They are Callboard tools, so every engine decides them from the shared gate
 * table (callboardToolPolicy.ts) — pi under their bare names, Claude Code as
 * `mcp__callboard-tools__<name>`. The categories are the ones pi pinned before
 * the table existed; `source_path` additionally needs `fileRead`, because it
 * copies any file the callboard process can read.
 *
 * `render_artifact` is input-aware: a storage binding that resolves to
 * readwrite (asked for, or the artifact's declared access when not, or unknown)
 * hands the rendered document writes and deletes, so it also needs fileWrite.
 */
import { describe, expect, it } from "vitest";
import { callboardToolGate, callboardToolGateByBareName, claudeCallboardGate, type GateContext } from "./callboardToolPolicy.js";
import { getCallboardGateResolver } from "./categorizers.js";

const EXPECTED = {
  list_storage_keys: ["fileRead"],
  list_storage_items: ["fileRead"],
  read_storage_item: ["fileRead"],
  list_artifacts: ["fileRead"],
  read_artifact: ["fileRead"],
  create_storage_key: ["fileWrite"],
  save_storage_item: ["fileWrite"],
  delete_storage_item: ["fileWrite"],
  delete_storage_key: ["fileWrite"],
  save_artifact: ["fileWrite"],
  delete_artifact: ["fileWrite"],
} as const;

const NAMES = Object.keys(EXPECTED) as (keyof typeof EXPECTED)[];

describe("storage/artifact tool gates", () => {
  it.each(NAMES)("%s: the same gate on every engine", (name) => {
    expect(callboardToolGate("callboard-tools", name, {})).toEqual(EXPECTED[name]);
    expect(callboardToolGateByBareName(name, {})).toEqual(EXPECTED[name]);
    expect(getCallboardGateResolver("pi")(name, {})).toEqual(EXPECTED[name]);
    const injected = new Set(["callboard-tools"]);
    expect(claudeCallboardGate(`mcp__callboard-tools__${name}`, {}, { injected })).toEqual(EXPECTED[name]);
    expect(getCallboardGateResolver("claude-code", { injected })(`mcp__callboard-tools__${name}`, {})).toEqual(EXPECTED[name]);
  });

  it.each(["save_storage_item", "save_artifact"])("%s with source_path also needs fileRead", (name) => {
    expect(callboardToolGateByBareName(name, { source_path: "/etc/passwd" })).toEqual(["fileWrite", "fileRead"]);
  });
});

describe("render_artifact: a readwrite storage binding needs fileWrite, on every engine", () => {
  const DECLARED: Record<string, "none" | "read" | "readwrite"> = { rw: "readwrite", ro: "read", off: "none" };
  const ctx: GateContext = { artifactStorageAccess: (id) => DECLARED[id] };
  const R = ["fileRead"];
  const RW = ["fileRead", "fileWrite"];

  /** Every resolver an engine decides with, each handed the session's context. */
  function gates(input: Record<string, unknown>, context: GateContext | undefined) {
    const injected = new Set(["callboard-tools"]);
    return [
      callboardToolGate("callboard-tools", "render_artifact", input, context),
      callboardToolGateByBareName("render_artifact", input, context),
      getCallboardGateResolver("pi", { ctx: context })("render_artifact", input),
      claudeCallboardGate("mcp__callboard-tools__render_artifact", input, { injected, ctx: context }),
      getCallboardGateResolver("claude-code", { injected, ctx: context })("mcp__callboard-tools__render_artifact", input),
    ];
  }

  it.each([
    ["unbound", { id: "rw" }, ctx, R],
    ["unbound, storage_access ignored without a key", { id: "rw", storage_access: "readwrite" }, ctx, R],
    ["bound to a readwrite artifact", { id: "rw", storage_key: "k" }, ctx, RW],
    ["bound to a read artifact", { id: "ro", storage_key: "k" }, ctx, R],
    ["bound to a none artifact (the handler refuses it)", { id: "off", storage_key: "k" }, ctx, R],
    ["bound to an artifact that cannot be looked up", { id: "missing", storage_key: "k" }, ctx, RW],
    ["storage_access read on a readwrite artifact", { id: "rw", storage_key: "k", storage_access: "read" }, ctx, R],
    ["storage_access readwrite on a read artifact", { id: "ro", storage_key: "k", storage_access: "readwrite" }, ctx, RW],
    ["bound, with no context (strict)", { id: "ro", storage_key: "k" }, undefined, RW],
    ["bound, with a context that has no lookup", { id: "ro", storage_key: "k" }, {}, RW],
    ["bound, with a non-string id", { id: 5, storage_key: "k" }, ctx, RW],
  ] as const)("%s", (_label, input, context, expected) => {
    for (const gate of gates(input as Record<string, unknown>, context)) expect(gate).toEqual(expected);
  });
});
