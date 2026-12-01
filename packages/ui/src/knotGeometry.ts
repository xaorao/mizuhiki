/**
 * The shapes of a key's knot, worked out from its description (`knotFromFingerprint` in @mizuhiki/core). Pure:
 * no React and no DOM, so the same description always gives the same drawing and the tests can read it.
 *
 * A woven ring (ume, awaji, hana) is a Turk's head: one closed cord, r = R + A cos(B t) at angle L t, with L leads
 * and B bights. Its crossings are found on the sampled cord and given over and under in turn along it, and each
 * "over" is redrawn on top as a short piece of the same cord. A bow (cho) is built by hand: ears, tails, a band.
 *
 * Every cord is two strands laid side by side: the cord's first colour at full width, its second colour on one
 * half of it, along an offset path, all under an ink outline in the sticker style of the rest of the app.
 */
import type { KnotColour, KnotDescription, KnotOrnament } from "@mizuhiki/core";

export interface Pt {
  x: number;
  y: number;
}

/** A cord: its centre line and the line along one half of it, as SVG path data. */
export interface CordPath {
  /** The outline's path. */
  d: string;
  /** The coloured body's path, when it runs a little past the outline (over-crossing pieces); else `d`. */
  body?: string;
  half: string;
  /** Round ends (tails) or flat ones (loops and the pieces that go over a crossing). */
  round: boolean;
}

/** A colour: one of the cord colours, the outline colour, or the paper white of a highlight. */
export type Paint = KnotColour | "edge" | "paper";

export type Shape =
  | { t: "circle"; cx: number; cy: number; r: number; fill: Paint; stroke?: Paint; sw?: number }
  | {
      t: "rect";
      x: number;
      y: number;
      w: number;
      h: number;
      rx: number;
      rot: number;
      fill: Paint;
      stroke?: Paint;
      sw?: number;
    }
  | { t: "path"; d: string; fill: Paint; stroke?: Paint; sw?: number; evenodd?: boolean };

export interface KnotArt {
  /** Cord width and outline width, in viewBox units (the viewBox is 200 by 200). */
  w: number;
  o: number;
  /** Drawn first, in order. */
  base: CordPath[];
  /** Over-crossing pieces of the ring, drawn on top of `base`. */
  over: CordPath[];
  /** The band of a bow and the ornament, drawn last. */
  top: Shape[];
  /** Crossings found on a woven ring, and how many of them lie over (every crossing has one over). */
  crossings: number;
}

const BOX = 200;
const STEP = 4.5;
const r1 = (n: number): number => Math.round(n * 10) / 10;
const round1 = (n: number): string => r1(n).toString();

/** Numbers in shapes are kept to one decimal, so a server and a browser always print the same attribute. */
const tidy = (sh: Shape): Shape =>
  Object.fromEntries(Object.entries(sh).map(([k, v]) => [k, typeof v === "number" ? r1(v) : v])) as Shape;

// ---- polylines ------------------------------------------------------------------------------------------------

/** Resample a closed or open polyline to points a fixed distance apart along it. */
export function resample(pts: Pt[], closed: boolean, step: number): Pt[] {
  const m = pts.length;
  const segs = closed ? m : m - 1;
  const cum = [0];
  for (let i = 0; i < segs; i++) {
    const a = pts[i] as Pt;
    const b = pts[(i + 1) % m] as Pt;
    cum.push((cum[i] as number) + Math.hypot(b.x - a.x, b.y - a.y));
  }
  const total = cum[segs] as number;
  const n = Math.max(closed ? 8 : 2, Math.round(total / step) + (closed ? 0 : 1));
  const out: Pt[] = [];
  let k = 0;
  for (let i = 0; i < n; i++) {
    const target = closed ? (i / n) * total : (i / (n - 1)) * total;
    while (k < segs - 1 && (cum[k + 1] as number) < target) k++;
    const a = pts[k] as Pt;
    const b = pts[(k + 1) % m] as Pt;
    const span = (cum[k + 1] as number) - (cum[k] as number);
    const u = span === 0 ? 0 : (target - (cum[k] as number)) / span;
    out.push({ x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u });
  }
  return out;
}

const at = (pts: Pt[], i: number, closed: boolean): Pt => {
  const n = pts.length;
  if (closed) return pts[((i % n) + n) % n] as Pt;
  return pts[Math.min(n - 1, Math.max(0, i))] as Pt;
};

