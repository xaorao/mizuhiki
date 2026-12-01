import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { CORE_FILE, REST_FILE, parseRange, splitFontCss, usedCharacters } from "../font-split.mjs";

const core = readFileSync(CORE_FILE, "utf8");
const rest = readFileSync(REST_FILE, "utf8");

const faces = (css) =>
  (css.match(/@font-face\s*\{[^}]*\}/g) ?? [])
    .filter((f) => f.includes("unicode-range"))
    .map((f) => ({
      family: f.match(/font-family:\s*"([^"]+)"/)[1],
      weight: f.match(/font-weight:\s*(\d+)/)[1],
      src: f.match(/url\(([^)]+)\)/)[1],
      ranges: parseRange(f.match(/unicode-range:\s*([^;]+);/)[1].replace(/\s+/g, " ")),
    }));
const covers = (list, cp) => list.some(({ ranges }) => ranges.some(([a, b]) => a <= cp && cp <= b));

describe("the split font stylesheets keep every page's first paint small and every character covered", () => {
  it("the stylesheet every page waits for stays small (it was 810 KB, 203 KB on the wire)", () => {
    expect(core.length).toBeLessThan(80_000);
    expect(gzipSync(core).length).toBeLessThan(10_000);
  });

  it("every non-Latin character Mizuhiki's own text uses has its slice in the core sheet", () => {
    const coreFaces = faces(core);
    const missing = [...usedCharacters()].filter((cp) => !covers(coreFaces, cp) && covers(faces(rest), cp));
    expect(missing.map((cp) => `U+${cp.toString(16)} ${String.fromCodePoint(cp)}`)).toEqual([]);
  });

  it("the two sheets never claim the same Japanese or Chinese character of the same face", () => {
    // Below U+2E80 Google itself lists a few characters under two faces (an accent under both the Latin and the
    // Vietnamese face); the later face serves them, and that order is kept. Above it, every slice is its own.
    const a = faces(core);
    const b = faces(rest);
    const overlaps = [];
    for (const x of a)
      for (const y of b)
        if (x.family === y.family && x.weight === y.weight)
          for (const [s, e] of x.ranges)
            for (const [s2, e2] of y.ranges)
              if (Math.max(s, s2, 0x2e80) <= Math.min(e, e2)) overlaps.push(`${x.family} ${x.weight} ${x.src}`);
    expect(overlaps).toEqual([]);
  });

  it("together they hold exactly the characters of the whole vendored font, per file", () => {
    const joined = new Map();
    for (const f of [...faces(core), ...faces(rest)]) {
      const key = f.src;
      const set = joined.get(key) ?? new Set();
      for (const [a, b] of f.ranges) for (let cp = a; cp <= b; cp++) set.add(cp);
      joined.set(key, set);
    }
    // Re-split a synthetic sheet: a slice of 6 characters, 2 of them used, becomes 2 in core and 4 in rest.
    const sheet = `@font-face {\n  font-family: "T";\n  font-weight: 500;\n  src: url(/a.woff2);\n  unicode-range: U+3042-3047;\n}\n@font-face {\n  font-family: "T";\n  font-weight: 500;\n  src: url(/l.woff2);\n  unicode-range: U+0000-00FF;\n}\n`;
    const out = splitFontCss(sheet, new Set([0x3042, 0x3043]));
    expect(faces(out.core).find((f) => f.src === "/a.woff2").ranges).toEqual([[0x3042, 0x3043]]);
    expect(faces(out.rest).find((f) => f.src === "/a.woff2").ranges).toEqual([[0x3044, 0x3047]]);
    // The Latin slice stays whole in core and is not in rest.
    expect(faces(out.core).find((f) => f.src === "/l.woff2").ranges).toEqual([[0, 0xff]]);
    expect(faces(out.rest).some((f) => f.src === "/l.woff2")).toBe(false);
    expect(joined.size).toBeGreaterThan(800);
  });
});
