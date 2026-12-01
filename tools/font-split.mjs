/**
 * Splits the vendored Japanese brand fonts' stylesheet in two, so no page waits for 800 KB of @font-face rules before
 * it can paint (W2.5: that one file held every phone's first paint back by about 1.7 s).
 *
 *   apps/web/app/fonts-jp.css       loaded with the page, render-blocking, so it must stay small: the metric-matched
 *                                   fallbacks, the variables, each Latin slice whole, and for every other slice only
 *                                   the characters Mizuhiki's own copy uses (a face may list fewer characters than its
 *                                   file holds; the browser then fetches that file only when one of them is on screen).
 *   apps/web/app/fonts-jp-rest.css  everything else, with those characters taken out so the two never overlap. The page
 *                                   loads it only when text outside the core set shows up (LateFonts.tsx).
 *
 * vendor-fonts.mjs calls splitFontCss after downloading. Run on its own, it re-splits an unsplit sheet:
 *   node tools/font-split.mjs <unsplit.css>     (default: reads the two files and re-joins nothing; see usage)
 */
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { format, resolveConfig } from "prettier";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const CORE_FILE = join(root, "apps/web/app/fonts-jp.css");
export const REST_FILE = join(root, "apps/web/app/fonts-jp-rest.css");
export const CORE_CHARS_FILE = join(root, "apps/web/src/lib/fontCoreChars.ts");

/** Where the product's own text lives: every non-ASCII character here is "used" and keeps its slice in the core sheet. */
const COPY_DIRS = ["apps/web/src", "apps/web/app", "packages/ui/src", "packages/core/src", "packages/chain/src"];
const COPY_EXT = /\.(tsx?|css)$/;
const SKIP = /(^|\/)(node_modules|\.next|fonts-jp(-rest)?\.css|fontCoreChars\.ts)$/;

export function usedCharacters(dirs = COPY_DIRS) {
  const used = new Set();
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (SKIP.test(path)) continue;
      const st = statSync(path);
      if (st.isDirectory()) walk(path);
      else if (COPY_EXT.test(name))
        for (const ch of readFileSync(path, "utf8")) if (ch.codePointAt(0) > 0x7f) used.add(ch.codePointAt(0));
    }
  };
  for (const d of dirs) walk(join(root, d));
  return used;
}

/** "U+0000-00FF, U+0131" -> sorted [start, end] pairs. */
export function parseRange(text) {
  return text
    .split(",")
    .map((p) => p.trim().replace(/^U\+/i, ""))
    .filter(Boolean)
    .map((p) => {
      const [a, b] = p.split("-");
      return [parseInt(a, 16), parseInt(b ?? a, 16)];
    })
    .sort((x, y) => x[0] - y[0]);
}

export function formatRange(ranges) {
  const hex = (n) => n.toString(16).toUpperCase().padStart(4, "0");
  return ranges.map(([a, b]) => (a === b ? `U+${hex(a)}` : `U+${hex(a)}-${hex(b)}`)).join(", ");
}

/** The characters of `ranges` that are in `set`, and those that are not, each as merged ranges. */
function partition(ranges, set) {
  const inSet = [];
  const outSet = [];
  const push = (list, cp) => {
    const last = list[list.length - 1];
    if (last && last[1] === cp - 1) last[1] = cp;
    else list.push([cp, cp]);
  };
  for (const [a, b] of ranges) {
    // A slice's range is at most a few hundred characters wide, except the Latin ones, which are taken whole.
    for (let cp = a; cp <= b; cp++) push(set.has(cp) ? inSet : outSet, cp);
  }
  return { inSet, outSet };
}

const FACE = /@font-face\s*\{[^}]*\}/g;
const COMMENT = /\/\*[\s\S]*?\*\//g;