/** Points `half` units to the left of the direction of travel, from each point's neighbours. */
function offsetPoints(pts: Pt[], closed: boolean, half: number): Pt[] {
  return pts.map((p, i) => {
    const a = at(pts, i - 1, closed);
    const b = at(pts, i + 1, closed);
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    return { x: p.x + (dy / len) * half, y: p.y - (dx / len) * half };
  });
}

/** A number to one decimal, as short as it can be written: "12", "-3.4", ".5". */
const num = (n: number): string => {
  const t = (Math.round(n * 10) / 10).toFixed(1).replace(/\.0$/, "");
  return t.replace(/^(-?)0\./, "$1.");
};

/**
 * Smooth path data through the points (Catmull-Rom as cubic Béziers), in relative coordinates to keep it short.
 * Every end point is rounded first and the next segment is measured from the rounded point, so the rounding never
 * drifts along the path. `pts` may carry ghost neighbours: the path runs from point `from` to point `to`.
 */
function smooth(pts: Pt[], closed: boolean, from = 0, to = pts.length - 1): string {
  const get = (i: number) => at(pts, i, closed);
  const r = (n: number) => Math.round(n * 10) / 10;
  let cx = r(get(from).x);
  let cy = r(get(from).y);
  let d = `M${num(cx)} ${num(cy)}`;
  for (let i = from; i < to; i++) {
    const p0 = get(i - 1);
    const p1 = get(i);
    const p2 = get(i + 1);
    const p3 = get(i + 2);
    const x1 = r(p1.x + (p2.x - p0.x) / 6) - cx;
    const y1 = r(p1.y + (p2.y - p0.y) / 6) - cy;
    const x2 = r(p2.x - (p3.x - p1.x) / 6) - cx;
    const y2 = r(p2.y - (p3.y - p1.y) / 6) - cy;
    const ex = r(p2.x);
    const ey = r(p2.y);
    d += `c${num(x1)} ${num(y1)} ${num(x2)} ${num(y2)} ${num(ex - cx)} ${num(ey - cy)}`;
    cx = ex;
    cy = ey;
  }
  return closed && from === 0 && to === pts.length ? `${d}Z` : d;
}

/** A closed cord through the points, and the whole closed cord is one path. */
function closedCord(pts: Pt[], w: number): CordPath {
  const half = offsetPoints(pts, true, w / 4);
  return { d: smooth(pts, true, 0, pts.length), half: smooth(half, true, 0, half.length), round: false };
}

/** An open cord through the points. */
function openCord(pts: Pt[], w: number): CordPath {
  const half = offsetPoints(pts, false, w / 4);
  return { d: smooth(pts, false), half: smooth(half, false), round: true };
}

/** Scale and move points so that, together, they fill a box exactly (aspect kept). */
function fit(groups: Pt[][], box: { x0: number; y0: number; x1: number; y1: number }): (p: Pt) => Pt {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const g of groups)
    for (const p of g) {
      x0 = Math.min(x0, p.x);
      y0 = Math.min(y0, p.y);
      x1 = Math.max(x1, p.x);
      y1 = Math.max(y1, p.y);
    }
  const k = Math.min((box.x1 - box.x0) / (x1 - x0), (box.y1 - box.y0) / (y1 - y0));
  const ox = (box.x0 + box.x1) / 2 - ((x0 + x1) / 2) * k;
  const oy = (box.y0 + box.y1) / 2 - ((y0 + y1) / 2) * k;
  return (p) => ({ x: p.x * k + ox, y: p.y * k + oy });
}

// ---- woven rings ----------------------------------------------------------------------------------------------

/** Amplitude over radius for each (leads, bights): deep enough to read as lobes, shallow enough to keep a hole. */
const DEPTH: Record<string, number> = {
  "2,3": 0.5,
  "2,5": 0.46,
  "2,7": 0.36,
  "2,9": 0.3,
  "3,4": 0.4,
  "3,5": 0.36,
  "3,7": 0.28,
  "4,5": 0.28,
};

export interface Crossing {
  /** Positions along the ring as a fractional vertex index, and where the two strands meet. */
  i: number;
  j: number;
  at: Pt;
  /** Sine of the angle between the strands there. */
  sin: number;
}

