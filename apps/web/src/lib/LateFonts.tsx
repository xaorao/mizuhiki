"use client";

import { useEffect } from "react";
import { CORE_CHARS } from "./fontCoreChars";

/**
 * The Japanese brand fonts' core stylesheet (app/fonts-jp.css) loads with every page; the rest of their slices are
 * about 800 KB of rules (214 KB on the wire) that only a page showing other scripts needs: Latin Extended, Greek,
 * Cyrillic, Hebrew, and Japanese or Chinese characters Mizuhiki's own copy does not use. This loads that sheet the
 * first time such a character is on screen, a person's name or a message that has arrived included, and never otherwise.
 * Until it lands the text shows in the fallback face (font-display: swap), as before.
 */
// Latin Extended, Greek, Cyrillic, Hebrew, Vietnamese, and the Japanese and Chinese blocks: what the rest sheet serves.
const BLOCKS: readonly (readonly [number, number])[] = [
  [0x100, 0x24f],
  [0x370, 0x52f],
  [0x590, 0x5ff],
  [0x1e00, 0x1eff],
  [0x2e80, 0x9fff],
  [0xf900, 0xfaff],
  [0xff00, 0xffef],
];
const CORE = new Set(CORE_CHARS);

export function needsRestFonts(text: string): boolean {
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0x100 && BLOCKS.some(([a, b]) => cp >= a && cp <= b) && !CORE.has(ch)) return true;
  }
  return false;
}

export function LateFonts() {
  useEffect(() => {
    let loaded = false;
    let timer: number | undefined;
    const check = () => {
      timer = undefined;
      if (loaded || !needsRestFonts(document.body.textContent ?? "")) return;
      loaded = true;
      observer.disconnect();
      void import("../../app/fonts-jp-rest.css");
    };
    // Checked once now, then at most once a second while the page changes (messages and names arrive after the load).
    const observer = new MutationObserver(() => {
      if (timer === undefined) timer = window.setTimeout(check, 1000);
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    check();
    return () => {
      observer.disconnect();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, []);
  return null;
}
