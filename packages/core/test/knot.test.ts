import { describe, expect, it } from "vitest";
import {
  KNOT_COLOURS,
  KNOT_COLOUR_WORD,
  KNOT_FORMS,
  KNOT_ORNAMENTS,
  KNOT_VERSION,
  KNOT_WEAVES,
  fingerprintBytes,
  keyFingerprint,
  knotCanon,
  knotDigest,
  knotFromFingerprint,
  knotFromHex,
  knotHash,
  knotWords,
  sha256Bytes,
  sha256Hex,
  toHex,
  utf8,
  type KnotDescription,
} from "../src";

/** Inputs the same on every run: SHA-256 in counter mode over a fixed label. */
const seeded = (label: string, i: number, bytes: number): Uint8Array =>
  sha256Bytes(utf8(`${label}:${i}`)).slice(0, bytes);

const N = 10_000;
const SAMPLE_8 = Array.from({ length: N }, (_, i) => seeded("knot-test-8", i, 8)); // a key fingerprint's size
const SAMPLE_32 = Array.from({ length: N }, (_, i) => seeded("knot-test-32", i, 32)); // an envelope hash's size

describe("knotFromFingerprint: the mapping is fixed", () => {
  it("gives the same description for the same bytes, every time", () => {
    for (const b of SAMPLE_8.slice(0, 500)) expect(knotFromFingerprint(b)).toEqual(knotFromFingerprint(b.slice()));
  });

  it("carries its version, and only version 1 exists", () => {
    expect(KNOT_VERSION).toBe(1);
    const d = knotFromFingerprint(SAMPLE_8[0] as Uint8Array);
    expect(d.version).toBe(1);
    expect(() => knotFromFingerprint(SAMPLE_8[0] as Uint8Array, 2)).toThrow(/no knot mapping version 2/);
    expect(() => knotFromFingerprint(SAMPLE_8[0] as Uint8Array, 0)).toThrow(/no knot mapping version 0/);
  });

  it("puts the version into the digest, so a later mapping can never redraw today's knots", () => {
    const b = SAMPLE_8[0] as Uint8Array;
    expect(toHex(knotDigest(b, 1))).not.toBe(toHex(knotDigest(b, 2)));
    expect(toHex(knotDigest(b))).toBe(toHex(sha256Bytes(new Uint8Array([...utf8("mizuhiki:knot:v1"), 0, ...b]))));
  });

  // Frozen outputs: if one of these changes, the mapping changed, and every knot already seen would change with it.
  // A change to the mapping must bump KNOT_VERSION and add new vectors beside these.
  const GOLDEN: [string, string, string][] = [
    ["7F3A91C022BE0D14", "v1|ring|hana|5|3|rotational|left|pink+cord|matcha|none", "a8937bab67aa"],
    ["0000000000000001", "v1|ring|hana|5|4|rotational|left|fuji+cord|mochi|coin", "5329072bb82e"],
    ["FFFFFFFFFFFFFFFF", "v1|bow|cho|2|2|mirror|left|green+matcha|fuji|coin", "b04c0c2cc1ba"],
    [sha256Hex(utf8("mizuhiki")), "v1|bow|cho|6|1|mirror|left|gold+green|navy|coin", "f21c03d3b1d9"],
    [sha256Hex(utf8("knot-golden-oval")), "v1|oval|awaji|4|3|mirror|right|sky+ink|mochi|none", "b8f12728b49a"],
    [sha256Hex(utf8("knot-golden-bow")), "v1|bow|cho|4|1|mirror|left|green+fuji|cord|hanko", "e69fc15c9319"],
  ];
  it.each(GOLDEN)("keeps the golden knot for %s", (hex, canon, hash) => {
    const d = knotFromHex(hex);
    expect(knotCanon(d)).toBe(canon);
    expect(knotHash(d)).toBe(hash);
  });

  it("reads hex text the way it reads bytes", () => {
    const b = SAMPLE_8[3] as Uint8Array;
    const hex = toHex(b);
    expect(knotFromHex(hex)).toEqual(knotFromFingerprint(b));
    expect(knotFromHex(hex.toUpperCase())).toEqual(knotFromFingerprint(b));
    expect(knotFromHex(`0x${hex}`)).toEqual(knotFromFingerprint(b));
    expect(knotFromHex(hex.replace(/(.{4})/g, "$1 "))).toEqual(knotFromFingerprint(b));
  });

  it("refuses empty or non-hex input instead of drawing a knot from nothing", () => {
    expect(() => knotFromFingerprint(new Uint8Array())).toThrow(/needs a fingerprint/);
    for (const bad of ["", "   ", "xyz", "abc", "12 3", "0x", "gg00"])
      expect(() => fingerprintBytes(bad)).toThrow(/hexadecimal/);
  });
});

