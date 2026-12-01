import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  KNOT_COLOURS,
  KNOT_ORNAMENTS,
  KNOT_WEAVES,
  knotFromHex,
  knotHash,
  knotWords,
  sha256Hex,
  utf8,
  type KnotDescription,
} from "@mizuhiki/core";
import { KeyKnot } from "../src/KeyKnot";
import { Knot } from "../src/Knot";
import { findCrossings, knotArt, overPasses, resample, type KnotArt, type Pt } from "../src/knotGeometry";

const description = (o: Partial<KnotDescription>): KnotDescription => ({
  version: 1,
  form: "ring",
  name: "hana",
  loops: 5,
  twists: 2,
  symmetry: "rotational",
  hand: "left",
  cords: ["cord", "mochi"],
  accent: "gold",
  ornament: "none",
  ...o,
});

/** Every point of path data written as `M x y` and relative `c` segments, as absolute positions. */
function points(d: string): (readonly [number, number])[] {
  const t = d.match(/[McZ]|-?(?:\d+\.?\d*|\.\d+)/g) ?? [];
  const out: (readonly [number, number])[] = [];
  let x = 0;
  let y = 0;
  for (let i = 0; i < t.length;) {
    const cmd = t[i++];
    if (cmd === "M") {
      x = Number(t[i++]);
      y = Number(t[i++]);
      out.push([x, y]);
    } else if (cmd === "c") {
      const v = t.slice(i, i + 6).map(Number) as [number, number, number, number, number, number];
      i += 6;
      out.push([x + v[0], y + v[1]], [x + v[2], y + v[3]], [x + v[4], y + v[5]]);
      x += v[4];
      y += v[5];
    }
  }
  return out;
}
const numbers = (art: KnotArt): number[] =>
  [...art.base, ...art.over].flatMap((c) => [c.d, c.half, c.body ?? ""].flatMap((p) => points(p).flat()));

describe("a woven ring is a Turk's head", () => {
  // A Turk's head of L leads and B bights crosses itself B (L - 1) times, which is how the drawing is checked.
  for (const form of ["ring", "oval"] as const)
    for (const [leads, bights] of KNOT_WEAVES)
      it(`${form} with ${leads} leads and ${bights} bights crosses itself ${bights * (leads - 1)} times, one pass over each`, () => {
        for (const size of [24, 160]) {
          const art = knotArt(description({ form, loops: bights, twists: leads }), size);
          expect(art.crossings).toBe(bights * (leads - 1));
          expect(art.over).toHaveLength(art.crossings);
        }
      });

  it("gives every crossing exactly one pass over, and the passes alternate along the cord", () => {
    // A square of two loops crossing twice: the figure of eight laid flat has one crossing, so use a trefoil.
    const pts: Pt[] = [];
    for (let k = 0; k < 600; k++) {
      const t = (k / 600) * Math.PI * 2;
      pts.push({
        x: 100 + 40 * (1 + 0.5 * Math.cos(3 * t)) * Math.cos(2 * t),
        y: 100 + 40 * (1 + 0.5 * Math.cos(3 * t)) * Math.sin(2 * t),
      });
    }
    const ring = resample(pts, true, 3);
    const crossings = findCrossings(ring);
    expect(crossings).toHaveLength(3);
    for (const flip of [false, true]) {
      const over = overPasses(crossings, flip);
      expect(over).toHaveLength(3);
      expect(new Set(over.map((o) => o.c)).size).toBe(3);
    }
    // Flipping gives the mirror weave: the pass that was over is now under.
    const a = overPasses(crossings, false).map((o) => o.pos);
    const b = overPasses(crossings, true).map((o) => o.pos);
    expect(a.some((p) => b.includes(p))).toBe(false);
  });

  it("the hand of the knot swaps every over and under", () => {
    const left = knotArt(description({ hand: "left" }), 160);
    const right = knotArt(description({ hand: "right" }), 160);
    expect(left.over.map((c) => c.d)).not.toEqual(right.over.map((c) => c.d));
    expect(left.base[0]?.d).toBe(right.base[0]?.d);
  });
});

