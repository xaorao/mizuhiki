import { describe, expect, it } from "vitest";
import { resultsFileBase } from "../../src/forms/results/exportName";
import { exportEntryName } from "../../src/settings/engine";

const day = new Date("2026-12-01T10:00:00Z");

describe("names of files this device writes", () => {
  it("form results keep every letter of the title, dakuten included", () => {
    expect(resultsFileBase("全フィールド", day)).toBe("全フィールド-responses-2026-12-01");
    // A decomposed title (as some keyboards send it) is composed, not stripped.
    expect(resultsFileBase("バズ", day)).toBe("バズ-responses-2026-12-01");
    expect(resultsFileBase("Café Survey: 2026!", day)).toBe("café-survey-2026-responses-2026-12-01");
    expect(resultsFileBase("???", day)).toBe("form-responses-2026-12-01");
  });

  it("export zip entries keep Unicode names and replace only what a zip or file system cannot hold", () => {
    expect(exportEntryName("scan 日本語.png")).toBe("scan 日本語.png");
    expect(exportEntryName("note ✓.txt")).toBe("note ✓.txt");
    expect(exportEntryName("ハ\u3099ス\u3099.pdf")).toBe("バズ.pdf");
    expect(exportEntryName("../../etc/passwd")).toBe(".._.._etc_passwd");
    expect(exportEntryName('a:b*c?"d<e>f|g\\h.txt')).toBe("a_b_c_d_e_f_g_h.txt");
    expect(exportEntryName("bell\u0007.txt")).toBe("bell_.txt");
    expect(exportEntryName("report. ")).toBe("report");
    expect(exportEntryName("CON.txt")).toBe("_CON.txt");
    expect(exportEntryName("..")).toBe("file");
    expect(exportEntryName("")).toBe("file");
    // Cut by character, so a name of emoji is never left with half a surrogate pair.
    expect(exportEntryName("😀".repeat(100))).toBe("😀".repeat(80));
  });
});