describe("every field of a description is in range", () => {
  const WEAVES = new Set(KNOT_WEAVES.map(([l, b]) => `${l},${b}`));
  const check = (d: KnotDescription) => {
    expect(d.version).toBe(1);
    expect(KNOT_FORMS).toContain(d.form);
    expect(KNOT_ORNAMENTS).toContain(d.ornament);
    expect(KNOT_COLOURS).toContain(d.cords[0]);
    expect(KNOT_COLOURS).toContain(d.cords[1]);
    expect(KNOT_COLOURS).toContain(d.accent);
    expect(d.cords[0]).not.toBe(d.cords[1]);
    expect(d.accent).not.toBe(d.cords[0]);
    expect(d.accent).not.toBe(d.cords[1]);
    expect(["left", "right"]).toContain(d.hand);
    if (d.form === "bow") {
      expect(d.name).toBe("cho");
      expect([2, 4, 6]).toContain(d.loops);
      expect([1, 2, 3]).toContain(d.twists);
      expect(d.symmetry).toBe("mirror");
    } else {
      expect(WEAVES.has(`${d.twists},${d.loops}`)).toBe(true);
      expect(d.symmetry).toBe(d.form === "ring" ? "rotational" : "mirror");
      const expected = d.twists === 2 && d.loops === 5 ? "ume" : d.twists === 3 && d.loops === 4 ? "awaji" : "hana";
      expect(d.name).toBe(expected);
    }
  };
  it("for 10,000 key fingerprints and 10,000 envelope hashes", () => {
    for (const b of SAMPLE_8) check(knotFromFingerprint(b));
    for (const b of SAMPLE_32) check(knotFromFingerprint(b));
  });

  it("uses every value of every field, so nothing in the table is unreachable", () => {
    const seen = {
      form: new Set<string>(),
      ornament: new Set<string>(),
      a: new Set<string>(),
      b: new Set<string>(),
      accent: new Set<string>(),
      weave: new Set<string>(),
      ears: new Set<number>(),
      wraps: new Set<number>(),
      name: new Set<string>(),
    };
    for (const b of SAMPLE_8) {
      const d = knotFromFingerprint(b);
      seen.form.add(d.form);
      seen.ornament.add(d.ornament);
      seen.a.add(d.cords[0]);
      seen.b.add(d.cords[1]);
      seen.accent.add(d.accent);
      seen.name.add(d.name);
      if (d.form === "bow") {
        seen.ears.add(d.loops);
        seen.wraps.add(d.twists);
      } else seen.weave.add(`${d.twists},${d.loops}`);
    }
    expect(seen.form.size).toBe(KNOT_FORMS.length);
    expect(seen.ornament.size).toBe(KNOT_ORNAMENTS.length);
    expect(seen.a.size).toBe(KNOT_COLOURS.length);
    expect(seen.b.size).toBe(KNOT_COLOURS.length);
    expect(seen.accent.size).toBe(KNOT_COLOURS.length);
    expect(seen.weave.size).toBe(KNOT_WEAVES.length);
    expect(seen.ears.size).toBe(3);
    expect(seen.wraps.size).toBe(3);
    expect([...seen.name].sort()).toEqual(["awaji", "cho", "hana", "ume"]);
  });

  it("says every knot in words, with both cord colours", () => {
    for (const b of SAMPLE_8.slice(0, 300)) {
      const d = knotFromFingerprint(b);
      const w = knotWords(d);
      expect(w).toContain(KNOT_COLOUR_WORD[d.cords[0]]);
      expect(w).toContain(KNOT_COLOUR_WORD[d.cords[1]]);
      expect(w).toMatch(/knot|Bow/);
    }
  });
});

describe("one changed byte changes the knot", () => {
  it("for every byte position of 1,000 fingerprints of 8 and 1,000 hashes of 32", () => {
    let tried = 0;
    for (const sample of [SAMPLE_8.slice(0, 1000), SAMPLE_32.slice(0, 1000)]) {
      for (const b of sample) {
        const before = knotCanon(knotFromFingerprint(b));
        for (let pos = 0; pos < b.length; pos++) {
          const c = b.slice();
          c[pos] = (c[pos] as number) ^ 0x01; // the smallest change: one bit of one byte
          expect(knotCanon(knotFromFingerprint(c)), `byte ${pos} of ${toHex(b)}`).not.toBe(before);
          tried++;
        }
      }
    }
    expect(tried).toBe(1000 * 8 + 1000 * 32);
  });

  it("at least one field changes in nearly every case, and more than one in most", () => {
    // A single changed bit redraws the whole digest, so the fields change independently of each other.
    const fields = (d: KnotDescription) => [
      d.form,
      d.loops,
      d.twists,
      d.hand,
      d.cords[0],
      d.cords[1],
      d.accent,
      d.ornament,
    ];
    let manyFields = 0;
    let total = 0;
    for (const b of SAMPLE_8.slice(0, 2000)) {
      const c = b.slice();
      c[7] = (c[7] as number) ^ 0x01;
      const x = fields(knotFromFingerprint(b));
      const y = fields(knotFromFingerprint(c));
      if (x.filter((v, i) => v !== y[i]).length >= 3) manyFields++;
      total++;
    }
    expect(manyFields / total).toBeGreaterThan(0.9);
  });
});