describe("every knot stays inside its box", () => {
  const all: KnotDescription[] = [];
  for (const form of ["ring", "oval"] as const)
    for (const [twists, loops] of KNOT_WEAVES)
      for (const ornament of KNOT_ORNAMENTS) all.push(description({ form, twists, loops, ornament }));
  for (const loops of [2, 4, 6])
    for (const twists of [1, 2, 3])
      for (const ornament of KNOT_ORNAMENTS)
        all.push(description({ form: "bow", name: "cho", loops, twists, symmetry: "mirror", ornament }));

  it.each([24, 48, 160])("at %i px, with every ornament", (size) => {
    for (const d of all) {
      const art = knotArt(d, size);
      const reach = art.w / 2 + art.o;
      const pairs = (paths: string[]) => paths.flatMap(points);
      const cords = [...art.base, ...art.over];
      // The outline reaches `reach` beyond the centre line; the coloured half lies inside the cord, `w / 2` at most.
      for (const [paths, margin] of [
        [cords.flatMap((c) => [c.d, c.body ?? c.d]), reach],
        [cords.map((c) => c.half), art.w / 2],
      ] as const)
        for (const [x, y] of pairs(paths)) {
          const where = `${d.form} ${d.loops}/${d.twists} ${d.ornament} at ${size}px: (${x}, ${y})`;
          expect(x - margin, where).toBeGreaterThanOrEqual(-0.5);
          expect(y - margin, where).toBeGreaterThanOrEqual(-0.5);
          expect(x + margin, where).toBeLessThanOrEqual(200.5);
          expect(y + margin, where).toBeLessThanOrEqual(200.5);
        }
      expect(numbers(art).length).toBeGreaterThan(0);
      for (const sh of art.top) {
        const box =
          sh.t === "circle"
            ? [sh.cx - sh.r, sh.cy - sh.r, sh.cx + sh.r, sh.cy + sh.r]
            : sh.t === "rect"
              ? [sh.x, sh.y, sh.x + sh.w, sh.y + sh.h]
              : [0, 0, 200, 200];
        expect(Math.min(box[0] as number, box[1] as number)).toBeGreaterThanOrEqual(-0.5);
        expect(Math.max(box[2] as number, box[3] as number)).toBeLessThanOrEqual(200.5);
      }
    }
  });

  it("draws the same shapes for the same description, and different shapes for different ones", () => {
    const a = knotArt(description({}), 160);
    expect(knotArt(description({}), 160)).toEqual(a);
    expect(knotArt(description({ loops: 7 }), 160).base[0]?.d).not.toBe(a.base[0]?.d);
    expect(knotArt(description({ form: "oval" }), 160).base[0]?.d).not.toBe(a.base[0]?.d);
  });
});

