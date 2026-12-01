/**
 * The knot of a key or a sealed item: a mizuhiki cord knot drawn from a fingerprint, so two people can compare
 * keys with their eyes before they compare digits.
 *
 * `knotFromFingerprint` turns the bytes a screen already shows (a key's fingerprint, an envelope's SHA-256) into a
 * description: which knot, how many loops, how many twists, which two cord colours, which ornament. The mapping is
 * pure, versioned and documented here; the picture is drawn from the description by `KeyKnot` in `@mizuhiki/ui`.
 *
 * Mapping, version 1. Everything is read from one SHA-256 digest, so the whole input decides every field, and one
 * changed byte redraws the knot:
 *
 *   digest = SHA-256( "mizuhiki:knot:v1" || 0x00 || input )
 *
 * Fields are read from the digest bit by bit, most significant bit first, in this fixed order (a value of n
 * bits reduced modulo a count has a bias of at most count / 2^n, never above 0.03 %):
 *
 *   16 bits  form      value mod 3: 0 ring, 1 oval, 2 bow
 *    3 bits  weave     one of eight woven rings (leads, bights): (2,3) (2,5) (2,7) (2,9) (3,4) (3,5) (3,7) (4,5)
 *   16 bits  ears      value mod 3 + 1 ears on each side of a bow
 *   16 bits  wraps     value mod 3 + 1 wraps of the band round a bow
 *    1 bit   hand      0 left, 1 right: which strand lies over where two cross, or which tail lies on top
 *   16 bits  cord A    value mod 12, an index into KNOT_COLOURS
 *   16 bits  cord B    (A + 1 + value mod 11) mod 12, so the two cords always differ
 *   16 bits  accent    value mod 10, the n-th colour that is neither A nor B (the bow's band, the ornament)
 *   16 bits  ornament  value mod 6, an index into KNOT_ORNAMENTS
 *
 * A ring or an oval is a Turk's head weave: a single cord that winds round `twists` times (its leads) and makes
 * `loops` outward bights, crossing itself over and under in turn. Two leads and five bights is the plum-blossom
 * knot (ume-musubi); three leads and four bights is the awaji knot (awaji-musubi); the other weaves are flower
 * knots (hana-musubi) of other counts. A bow is a cho-musubi: `loops` ears, two tails and a band of `twists` wraps.
 *
 * This is a picture for comparing at a glance, not a security boundary: about 400,000 different knots exist (2^18.6),
 * so someone can grind a key whose knot looks the same in minutes. The digits beside it are what to check.
 */
import { sha256Bytes, concatBytes, toHex, utf8 } from "./bytes";
import { MizuhikiError } from "./errors";

export const KNOT_VERSION = 1;

/** Cord colours, in the order the digest indexes them. Each is a `--knot-<name>` token in tokens.css. */
export const KNOT_COLOURS = [
  "cord",
  "pink",
  "apricot",
  "gold",
  "matcha",
  "green",
  "sky",
  "navy",
  "fuji",
  "purple",
  "mochi",
  "ink",
] as const;
export type KnotColour = (typeof KNOT_COLOURS)[number];

/** How a colour is said aloud. */
export const KNOT_COLOUR_WORD: Record<KnotColour, string> = {
  cord: "red",
  pink: "pink",
  apricot: "apricot",
  gold: "gold",
  matcha: "light green",
  green: "green",
  sky: "sky blue",
  navy: "navy",
  fuji: "lilac",
  purple: "purple",
  mochi: "white",
  ink: "black",
};

export const KNOT_FORMS = ["ring", "oval", "bow"] as const;
export type KnotForm = (typeof KNOT_FORMS)[number];

export const KNOT_ORNAMENTS = ["none", "bead", "hanko", "blossom", "coin", "tassel"] as const;
export type KnotOrnament = (typeof KNOT_ORNAMENTS)[number];

export type KnotName = "ume" | "awaji" | "hana" | "cho";
export type KnotHand = "left" | "right";
export type KnotSymmetry = "rotational" | "mirror";

/** (leads, bights) of the eight woven rings. Every pair is coprime, so each weave is one closed cord. */
export const KNOT_WEAVES: readonly (readonly [number, number])[] = [
  [2, 3],
  [2, 5],
  [2, 7],
  [2, 9],
  [3, 4],
  [3, 5],
  [3, 7],
  [4, 5],
];

export interface KnotDescription {
  version: typeof KNOT_VERSION;
  form: KnotForm;
  /** The craft name of the knot being drawn. */
  name: KnotName;
  /** Outward loops: a ring's or oval's bights, a bow's ears in all. */
  loops: number;
  /** A ring's or oval's leads (how many times the cord winds round), a bow's wraps of the band. */
  twists: number;
  /** Rings turn into themselves `loops` ways; ovals and bows are mirror images of themselves. */
  symmetry: KnotSymmetry;
  hand: KnotHand;
  /** The two strands laid side by side in the cord. Always two different colours. */
  cords: readonly [KnotColour, KnotColour];
  /** The bow's band and the ornament's colour. Neither of the cord colours. */
  accent: KnotColour;
  ornament: KnotOrnament;
}

