import { describe, expect, it } from "vitest";
import { autoSkipReasonText, skipReasonText } from "./interruptedRuns";

describe("skipReasonText", () => {
  it("words every known reason and passes an unknown one through", () => {
    expect(skipReasonText("not_found")).toBe("chat not found");
    expect(skipReasonText("already_continuing")).toBe("already being continued");
    expect(skipReasonText("running")).toMatch(/transcript is still being written/);
    expect(skipReasonText("previous_run_alive")).toBe("the previous run is still shutting down — try again in a few seconds");
    expect(skipReasonText("some_new_reason")).toBe("some new reason");
  });
});

describe("autoSkipReasonText", () => {
  it("keeps the detail of a reason this bundle doesn't know", () => {
    expect(autoSkipReasonText("too_old")).toBe("Not resumed automatically: cut off too long ago");
    expect(autoSkipReasonText("refused_at_start")).toBe("Not resumed automatically: refused at start");
  });

  it("words every reason #653 sends", () => {
    for (const reason of ["too_old", "already_auto_continued", "auto_continue_refused", "previous_run_alive", "may_still_be_running"] as const) {
      const text = autoSkipReasonText(reason);
      expect(text).not.toContain("_");
      expect(text.length).toBeGreaterThan("Not resumed automatically: ".length + 5);
    }
    expect(autoSkipReasonText("auto_continue_refused")).toBe("Not resumed automatically: it was tried but refused; you can continue it yourself");
  });
});