describe("the picture", () => {
  const FIXED = [
    "7F3A91C022BE0D14", // ring, flower knot
    "0000000000000001", // ring with a coin
    "FFFFFFFFFFFFFFFF", // bow
    sha256Hex(utf8("mizuhiki")), // bow of six ears
    sha256Hex(utf8("knot-golden-oval")), // oval, awaji
    sha256Hex(utf8("knot-golden-bow")), // bow with a seal
  ];
  const markup = (fp: string, size = 160) => renderToStaticMarkup(createElement(KeyKnot, { fingerprint: fp, size }));

  it("is named for a screen reader, with the knot in words and the first eight digits of the fingerprint", () => {
    const svg = markup("7F3A91C022BE0D14");
    const d = knotFromHex("7F3A91C022BE0D14");
    expect(svg).toContain('role="img"');
    expect(svg).toContain(`aria-label="Knot: ${knotWords(d)}. Fingerprint 7F3A 91C0 and more."`);
    expect(svg).toContain(`data-knot="${knotHash(d)}"`);
    expect(
      renderToStaticMarkup(createElement(KeyKnot, { fingerprint: "7F3A91C0", label: "Knot of Aria's key" })),
    ).toContain('aria-label="Knot of Aria&#x27;s key: ');
    expect(renderToStaticMarkup(createElement(KeyKnot, { fingerprint: "7F3A91C0" }))).toContain(
      "Fingerprint 7F3A 91C0.",
    );
  });

  it("draws the same knot from hex text and from bytes", () => {
    const hex = "7F3A91C022BE0D14";
    const bytes = new Uint8Array(hex.match(/../g)?.map((h) => Number.parseInt(h, 16)) ?? []);
    expect(renderToStaticMarkup(createElement(KeyKnot, { fingerprint: bytes, size: 160 }))).toBe(markup(hex));
    expect(markup(hex.toLowerCase())).toBe(markup(hex));
  });

  it("is what <Knot fingerprint size /> draws, while <Knot /> alone stays the brand mark", () => {
    const fp = "7F3A91C022BE0D14";
    expect(renderToStaticMarkup(createElement(Knot, { fingerprint: fp, size: 160, title: "Knot of Aria" }))).toBe(
      renderToStaticMarkup(createElement(KeyKnot, { fingerprint: fp, size: 160, label: "Knot of Aria" })),
    );
    const mark = renderToStaticMarkup(createElement(Knot, { size: 28 }));
    expect(mark).not.toContain("data-knot");
    expect(mark).toContain('viewBox="6 6 188 188"');
  });

  it("draws nothing, and does not throw, for a fingerprint that is not hex", () => {
    expect(markup("not a fingerprint")).toBe("");
    expect(markup("")).toBe("");
  });

  it("draws nothing different for a different size except the line weights", () => {
    const a = knotFromHex("7F3A91C022BE0D14");
    expect(knotHash(a)).toBe(/data-knot="([0-9a-f]+)"/.exec(markup("7F3A91C022BE0D14", 24))?.[1]);
    expect(markup("7F3A91C022BE0D14", 24)).not.toBe(markup("7F3A91C022BE0D14", 160));
  });

  it("shows two different fingerprints as two different pictures", () => {
    expect(markup("7F3A91C022BE0D14")).not.toBe(markup("7F3A91C022BE0D15"));
  });

  // The whole picture for six fixed inputs: a change to the geometry or the paint shows up here. To accept an
  // intended change, run the tests with -u for the files and copy the new hashes from the failure messages.
  it.each(FIXED.slice(0, 3))("keeps the picture for %s", async (fp) => {
    await expect(markup(fp)).toMatchFileSnapshot(`./snapshots/${knotHash(knotFromHex(fp))}.svg`);
  });

  // The other three, kept as the SHA-256 of their markup (a change in any path or paint changes the hash).
  const HASHES: [string, string][] = [
    [FIXED[3] as string, "b9aa45bae2579f84534436f104343de735276ff11ab32f2b08ce8285bc5bdc37"],
    [FIXED[4] as string, "ebe82ce63206a1f8fcf82d8c91d7e9c49063d12dc7a4e53c475056782fc47f66"],
    [FIXED[5] as string, "59b991c95f395cbcf1d3f0edf1ef04cbac51f8337d249fe552b9c6b973b13eeb"],
  ];
  it.each(HASHES)("keeps the picture for %s", (fp, hash) => {
    expect(sha256Hex(utf8(markup(fp)))).toBe(hash);
  });

  it("holds every colour in tokens.css, for the page and for the high-contrast theme", () => {
    const css = readFileSync(new URL("../src/tokens.css", import.meta.url), "utf8");
    const root = /:root \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
    const contrast = /\[data-theme="contrast"\] \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
    expect(root.length).toBeGreaterThan(0);
    expect(contrast.length).toBeGreaterThan(0);
    expect(root).toMatch(/--knot-edge: /);
    expect(contrast).toMatch(/--knot-edge: #000000;/);
    for (const c of KNOT_COLOURS) {
      expect(root, `--knot-${c} in :root`).toMatch(new RegExp(`--knot-${c}: `));
      // The contrast theme names its own colours; gold is the brand gold, which is already dark enough on white.
      if (c !== "gold")
        expect(contrast, `--knot-${c} in the contrast theme`).toMatch(new RegExp(`--knot-${c}: #[0-9a-f]{6};`));
    }
    // Every colour in the page theme is the brand palette itself, by reference.
    for (const c of KNOT_COLOURS.filter((x) => x !== "gold")) {
      const ref = new RegExp(`--knot-${c}: var\\((--[a-z-]+)\\);`).exec(root)?.[1];
      expect(ref, `--knot-${c} refers to a brand token`).toBeDefined();
      expect(root).toMatch(new RegExp(`${ref ?? "missing"}: `));
    }
  });

  it("stops its tying animation when the person asks for reduced motion", () => {
    const css = readFileSync(new URL("../src/KeyKnot.module.css", import.meta.url), "utf8");
    const reduced = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*)\}\s*$/.exec(css)?.[1] ?? "";
    expect(reduced).toMatch(/animation: none/);
    expect(reduced).toMatch(/\.tie \.cord path/);
    expect(reduced).toMatch(/stroke-dashoffset: 0/);
  });
});
