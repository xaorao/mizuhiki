/**
 * Tap targets (brand README, accessibility: 44px or larger). `smallTargets` lists every visible interactive element on
 * the page whose tap area is under 44 by 44 CSS pixels, so a test can fail on any.
 *
 * A target's area is the element's own box, or the part of the 44px square around its centre that answers to it when
 * tapped: a small round button may keep its look and take a larger hit area (padding, or a pseudo-element). A radio or
 * checkbox counts by its label, which is what a tap on it reaches. The one exception is a link inside a sentence, which
 * keeps the size of the words around it (WCAG 2.5.5, "inline"; 2.5.8, "inline"): padding it to 44px would make the
 * lines above and below answer to it.
 */
import type { Page } from "@playwright/test";

export interface SmallTarget {
  tag: string;
  width: number;
  height: number;
  name: string;
}

export const TAP = 44;

export async function smallTargets(page: Page, min = TAP): Promise<SmallTarget[]> {
  // A sheet that is still sliding up is not where it will be: wait for the animations that end (not the ones that loop).
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((a) => a.effect?.getComputedTiming().iterations !== Infinity)
        .map((a) => a.finished.catch(() => undefined)),
    ),
  );
  return page.evaluate((min) => {
    const SEL = [
      "a[href]",
      "button",
      "input:not([type=hidden])",
      "select",
      "textarea",
      "summary",
      "[role=button]",
      "[role=tab]",
      "[role=radio]",
      "[role=checkbox]",
      "[role=switch]",
      "[role=link]",
      "[role=menuitem]",
    ].join(",");
    const shown = (el: Element): boolean => {
      for (let e: Element | null = el; e; e = e.parentElement) {
        const cs = getComputedStyle(e);
        if (cs.display === "none" || cs.visibility === "hidden") return false;
      }
      return !el.closest("[inert],[hidden],[aria-hidden=true]");
    };
    // A link inside a sentence: an inline link whose nearest block has words of its own around its links.
    const inSentence = (el: Element): boolean => {
      if (el.tagName !== "A" || getComputedStyle(el).display !== "inline") return false;
      let box = el.parentElement;
      while (box && getComputedStyle(box).display === "inline") box = box.parentElement;
      if (!box) return false;
      const copy = box.cloneNode(true) as Element;
      copy.querySelectorAll("a,button,svg,code,.sr-only").forEach((n) => n.remove());
      return /\p{L}{2,}/u.test(copy.textContent);
    };
    const half = min / 2 - 1;
    const answers = (el: Element): boolean => {
      const r = el.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      for (const dx of [-half, 0, half])
        for (const dy of [-half, 0, half]) {
          const hit = document.elementFromPoint(cx + dx, cy + dy);
          if (!hit || !(el === hit || el.contains(hit))) return false;
        }
      return true;
    };
    const out: { tag: string; width: number; height: number; name: string }[] = [];
    for (const el of Array.from(document.querySelectorAll(SEL))) {
      if (!shown(el)) continue;
      let box = el;
      if (el instanceof HTMLInputElement && (el.type === "radio" || el.type === "checkbox")) {
        const label =
          el.closest("label") ?? (el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`) : null);
        if (label) box = label;
      }
      const r = box.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (r.width >= min - 0.01 && r.height >= min - 0.01) continue;
      if (inSentence(el)) continue;
      el.scrollIntoView({ block: "center", inline: "center" });
      if (answers(box)) continue;
      out.push({
        tag: el.tagName.toLowerCase(),
        width: Math.round(r.width * 10) / 10,
        height: Math.round(r.height * 10) / 10,
        name: (el.getAttribute("aria-label") || el.textContent || el.getAttribute("placeholder") || "")
          .trim()
          .replace(/\s+/g, " ")
          .slice(0, 48),
      });
    }
    return out;
  }, min);
}

/** The targets as one line each, for a failure message. */
export const describeTargets = (t: SmallTarget[]) => t.map((x) => `${x.tag} ${x.width}x${x.height} "${x.name}"`);

/**
 * Elements that run past the right edge of the screen. A page can clip its own overflow (overflow-x: clip), so the
 * document's width stays the screen's and nothing scrolls sideways, while cards and buttons are still cut off: this
 * looks at every visible element instead (QA round 2 found the shop's pages cut off this way).
 */
export async function pastRightEdge(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const out: string[] = [];
    const w = document.documentElement.clientWidth;
    for (const el of Array.from(document.querySelectorAll<HTMLElement>("body *"))) {
      const b = el.getBoundingClientRect();
      if (b.width === 0 || b.height === 0) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === "hidden" || cs.position === "fixed") continue;
      // Decorations meant to bleed (aria-hidden art) are not content.
      if (el.closest("[aria-hidden='true']")) continue;
      // A marquee scrolls past the edge on purpose, inside its own clipped strip.
      if (el.closest("[data-marquee]")) continue;
      // A row meant to be scrolled sideways (tabs, a gallery) holds more than one screen on purpose.
      let a: HTMLElement | null = el.parentElement;
      let scrolls = false;
      while (a && !scrolls) {
        const ox = getComputedStyle(a).overflowX;
        scrolls = ox === "auto" || ox === "scroll";
        a = a.parentElement;
      }
      if (scrolls) continue;
      if (b.right > w + 1)
        out.push(`${el.tagName.toLowerCase()}.${el.className.split(" ")[0] ?? ""} ends at ${Math.round(b.right)}`);
    }
    return out.slice(0, 10);
  });
}
