import { generateMnemonic, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { MizuhikiError } from "./errors";

// The recovery phrase itself, apart from the keys derived from it (account.ts): the log-in screen checks and counts
// words, and must not load the key-derivation libraries to do it.

/** 24 words: 256 bits of entropy. */
export const PHRASE_WORDS = 24;
/** First-time buyer keys use 12 words (128 bits). */
export const BUYER_PHRASE_WORDS = 12;

export function newPhrase(words: 12 | 24 = PHRASE_WORDS): string {
  return generateMnemonic(wordlist, words === 24 ? 256 : 128);
}

/** Lower-case, single spaces, NFKD: the form BIP-39 hashes. */
export function normalizePhrase(input: string): string {
  return input.normalize("NFKD").trim().toLowerCase().split(/\s+/).join(" ");
}

export function isValidPhrase(input: string): boolean {
  const p = normalizePhrase(input);
  const n = p.split(" ").length;
  return (n === 12 || n === 24) && validateMnemonic(p, wordlist);
}

export function phraseWords(phrase: string): string[] {
  return normalizePhrase(phrase).split(" ");
}

/** Is `word` in the BIP-39 English list? Used for per-word feedback while typing. */
export function isPhraseWord(word: string): boolean {
  return wordlist.includes(word.trim().toLowerCase());
}

/** Pick `count` distinct word positions for the retype check (1-based in the UI). */
export function pickCheckPositions(count: number, total: number = PHRASE_WORDS): number[] {
  const picked = new Set<number>();
  if (count > total) throw new MizuhikiError("INVALID_INPUT", "cannot pick more positions than words");
  const buf = new Uint32Array(1);
  const limit = Math.floor(0x1_0000_0000 / total) * total; // rejection sampling: no modulo bias
  while (picked.size < count) {
    globalThis.crypto.getRandomValues(buf);
    const v = buf[0] ?? 0;
    if (v < limit) picked.add(v % total);
  }
  return [...picked].sort((a, b) => a - b);
}