/** @returns {{ core: string, rest: string, stats: object }} */
export function splitFontCss(css, used = usedCharacters()) {
  const faces = css.match(FACE) ?? [];
  const head = css.match(COMMENT)?.[0] ?? "";
  const rootBlock = css.match(/:root\s*\{[^}]*\}/)?.[0] ?? "";
  const core = [];
  const rest = [];
  const stats = { faces: 0, coreFaces: 0, restFaces: 0, usedNonAscii: used.size };
  // Google lists a few characters (combining accents) under both the Latin face and another script's face of the same
  // weight, and the Latin face, listed last, is the one that serves them. Keeping that here means a character never
  // moves to another file because the sheet was split.
  const familyOf = (face) =>
    `${face.match(/font-family:\s*["']([^"']+)["']/)?.[1]}|${face.match(/font-weight:\s*(\d+)/)?.[1]}`;
  const latinOf = new Map();
  for (const face of faces) {
    const rangeText = face.match(/unicode-range:\s*([^;]+);/)?.[1];
    if (!rangeText) continue;
    const ranges = parseRange(rangeText.replace(/\s+/g, " "));
    if (ranges.some(([a, b]) => a <= 0x41 && 0x41 <= b)) latinOf.set(familyOf(face), ranges);
  }
  const without = (ranges, taken) => {
    const set = new Set();
    for (const [a, b] of taken) for (let cp = a; cp <= b; cp++) set.add(cp);
    return partition(ranges, set).outSet;
  };
  for (const face of faces) {
    const rangeText = face.match(/unicode-range:\s*([^;]+);/)?.[1];
    if (!rangeText) {
      // The metric-matched fallback: no ranges, always needed.
      core.push(face);
      continue;
    }
    stats.faces++;
    const ranges = parseRange(rangeText.replace(/\s+/g, " "));
    const latin = ranges.some(([a, b]) => a <= 0x41 && 0x41 <= b);
    const withRange = (r) => face.replace(/unicode-range:\s*[^;]+;/, `unicode-range: ${formatRange(r)};`);
    if (latin) {
      core.push(face);
      stats.coreFaces++;
      continue;
    }
    const { inSet, outSet } = partition(without(ranges, latinOf.get(familyOf(face)) ?? []), used);
    if (inSet.length) {
      core.push(withRange(inSet));
      stats.coreFaces++;
    }
    if (outSet.length) {
      rest.push(withRange(outSet));
      stats.restFaces++;
    }
  }
  const banner = head.includes("Generated")
    ? head
    : "/* Generated by tools/vendor-fonts.mjs from Google Fonts (OFL 1.1). Do not edit by hand. */";
  const note = (what) => `/* ${what} See tools/font-split.mjs. */`;
  return {
    core:
      `${banner}\n${note("The part every page loads: Latin slices, and the Japanese characters Mizuhiki's own copy uses.")}\n\n` +
      `${core.join("\n\n")}\n\n${rootBlock}\n`,
    rest:
      `${banner}\n${note("Every other character of the same fonts, loaded only when a page shows one (LateFonts.tsx).")}\n\n` +
      `${rest.join("\n\n")}\n`,
    stats,
  };
}

export async function writeSplit(css) {
  const { core, rest, stats } = splitFontCss(css);
  const config = (await resolveConfig(CORE_FILE)) ?? {};
  writeFileSync(CORE_FILE, await format(core, { ...config, filepath: CORE_FILE }));
  writeFileSync(REST_FILE, await format(rest, { ...config, filepath: REST_FILE }));
  // The same characters, for LateFonts.tsx: it loads the rest sheet only for a character this set does not hold.
  const chars = [...usedCharacters()]
    .filter((cp) => cp >= 0x2e80)
    .sort((a, b) => a - b)
    .map((cp) => String.fromCodePoint(cp))
    .join("");
  const mod =
    `/** Generated by tools/font-split.mjs. The non-Latin characters Mizuhiki's own copy uses: their font slices are in the\n` +
    ` * core stylesheet, so showing them never needs the rest sheet. */\n` +
    `export const CORE_CHARS: string = ${JSON.stringify(chars)};\n`;
  writeFileSync(CORE_CHARS_FILE, await format(mod, { ...config, filepath: CORE_CHARS_FILE }));
  return stats;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const src = process.argv[2];
  if (!src) {
    console.error("usage: node tools/font-split.mjs <unsplit stylesheet>");
    process.exit(1);
  }
  console.log(await writeSplit(readFileSync(src, "utf8")));
}
