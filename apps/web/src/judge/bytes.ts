/**
 * Small, pure byte tools for /judge's "what our server stored" panel. Every number it shows is computed here, in the
 * visitor's browser, from the bytes fetched from our API: nothing is written in advance.
 */
import { toHex } from "@mizuhiki/core";

/** Hex in groups of `group` bytes ("a1b2c3d4 e5f60718 …"), so a long run can be read and wraps on a phone. */
export function hexGroups(bytes: Uint8Array, group = 4): string {
  const hex = toHex(bytes);
  const step = group * 2;
  const out: string[] = [];
  for (let i = 0; i < hex.length; i += step) out.push(hex.slice(i, i + step));
  return out.join(" ");
}

/**
 * Shannon entropy in bits per byte, 0 to 8: how unpredictable the bytes are. English text is near 4; well-encrypted
 * data is near 8 (a short sample falls a little under: 1,900 random bytes average about 7.9).
 */
export function entropyBitsPerByte(bytes: Uint8Array): number {
  if (bytes.length === 0) return 0;
  const counts = new Array<number>(256).fill(0);
  for (const b of bytes) counts[b] = (counts[b] ?? 0) + 1;
  let h = 0;
  for (const c of counts) {
    if (c === 0) continue;
    const p = c / bytes.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/** Where `needle` first occurs in `hay`, or -1. */
export function indexOfBytes(hay: Uint8Array, needle: Uint8Array, from = 0): number {
  if (needle.length === 0) return from <= hay.length ? from : -1;
  outer: for (let i = from; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

/** How many bytes of the message a search for traces looks at a time. */
export const TRACE_WINDOW = 8;

/**
 * Does any trace of `plain` appear in `stored`? The whole message is looked for, and then every run of
 * {@link TRACE_WINDOW} bytes of it, so a message that was merely cut up or partly kept would still be found. `null` means nothing was found. A message under {@link TRACE_WINDOW} bytes is
 * refused as too short for the answer to mean anything: a one-byte message appears by chance in any 2 KB of noise.
 */
export function plaintextTrace(
  stored: Uint8Array,
  plain: Uint8Array,
): { at: number; length: number } | null | "too-short" {
  if (plain.length < TRACE_WINDOW) return "too-short";
  const whole = indexOfBytes(stored, plain);
  if (whole >= 0) return { at: whole, length: plain.length };
  for (let i = 0; i + TRACE_WINDOW <= plain.length; i++) {
    const at = indexOfBytes(stored, plain.subarray(i, i + TRACE_WINDOW));
    if (at >= 0) return { at, length: TRACE_WINDOW };
  }
  return null;
}
