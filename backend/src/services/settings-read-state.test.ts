import { describe, expect, it } from "vitest";
import { describeSettingsReadError } from "./settings-read-state.js";

/** What V8 says for each malformed input, reduced to structure: never a character of the input. */
const parseError = (text: string): unknown => {
  try {
    JSON.parse(text);
  } catch (err) {
    return err;
  }
  throw new Error("parsed");
};

describe("describeSettingsReadError", () => {
  it.each([
    [`{"apiKey":"sk-SECRET6789","x":}`, "Invalid JSON: unexpected token"],
    [`{"apiKey": sk-SECRET}`, "Invalid JSON: unexpected token"],
    [`{"apiKey":"sk-SECRET"`, "Invalid JSON at position 21 (line 1 column 22)"],
    [`{"a":1}sk-SECRET`, "Invalid JSON at position 7 (line 1 column 8)"],
    ["", "Invalid JSON: unexpected end of input"],
  ])("%j → %s", (text, expected) => {
    const described = describeSettingsReadError(parseError(text));
    expect(described).toBe(expected);
    expect(described).not.toMatch(/SECRET|sk-/);
  });

  it("passes a filesystem error through (it names the path, not the contents)", () => {
    const err = Object.assign(new Error("EACCES: permission denied, open '/data/agent-settings.json'"), { code: "EACCES" });
    expect(describeSettingsReadError(err)).toBe("EACCES: permission denied, open '/data/agent-settings.json'");
  });
});
