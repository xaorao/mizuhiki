/**
 * Internationalised host names for display. URL() hands back the ASCII form ("xn--bcher-kva.example"); people
 * typed and expect "bücher.example", or the same in Japanese. Decoding follows RFC 3492 (Bootstring with the Punycode parameters), as the
 * punycode.js decoder does. Only for showing a host: links keep the ASCII form the browser itself uses.
 */
const BASE = 36;
const T_MIN = 1;
const T_MAX = 26;
const SKEW = 38;
const DAMP = 700;
const INITIAL_BIAS = 72;
const INITIAL_N = 128;
const MAX_INT = 0x7fffffff;

function digitOf(code: number): number {
  if (code >= 0x30 && code < 0x3a) return code - 22; // 0-9 are 26-35
  if (code >= 0x41 && code < 0x5b) return code - 0x41; // A-Z
  if (code >= 0x61 && code < 0x7b) return code - 0x61; // a-z
  return BASE;
}

function adapt(delta: number, points: number, first: boolean): number {
  let k = 0;
  delta = first ? Math.floor(delta / DAMP) : delta >> 1;
  delta += Math.floor(delta / points);
  for (; delta > ((BASE - T_MIN) * T_MAX) >> 1; k += BASE) delta = Math.floor(delta / (BASE - T_MIN));
  return Math.floor(k + ((BASE - T_MIN + 1) * delta) / (delta + SKEW));
}

/** Decode one Punycode label (without "xn--"); undefined when it is not valid Punycode. */
export function decodePunycode(input: string): string | undefined {
  const out: number[] = [];
  let basic = input.lastIndexOf("-");
  if (basic < 0) basic = 0;
  for (let j = 0; j < basic; j++) {
    const c = input.charCodeAt(j);
    if (c >= 0x80) return undefined;
    out.push(c);
  }
  let i = 0;
  let n = INITIAL_N;
  let bias = INITIAL_BIAS;
  for (let index = basic > 0 ? basic + 1 : 0; index < input.length;) {
    const old = i;
    for (let w = 1, k = BASE; ; k += BASE) {
      if (index >= input.length) return undefined;
      const digit = digitOf(input.charCodeAt(index++));
      if (digit >= BASE || digit > Math.floor((MAX_INT - i) / w)) return undefined;
      i += digit * w;
      const t = k <= bias ? T_MIN : k >= bias + T_MAX ? T_MAX : k - bias;
      if (digit < t) break;
      if (w > Math.floor(MAX_INT / (BASE - t))) return undefined;
      w *= BASE - t;
    }
    const len = out.length + 1;
    bias = adapt(i - old, len, old === 0);
    if (Math.floor(i / len) > MAX_INT - n) return undefined;
    n += Math.floor(i / len);
    i %= len;
    if (n > 0x10ffff) return undefined;
    out.splice(i++, 0, n);
  }
  return String.fromCodePoint(...out);
}

/** "xn--bcher-kva.example" becomes "bücher.example"; a label that does not decode is kept as it was. */
export function hostToUnicode(host: string): string {
  return host
    .split(".")
    .map((label) => (/^xn--/i.test(label) ? (decodePunycode(label.slice(4).toLowerCase()) ?? label) : label))
    .join(".");
}
