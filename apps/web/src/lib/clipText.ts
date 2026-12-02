/**
 * The start of a text, at most `max` characters long: cut after the last whole word that fits, with "…" when anything
 * was left out. Words come from Intl.Segmenter, so Japanese and other scripts without spaces are cut at a word too.
 * One word longer than the limit is cut by character (code point), so an emoji is never split.
 */
export function clipAtWord(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  const room = max - 1;
  let out = "";
  let used = 0;
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: "word" }).segment(text)) {
    const n = Array.from(segment).length;
    if (used + n > room) break;
    out += segment;
    used += n;
  }
  out = out.trimEnd();
  if (!out) out = chars.slice(0, room).join("");
  return `${out}…`;
}
