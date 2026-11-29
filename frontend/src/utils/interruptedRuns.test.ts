import { describe, expect, it } from "vitest";
import { autoSkipReasonText, skipReasonText } from "./interruptedRuns";

describe("skipReasonText", () => {
  it("words every known reason and passes an unknown one through", () => {
    expect(skipReasonText("not_found")).toBe("chat not found");
    expect(skipReasonText("already_continuing")).toBe("already being continued");
    expect(skipReasonText("some_new_reason")).toBe("some new reason");
  });
});

describe("autoSkipReasonText", () => {
  it("keeps the detail of a reason this bundle doesn't know", () => {
    expect(autoSkipReasonText("too_old")).toBe("Not resumed automatically: cut off too long ago");
    expect(autoSkipReasonText("refused_at_start")).toBe("Not resumed automatically: refused at start");
  });
});
