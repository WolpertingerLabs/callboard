import { describe, expect, it } from "vitest";
import { controlWithdrawnNotice, formatRideAlongBlock } from "./rideAlong.js";
import { CONTINUE_PROMPT, CONTINUE_PROMPTS, RESTART_CONTINUE_HEAD, buildRestartContinuePrompt, isRestartContinuePrompt } from "./continuePrompt.js";

describe("CONTINUE_PROMPT", () => {
  it("keeps the exact text transcripts recognise (moved, never reworded)", () => {
    expect(CONTINUE_PROMPT).toBe(
      "Your previous turn was interrupted, but that was not a request to stop. Resume the task you were working on from exactly where you left off. If a tool call was cut off before it finished, run it again.",
    );
    expect(CONTINUE_PROMPTS.has(CONTINUE_PROMPT)).toBe(true);
  });
});

describe("buildRestartContinuePrompt", () => {
  it("is the head and the resume line alone when nothing else was cut off", () => {
    const text = buildRestartContinuePrompt({ resumed: [], pending: [], dismissed: [] });
    expect(text.split("\n\n")).toEqual([
      RESTART_CONTINUE_HEAD,
      "Resume the task from where you left off. If a tool call was cut off, run it again — except any that started or messaged the chats below.",
    ]);
  });

  it("lists each relative under its resolution and omits empty sections", () => {
    const text = buildRestartContinuePrompt({
      resumed: [{ chatId: "c1", title: "Child one" }],
      pending: [],
      dismissed: [{ chatId: "c3", title: null }],
    });
    expect(text.startsWith(RESTART_CONTINUE_HEAD)).toBe(true);
    expect(text).toContain('have been resumed:\n- "Child one" (c1)\nDo not start or message them again.');
    expect(text).not.toContain("not resumed yet");
    expect(text).toContain("(dismissed by the user):\n- c3\nThey will not finish");
  });

  it("names pending relatives", () => {
    const text = buildRestartContinuePrompt({ resumed: [], pending: [{ chatId: "c2", title: "Two" }], dismissed: [] });
    expect(text).toContain('Also cut off, not resumed yet (the user may resume them):\n- "Two" (c2)');
    expect(text).not.toContain("have been resumed");
  });
});

describe("isRestartContinuePrompt", () => {
  const briefing = buildRestartContinuePrompt({ resumed: [{ chatId: "c1", title: "x" }], pending: [], dismissed: [] });

  it("recognises a briefing by its head", () => {
    expect(isRestartContinuePrompt(briefing)).toBe(true);
    expect(isRestartContinuePrompt(`  ${briefing}`)).toBe(true);
  });

  it("recognises a briefing behind a ride-along block", () => {
    expect(
      isRestartContinuePrompt(`${formatRideAlongBlock([controlWithdrawnNotice("browser", "3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b", "revoked")])}\n\n${briefing}`),
    ).toBe(true);
  });

  it("does not take the plain Continue prompt or other text for one", () => {
    expect(isRestartContinuePrompt(CONTINUE_PROMPT)).toBe(false);
    expect(isRestartContinuePrompt(`Please read: ${RESTART_CONTINUE_HEAD}`)).toBe(false);
  });
});
