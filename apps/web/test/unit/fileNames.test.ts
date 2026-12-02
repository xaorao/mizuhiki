import { describe, expect, it } from "vitest";
import { resultsFileBase } from "../../src/forms/results/exportName";

const day = new Date("2026-12-01T10:00:00Z");

describe("names of files this device writes", () => {
  it("form results keep every letter of the title, dakuten included", () => {
    expect(resultsFileBase("全フィールド", day)).toBe("全フィールド-responses-2026-12-01");
    // A decomposed title (as some keyboards send it) is composed, not stripped.
    expect(resultsFileBase("バズ", day)).toBe("バズ-responses-2026-12-01");
    expect(resultsFileBase("Café Survey: 2026!", day)).toBe("café-survey-2026-responses-2026-12-01");
    expect(resultsFileBase("???", day)).toBe("form-responses-2026-12-01");
  });
});
