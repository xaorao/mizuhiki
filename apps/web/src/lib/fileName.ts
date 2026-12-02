/**
 * Names for files this device writes: downloads and the paths inside an export zip.
 * Text is composed to NFC first, so a kana with a dakuten stays one letter instead of the
 * bare kana plus a loose mark, and every Unicode letter, mark and digit is kept. Only what a zip or a
 * file system cannot hold is replaced.
 */

/** Path separators, the characters Windows refuses, and control characters. */
const UNSAFE = /[\\/:*?"<>|\p{Cc}\p{Cf}]+/gu;
/** Names Windows keeps for devices, with or without an extension. */
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/** The first `max` characters, counted by code point so an emoji or a rare kanji is never cut in half. */
const cut = (s: string, max: number) => Array.from(s).slice(0, max).join("");

/**
 * One path segment for a file a person named; a name in Japanese or with an accent stays as it is.
 * Unsafe characters become "_", trailing dots and spaces go (Windows drops them),
 * and a name with nothing left becomes `fallback`.
 */
export function safeFileName(name: string, max = 80, fallback = "file"): string {
  let s = name.normalize("NFC").replace(UNSAFE, "_").replace(/\s+/g, " ").trim();
  s = cut(s, max).replace(/[. ]+$/, "");
  if (!s || /^[._ ]+$/.test(s)) return fallback;
  return RESERVED.test(s) ? `_${s}` : s;
}

/**
 * A short lowercase slug for a generated file name ("Café Survey: 2026" becomes
 * "café-survey-2026"): letters, marks and digits in any script, joined by "-".
 */
export function fileSlug(title: string, max = 48, fallback = "file"): string {
  const words = title
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{Letter}\p{Mark}\p{Number}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  return cut(words, max).replace(/-+$/, "") || fallback;
}
