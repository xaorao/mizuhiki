import { describe, expect, it } from "vitest";
import { wordsFor } from "../../src/capsules/safetyView";

const g1 = "qor1guardianone";
const g2 = "qor1guardiantwo";
const found1 = { guardian: g1, words: "save frown idea pet merit congress" };

describe("the safety words a guardian check may show", () => {
  it("shows a guardian their own words once they are worked out", () => {
    expect(wordsFor(found1, g1)).toBe("save frown idea pet merit congress");
  });
  it("shows nothing while the words are still being worked out", () => {
    expect(wordsFor(null, g1)).toBeNull();
  });
  it("never shows the previous guardian's words for the next guardian", () => {
    // The first guardian's words are still held when the owner opens the check for the second one.
    expect(wordsFor(found1, g2)).toBeNull();
  });
  it("shows nothing when no check is open, whatever is held", () => {
    expect(wordsFor(found1, null)).toBeNull();
  });
  it("keeps 'could not be read' (empty words) for the guardian it was for only", () => {
    expect(wordsFor({ guardian: g2, words: "" }, g2)).toBe("");
    expect(wordsFor({ guardian: g2, words: "" }, g1)).toBeNull();
  });
});