class Bits {
  private pos = 0;
  constructor(private readonly bytes: Uint8Array) {}
  take(n: number): number {
    let v = 0;
    for (let i = 0; i < n; i++) {
      const byte = this.bytes[this.pos >> 3];
      if (byte === undefined) throw new Error("The knot mapping read past its digest.");
      v = v * 2 + ((byte >> (7 - (this.pos & 7))) & 1);
      this.pos++;
    }
    return v;
  }
}

/** The digest every field is read from. Exported so tests can show the version is part of it. */
export function knotDigest(input: Uint8Array, version: number = KNOT_VERSION): Uint8Array {
  return sha256Bytes(concatBytes(utf8(`mizuhiki:knot:v${version}`), new Uint8Array([0]), input));
}

function nameOf(form: KnotForm, leads: number, bights: number): KnotName {
  if (form === "bow") return "cho";
  if (leads === 2 && bights === 5) return "ume";
  if (leads === 3 && bights === 4) return "awaji";
  return "hana";
}

/** Draw a knot's description from a fingerprint's bytes. Pure: the same bytes always give the same knot. */
export function knotFromFingerprint(input: Uint8Array, version: number = KNOT_VERSION): KnotDescription {
  if (version !== KNOT_VERSION)
    throw new MizuhikiError("INVALID_INPUT", `There is no knot mapping version ${version}.`);
  if (input.length === 0) throw new MizuhikiError("INVALID_INPUT", "A knot needs a fingerprint to be drawn from.");
  const r = new Bits(knotDigest(input, version));
  const form = KNOT_FORMS[r.take(16) % 3] as KnotForm;
  const [leads, bights] = KNOT_WEAVES[r.take(3)] as readonly [number, number];
  const ears = (r.take(16) % 3) + 1;
  const wraps = (r.take(16) % 3) + 1;
  const hand: KnotHand = r.take(1) === 0 ? "left" : "right";
  const a = r.take(16) % KNOT_COLOURS.length;
  const b = (a + 1 + (r.take(16) % (KNOT_COLOURS.length - 1))) % KNOT_COLOURS.length;
  const rest = KNOT_COLOURS.filter((_, i) => i !== a && i !== b);
  const accent = rest[r.take(16) % rest.length] as KnotColour;
  const ornament = KNOT_ORNAMENTS[r.take(16) % KNOT_ORNAMENTS.length] as KnotOrnament;
  return {
    version: KNOT_VERSION,
    form,
    name: nameOf(form, leads, bights),
    loops: form === "bow" ? ears * 2 : bights,
    twists: form === "bow" ? wraps : leads,
    symmetry: form === "ring" ? "rotational" : "mirror",
    hand,
    cords: [KNOT_COLOURS[a] as KnotColour, KNOT_COLOURS[b] as KnotColour],
    accent,
    ornament,
  };
}

/** Hex text (an envelope's SHA-256, a key fingerprint) to the bytes the knot is drawn from. Spaces and 0x are fine. */
export function fingerprintBytes(text: string): Uint8Array {
  const hex = text.replace(/\s+/g, "").replace(/^0x/i, "");
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex))
    throw new MizuhikiError("INVALID_INPUT", "A fingerprint is hexadecimal digits in pairs.");
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** The knot for a fingerprint written as hex text. */
export function knotFromHex(text: string): KnotDescription {
  return knotFromFingerprint(fingerprintBytes(text));
}

/** The description as one line of text: what is compared, and what two equal knots have in common. */
export function knotCanon(d: KnotDescription): string {
  return [
    `v${d.version}`,
    d.form,
    d.name,
    d.loops,
    d.twists,
    d.symmetry,
    d.hand,
    d.cords.join("+"),
    d.accent,
    d.ornament,
  ].join("|");
}

/** A short id of a description (12 hex digits): equal for two equal knots, whatever bytes they came from. */
export function knotHash(d: KnotDescription): string {
  return toHex(sha256Bytes(utf8(knotCanon(d)))).slice(0, 12);
}

const NAME_TEXT: Record<KnotName, string> = {
  ume: "Plum-blossom knot (ume-musubi)",
  awaji: "Awaji knot (awaji-musubi)",
  hana: "Flower knot (hana-musubi)",
  cho: "Bow knot (cho-musubi)",
};
const ORNAMENT_TEXT: Record<KnotOrnament, string> = {
  none: "no ornament",
  bead: "a gold bead",
  hanko: "a red seal",
  blossom: "a blossom",
  coin: "a coin",
  tassel: "a tassel",
};

/** The knot in words, for a screen reader or a tooltip. */
export function knotWords(d: KnotDescription): string {
  const [a, b] = d.cords;
  const loops =
    d.form === "bow"
      ? `${d.loops} ears, ${d.twists} ${d.twists === 1 ? "wrap" : "wraps"}`
      : `${d.loops} loops, ${d.twists}-lead weave`;
  return `${NAME_TEXT[d.name]}, ${loops}, ${KNOT_COLOUR_WORD[a]} and ${KNOT_COLOUR_WORD[b]} cord, ${ORNAMENT_TEXT[d.ornament]}`;
}

/** A 16-digit key fingerprint: the first eight bytes of the key's SHA-256, upper-case hex. What /onchain shows. */
export function keyFingerprint(key: Uint8Array): string {
  return toHex(sha256Bytes(key)).slice(0, 16).toUpperCase();
}
