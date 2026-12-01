/**
 * The knot of a key or a sealed item (spec W2.3): a mizuhiki cord knot drawn from a fingerprint, so people can
 * compare two keys by eye. The description comes from `knotFromFingerprint` in @mizuhiki/core, the shapes from
 * `knotArt`; this file only paints them. Same bytes, same knot, on every screen.
 *
 * It is a picture to compare at a glance. The digits beside it are what to check: some 400,000 knots exist.
 */
import { useMemo } from "react";
import type { CSSProperties } from "react";
import {
  fingerprintBytes,
  knotFromFingerprint,
  knotHash,
  knotWords,
  toHex,
  type KnotDescription,
} from "@mizuhiki/core";
import { knotArt, type CordPath, type Paint, type Shape } from "./knotGeometry";
import s from "./KeyKnot.module.css";

const paint = (p: Paint): string =>
  p === "edge" ? "var(--knot-edge)" : p === "paper" ? "var(--white)" : `var(--knot-${p})`;

/** The bytes behind a fingerprint given as hex text (an envelope's hash, a key's fingerprint) or as bytes. */
function bytesOf(fingerprint: string | Uint8Array): Uint8Array {
  return typeof fingerprint === "string" ? fingerprintBytes(fingerprint) : fingerprint;
}

/** The first eight digits of a fingerprint, grouped by four: the short text a screen reader hears. */
function shortText(bytes: Uint8Array): string {
  const hex = toHex(bytes.subarray(0, 4)).toUpperCase();
  return `${hex.slice(0, 4)} ${hex.slice(4)}${bytes.length > 4 ? " and more" : ""}`;
}

function Cord({ c, w, o, a, b }: { c: CordPath; w: number; o: number; a: Paint; b: Paint }) {
  const cap = c.round ? "round" : "butt";
  return (
    <>
      <path d={c.d} stroke="var(--knot-edge)" strokeWidth={w + o * 2} strokeLinecap={cap} pathLength={1} />
      <path d={c.body ?? c.d} stroke={paint(a)} strokeWidth={w} strokeLinecap={cap} pathLength={1} />
      <path d={c.half} stroke={paint(b)} strokeWidth={w / 2} strokeLinecap={cap} pathLength={1} />
    </>
  );
}

function ShapeEl({ sh }: { sh: Shape }) {
  const stroke = sh.stroke ? { stroke: paint(sh.stroke), strokeWidth: sh.sw ?? 2.5 } : {};
  if (sh.t === "circle") return <circle cx={sh.cx} cy={sh.cy} r={sh.r} fill={paint(sh.fill)} {...stroke} />;
  if (sh.t === "path")
    return <path d={sh.d} fill={paint(sh.fill)} fillRule={sh.evenodd ? "evenodd" : "nonzero"} {...stroke} />;
  return (
    <rect
      x={sh.x}
      y={sh.y}
      width={sh.w}
      height={sh.h}
      rx={sh.rx}
      fill={paint(sh.fill)}
      transform={`rotate(${sh.rot} ${sh.x + sh.w / 2} ${sh.y + sh.h / 2})`}
      {...stroke}
    />
  );
}

export function KeyKnot({
  fingerprint,
  size = 48,
  animate = false,
  label: given,
  className,
  style,
}: {
  /** Hex text or bytes: the fingerprint this screen already shows (an envelope's SHA-256, a key's fingerprint). */
  fingerprint: string | Uint8Array;
  size?: number | undefined;
  /** Tie the knot before the person's eyes (cords draw in, then the ornament pops). Off with reduced motion. */
  animate?: boolean | undefined;
  /** What the knot belongs to, for a screen reader: "Knot of the sealed item", "Knot of Aria's signing key". */
  label?: string | undefined;
  className?: string | undefined;
  style?: CSSProperties | undefined;
}) {
  const made = useMemo(() => {
    try {
      const bytes = bytesOf(fingerprint);
      const description: KnotDescription = knotFromFingerprint(bytes);
      return { description, text: shortText(bytes) };
    } catch {
      return null;
    }
  }, [fingerprint]);
  if (!made) return null;
  const label = given ?? "Knot";
  const { description: d, text } = made;
  const art = knotArt(d, size);
  const [a, b] = d.cords;
  const cls = [s.knot, animate ? s.tie : "", className ?? ""].filter(Boolean).join(" ");
  return (
    <svg
      viewBox="0 0 200 200"
      width={size}
      height={size}
      className={cls}
      style={style}
      role="img"
      aria-label={`${label}: ${knotWords(d)}. Fingerprint ${text}.`}
      data-knot={knotHash(d)}
      data-knot-form={d.name}
      focusable="false"
    >
      <g fill="none" strokeLinejoin="round" className={s.cords}>
        {art.base.map((c, i) => (
          <g key={`b${i}`} className={s.cord} style={{ ["--i" as string]: i }}>
            <Cord c={c} w={art.w} o={art.o} a={a} b={b} />
          </g>
        ))}
        {art.over.map((c, i) => (
          <g key={`o${i}`} className={s.over}>
            <Cord c={c} w={art.w} o={art.o} a={a} b={b} />
          </g>
        ))}
      </g>
      <g className={s.top}>
        {art.top.map((sh, i) => (
          <ShapeEl key={i} sh={sh} />
        ))}
      </g>
    </svg>
  );
}