/** Where a closed polyline crosses itself. */
export function findCrossings(pts: Pt[]): Crossing[] {
  const n = pts.length;
  const out: Crossing[] = [];
  for (let i = 0; i < n; i++) {
    const a = pts[i] as Pt;
    const b = pts[(i + 1) % n] as Pt;
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      const c = pts[j] as Pt;
      const d = pts[(j + 1) % n] as Pt;
      const rx = b.x - a.x;
      const ry = b.y - a.y;
      const sx = d.x - c.x;
      const sy = d.y - c.y;
      const den = rx * sy - ry * sx;
      if (Math.abs(den) < 1e-9) continue;
      const u = ((c.x - a.x) * sy - (c.y - a.y) * sx) / den;
      const v = ((c.x - a.x) * ry - (c.y - a.y) * rx) / den;
      if (u < 0 || u >= 1 || v < 0 || v >= 1) continue;
      out.push({
        i: i + u,
        j: j + v,
        at: { x: a.x + rx * u, y: a.y + ry * u },
        sin: Math.abs(den) / (Math.hypot(rx, ry) * Math.hypot(sx, sy)),
      });
    }
  }
  return out;
}

/**
 * Which pass of each crossing is the one on top. Walking the cord, its passes through crossings alternate over and
 * under; `flip` swaps the two, which draws the mirror image of the weave. Returns, per crossing, the fractional
 * index of the pass that lies over.
 */
export function overPasses(crossings: Crossing[], flip: boolean): { pos: number; c: Crossing }[] {
  const passes = crossings.flatMap((c) => [
    { pos: c.i, c },
    { pos: c.j, c },
  ]);
  passes.sort((a, b) => a.pos - b.pos);
  return passes.filter((_, k) => (k % 2 === 0) !== flip);
}

function ring(
  d: KnotDescription,
  w: number,
  o: number,
): { base: CordPath[]; over: CordPath[]; hole: number; crossings: number; bottom: number } {
  const leads = d.twists;
  const bights = d.loops;
  const depth = DEPTH[`${leads},${bights}`] ?? 0.35;
  const sx = d.form === "oval" ? 1.32 : 1;
  const raw: Pt[] = [];
  const N = 1600;
  for (let k = 0; k < N; k++) {
    const t = (k / N) * Math.PI * 2;
    const r = 1 + depth * Math.cos(bights * t);
    const th = leads * t - Math.PI / 2;
    raw.push({ x: r * Math.cos(th) * sx, y: r * Math.sin(th) });
  }
  const pad = w / 2 + o + 3;
  // A tassel hangs under the ring, so the ring gives up its lower part of the box.
  const bottom = d.ornament === "tassel" ? 142 : BOX - pad;
  const place = fit([raw], { x0: pad, y0: pad, x1: BOX - pad, y1: bottom });
  const pts = resample(raw.map(place), true, STEP);
  const n = pts.length;
  const crossings = findCrossings(pts);
  const tops = overPasses(crossings, d.hand === "right");
  const half = offsetPoints(pts, true, w / 4);
  const over: CordPath[] = tops.map(({ pos, c }) => {
    // The piece must cover the other strand's whole width at a slanting crossing, and stop short of the next
    // crossing on this strand, where this strand goes under.
    const need = (w / 2 + o) / Math.max(0.3, c.sin) + STEP;
    const others = crossings.flatMap((x) => [x.i, x.j]).filter((p) => Math.abs(p - pos) > 1e-6);
    const gap = Math.min(...others.map((p) => Math.min(Math.abs(p - pos), n - Math.abs(p - pos)))) * STEP;
    const reach = Math.max(STEP * 2, Math.min(need, gap / 2 - 1 - STEP));
    const k = Math.ceil(reach / STEP);
    const from = Math.floor(pos) - k;
    const to = Math.floor(pos) + 1 + k;
    // The colour runs one step past the outline, so no outline end shows as a hairline across the cord.
    return {
      d: smooth(pts, true, from, to),
      body: smooth(pts, true, from - 1, to + 1),
      half: smooth(half, true, from - 1, to + 1),
      round: false,
    };
  });
  let rmin = Infinity;
  const cx = BOX / 2;
  const cy = (pad + bottom) / 2;
  for (const p of pts) rmin = Math.min(rmin, Math.hypot((p.x - cx) / sx, p.y - cy));
  return {
    base: [closedCord(pts, w)],
    over,
    hole: rmin - w / 2 - o,
    crossings: crossings.length,
    bottom: Math.max(...pts.map((p) => p.y)),
  };
}

// ---- the bow --------------------------------------------------------------------------------------------------

/** One ear of a bow: a rounded loop that starts narrow at the knot, `len` long, `hw` wide at most. */
function ear(len: number, hw: number, angle: number, cx: number, cy: number): Pt[] {
  const out: Pt[] = [];
  const M = 90;
  const a = (angle * Math.PI) / 180;
  for (let k = 0; k < M; k++) {
    const u = (k / M) * Math.PI * 2;
    const x = (len * (1 - Math.cos(u))) / 2;
    const y = hw * Math.sin(u) * (0.5 + 0.5 * (x / len));
    out.push({ x: cx + x * Math.cos(a) - y * Math.sin(a), y: cy - (x * Math.sin(a) + y * Math.cos(a)) });
  }
  return out;
}

