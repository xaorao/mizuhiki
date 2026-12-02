import { describe, expect, it } from "vitest";
import { claimStageText, typedName, type ClaimStage } from "../../src/lib/names";

const STAGES: ClaimStage[] = ["check", "commit", "wait", "claim", "confirm"];
const LONGEST = "a-thirty-character-name-123456";

describe("the steps of claiming a name", () => {
  it("keep the button label short at every step, so the dialog never widens past a phone", () => {
    for (const st of STAGES) expect(claimStageText(st, LONGEST, 3599).button.length).toBeLessThanOrEqual(16);
  });
  it("name the exact name being claimed in the status line", () => {
    for (const st of STAGES) expect(claimStageText(st, LONGEST, 95).status).toContain(`@${LONGEST}`);
  });
  it("show the time left while the name is held", () => {
    expect(claimStageText("wait", "kinari", 95)).toEqual({
      button: "Holding · 1:35",
      status: "Holding @kinari for you, so nobody can take it first (1:35 left).",
    });
    expect(claimStageText("wait", "kinari").button).toBe("Holding");
  });
});

describe("the name a claim field holds", () => {
  it("is the exact name that would be claimed, and says when that differs from what was typed", () => {
    expect(typedName("has space")).toEqual({ name: "hasspace", changed: true });
    expect(typedName("UPPER")).toEqual({ name: "upper", changed: true });
    expect(typedName("my ")).toEqual({ name: "my", changed: true });
    expect(typedName("kinari.studio")).toEqual({ name: "kinari.studio", changed: false });
  });
  it("does not count a leading @ as a change: the field shows the @ already", () => {
    expect(typedName("@kinari")).toEqual({ name: "kinari", changed: false });
  });
});
