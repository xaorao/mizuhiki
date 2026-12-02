import { describe, expect, it } from "vitest";
import { clipAtWord } from "@/lib/clipText";

describe("clipping a quote at a word", () => {
  it("leaves a text that fits alone", () => {
    expect(clipAtWord("Short note.", 280)).toBe("Short note.");
    expect(clipAtWord("x".repeat(280), 280)).toBe("x".repeat(280));
  });
  it("ends a long text at a whole word with an ellipsis, never mid-word", () => {
    const long = "Very long message line. ".repeat(40);
    const out = clipAtWord(long, 280);
    expect(out.endsWith("…")).toBe(true);
    expect(Array.from(out).length).toBeLessThanOrEqual(280);
    expect(out).toMatch(/(Very|long|message|line\.)…$/);
    expect(out).not.toMatch(/messag…$/);
  });
  it("cuts Japanese at a word too, and mixed text keeps its last whole word", () => {
    const out = clipAtWord("Very long message line. 長いメッセージ。 ".repeat(120), 280);
    expect(out.endsWith("…")).toBe(true);
    expect(Array.from(out).length).toBeLessThanOrEqual(280);
    // The last thing before the ellipsis is a whole word of the original, never part of one.
    expect(out).toMatch(/(Very|long|message|line\.|長い|メッセージ|メッセージ。)…$/);
  });
  it("cuts a single word longer than the limit by character, never splitting an emoji", () => {
    expect(clipAtWord("a".repeat(300), 10)).toBe(`${"a".repeat(9)}…`);
    expect(clipAtWord("😀".repeat(20), 5)).toBe("😀😀😀😀…");
  });
});