function bow(d: KnotDescription, w: number, o: number): { base: CordPath[]; top: Shape[]; centre: Pt; band: number } {
  const perSide = d.loops / 2;
  const cx = 100;
  const cy = 78;
  const base: CordPath[] = [];
  const mine = (angle: number, side: 1 | -1) => ear(74, 24, side === 1 ? angle : 180 - angle, cx, cy);
  const first = 14 + (perSide - 1) * 14;
  const angles = Array.from({ length: perSide }, (_, i) => first - i * 28);
  // Tassel: a third cord between the two tails.
  const tails: Pt[][] = [-1, 1].map((side) => [
    { x: cx + side * 3, y: cy + 4 },
    { x: cx + side * 12, y: cy + 30 },
    { x: cx + side * 30, y: cy + 54 },
    { x: cx + side * 46, y: cy + 82 },
  ]);
  const smoothTail = (p: Pt[]) => resample(curve(p), false, STEP);
  if (d.ornament === "tassel")
    base.push(
      openCord(
        resample(
          [
            { x: cx, y: cy + 6 },
            { x: cx, y: cy + 92 },
          ],
          false,
          STEP,
        ),
        w,
      ),
    );
  for (const t of tails) base.push(openCord(smoothTail(t), w));
  // Outer ears first so the inner ones lie over them; both sides alike, so the bow stays a mirror image.
  for (const a of angles)
    for (const side of [1, -1] as const) base.push(closedCord(resample(mine(a, side), true, STEP), w));
  const centre = { x: cx, y: cy };
  const top: Shape[] = [];
  const n = d.twists;
  const bw = n === 1 ? 20 : n === 2 ? 14 : 11;
  const gap = n === 1 ? 0 : bw + 3;
  const tilt = d.hand === "left" ? -12 : 12;
  for (let k = 0; k < n; k++) {
    const dx = (k - (n - 1) / 2) * gap;
    top.push({
      t: "rect",
      x: cx + dx - bw / 2,
      y: cy - 23,
      w: bw,
      h: 46,
      rx: 5,
      rot: tilt,
      fill: d.accent,
      stroke: "edge",
      sw: o,
    });
  }
  return { base, top, centre, band: bw };
}

/** A smooth curve through control points, as points (for the bow's tails and a tassel). */
function curve(p: Pt[]): Pt[] {
  return [p[0] as Pt, ...catmull(p, 14)];
}

/** Points along a smooth curve through control points (for the bow's tails). */
function catmull(p: Pt[], per: number): Pt[] {
  const out: Pt[] = [];
  for (let i = 0; i < p.length - 1; i++) {
    const p0 = p[Math.max(0, i - 1)] as Pt;
    const p1 = p[i] as Pt;
    const p2 = p[i + 1] as Pt;
    const p3 = p[Math.min(p.length - 1, i + 2)] as Pt;
    for (let k = 1; k <= per; k++) {
      const t = k / per;
      const t2 = t * t;
      const t3 = t2 * t;
      const f = (a: number, b: number, c: number, e: number) =>
        0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - e) * t2 + (-a + 3 * b - 3 * c + e) * t3);
      out.push({ x: f(p0.x, p1.x, p2.x, p3.x), y: f(p0.y, p1.y, p2.y, p3.y) });
    }
  }
  return out;
}

// ---- ornaments ------------------------------------------------------------------------------------------------