describe("how many knots look alike", () => {
  // The exact odds, from the mapping: each field's value is read from 16 bits (or 3) and reduced modulo its count, so
  // the counts are not perfectly even. Sum of squared probabilities = chance that two random inputs draw one knot.
  const dist = (modulo: number, bits = 16): number[] => {
    const total = 2 ** bits;
    return Array.from(
      { length: modulo },
      (_, i) => (Math.floor(total / modulo) + (i < total % modulo ? 1 : 0)) / total,
    );
  };
  const sq = (p: number[]) => p.reduce((s, x) => s + x * x, 0);
  const pForm = dist(3);
  const sameKnot =
    (pForm[0] as number) ** 2 / 8 + // ring: one of eight weaves
    (pForm[1] as number) ** 2 / 8 + // oval
    (pForm[2] as number) ** 2 * sq(dist(3)) * sq(dist(3)) + // bow: ears and wraps
    0;
  const pSame = sameKnot * 0.5 * sq(dist(12)) * sq(dist(11)) * sq(dist(10)) * sq(dist(6));
  // distinct descriptions: ring and oval 8 each, bow 9; times hand, 12 x 11 x 10 colours, 6 ornaments
  const SPACE = (8 + 8 + 9) * 2 * (12 * 11 * 10) * 6;

  it("counts the space and the chance of two random inputs drawing one knot", () => {
    expect(SPACE).toBe(396_000);
    expect(1 / pSame).toBeGreaterThan(300_000);
    expect(1 / pSame).toBeLessThan(400_000);
  });

  const measure = (sample: Uint8Array[]) => {
    const seen = new Map<string, number>();
    const glance = new Map<string, number>();
    for (const b of sample) {
      const d = knotFromFingerprint(b);
      const k = knotHash(d);
      seen.set(k, (seen.get(k) ?? 0) + 1);
      // what two people notice first: the knot, its loops and twists, and the two cord colours
      const g = [d.form, d.loops, d.twists, ...d.cords].join("|");
      glance.set(g, (glance.get(g) ?? 0) + 1);
    }
    const pairs = (m: Map<string, number>) => [...m.values()].reduce((s, c) => s + (c * (c - 1)) / 2, 0);
    return { distinct: seen.size, pairs: pairs(seen), glancePairs: pairs(glance), glanceDistinct: glance.size };
  };

  it.each([
    ["10,000 key fingerprints (8 bytes)", SAMPLE_8],
    ["10,000 envelope hashes (32 bytes)", SAMPLE_32],
  ] as const)("measures the collisions in %s", (label, sample) => {
    const m = measure(sample);
    const allPairs = (N * (N - 1)) / 2;
    const expected = allPairs * pSame;
    // Poisson: the measured count lies within five standard deviations of the exact expectation.
    expect(Math.abs(m.pairs - expected)).toBeLessThan(5 * Math.sqrt(expected));
    // Reported in the commit and the architecture notes.
    console.log(
      `${label}: ${m.distinct} distinct knots, ${m.pairs} identical pairs of ${allPairs.toLocaleString("en-US")} ` +
        `(${((m.pairs / allPairs) * 100).toFixed(5)} %), exact expectation ${expected.toFixed(1)} pairs; ` +
        `alike at a glance (same knot, loops, twists, cords): ${m.glancePairs} pairs in ${m.glanceDistinct} kinds`,
    );
  });

  it("draws one knot for equal fingerprints, whatever copy of the bytes is used", () => {
    // Different fingerprints sharing one knot is expected (about 1 in 340,000 pairs); equal fingerprints always match.
    const a = knotFromFingerprint(SAMPLE_8[0] as Uint8Array);
    expect(knotHash(a)).toBe(knotHash(knotFromFingerprint((SAMPLE_8[0] as Uint8Array).slice())));
  });
});

describe("keyFingerprint", () => {
  it("is the first eight bytes of the key's SHA-256, upper-case hex, as /onchain shows it", () => {
    const key = utf8("a stand-in for an ML-DSA-87 public key");
    expect(keyFingerprint(key)).toBe(sha256Hex(key).slice(0, 16).toUpperCase());
    expect(keyFingerprint(key)).toMatch(/^[0-9A-F]{16}$/);
  });
  it("feeds the knot of that key", () => {
    const fp = keyFingerprint(utf8("another key"));
    expect(knotHash(knotFromHex(fp))).toBe(knotHash(knotFromFingerprint(fingerprintBytes(fp))));
  });
});