/** A small ornament centred on (cx, cy), at most `r` in radius. */
export function ornament(
  kind: KnotOrnament,
  colour: KnotColour,
  cx: number,
  cy: number,
  r: number,
  o: number,
): Shape[] {
  switch (kind) {
    case "none":
    case "tassel":
      return [];
    case "bead":
      return [
        { t: "circle", cx, cy, r, fill: colour, stroke: "edge", sw: o },
        { t: "circle", cx: cx - r * 0.32, cy: cy - r * 0.34, r: Math.max(1.2, r * 0.22), fill: "paper" },
      ];
    case "hanko":
      return [
        {
          t: "rect",
          x: cx - r * 0.9,
          y: cy - r * 0.9,
          w: r * 1.8,
          h: r * 1.8,
          rx: r * 0.35,
          rot: -8,
          fill: colour,
          stroke: "edge",
          sw: o,
        },
        { t: "rect", x: cx - r * 0.45, y: cy - r * 0.45, w: r * 0.9, h: r * 0.9, rx: r * 0.15, rot: -8, fill: "paper" },
      ];
    case "blossom": {
      const petals: Shape[] = [];
      for (let k = 0; k < 5; k++) {
        const a = (k / 5) * Math.PI * 2 - Math.PI / 2;
        petals.push({
          t: "circle",
          cx: cx + Math.cos(a) * r * 0.55,
          cy: cy + Math.sin(a) * r * 0.55,
          r: r * 0.5,
          fill: colour,
          stroke: "edge",
          sw: o * 0.8,
        });
      }
      return [...petals, { t: "circle", cx, cy, r: r * 0.26, fill: "paper", stroke: "edge", sw: o * 0.6 }];
    }
    case "coin": {
      const ring = (rr: number) =>
        `M${round1(cx - rr)} ${round1(cy)}a${round1(rr)} ${round1(rr)} 0 1 0 ${round1(rr * 2)} 0a${round1(rr)} ${round1(rr)} 0 1 0 ${round1(-rr * 2)} 0Z`;
      return [{ t: "path", d: `${ring(r)}${ring(r * 0.36)}`, fill: colour, stroke: "edge", sw: o, evenodd: true }];
    }
  }
}

// ---- the whole drawing ----------------------------------------------------------------------------------------

/**
 * Cord width and outline width for a picture shown `size` pixels wide. Small pictures need heavier lines; a weave
 * with many crossings needs a thinner cord, or its strands run into each other.
 */
export function lines(d: KnotDescription, size: number): { w: number; o: number } {
  const scale = size / BOX;
  const crossings = d.form === "bow" ? 0 : d.loops * (d.twists - 1) * (d.form === "oval" ? 1.3 : 1);
  const base = crossings >= 17 ? 8 : crossings >= 12 ? 9 : crossings >= 9 ? 10.5 : 12;
  return { w: size < 56 ? base + 2 : base, o: Math.min(4.2, Math.max(2.4, 0.8 / scale)) };
}

const cache = new Map<string, KnotArt>();

/** Everything needed to draw a knot, for a picture `size` pixels wide. */
export function knotArt(d: KnotDescription, size: number): KnotArt {
  const { w, o } = lines(d, size);
  const key = `${d.form}|${d.loops}|${d.twists}|${d.hand}|${d.ornament}|${d.accent}|${w}|${o}`;
  const hit = cache.get(key);
  if (hit) return hit;
  let art: KnotArt;
  if (d.form === "bow") {
    const b = bow(d, w, o);
    const knotted = ornament(
      d.ornament === "tassel" ? "bead" : d.ornament,
      d.ornament === "tassel" ? "gold" : d.accent === "gold" ? "cord" : "gold",
      b.centre.x,
      b.centre.y,
      8,
      o,
    );
    const bead = d.ornament === "tassel" ? ornament("bead", "gold", b.centre.x, b.centre.y + 96, 6, o) : [];
    art = {
      w,
      o,
      base: b.base,
      over: [],
      top: [...b.top, ...(d.ornament === "tassel" ? bead : knotted)].map(tidy),
      crossings: 0,
    };
  } else {
    const r = ring(d, w, o);
    const radius = Math.min(r.hole * 0.82, 17);
    const centreY = d.ornament === "tassel" ? (w / 2 + o + 3 + 142) / 2 : BOX / 2;
    const top: Shape[] = radius >= 5 ? ornament(d.ornament, d.accent, BOX / 2, centreY, radius, o) : [];
    const base = [...r.base];
    if (d.ornament === "tassel") {
      // Three cords fanned under the ring, held by a band of the accent colour.
      const y0 = r.bottom - 8;
      for (const dx of [-16, 16, 0])
        base.unshift(
          openCord(
            resample(
              curve([
                { x: BOX / 2 + dx / 4, y: y0 },
                { x: BOX / 2 + dx * 0.7, y: y0 + 18 },
                { x: BOX / 2 + dx, y: y0 + 40 },
              ]),
              false,
              STEP,
            ),
            w,
          ),
        );
      top.push({
        t: "rect",
        x: BOX / 2 - 12,
        y: r.bottom - 5,
        w: 24,
        h: 13,
        rx: 4,
        rot: 0,
        fill: d.accent,
        stroke: "edge",
        sw: o,
      });
    }
    art = { w, o, base, over: r.over, top: top.map(tidy), crossings: r.crossings };
  }
  if (cache.size > 200) cache.clear();
  cache.set(key, art);
  return art;
}
