"use client";
/**
 * The way around /judge: one numbered button per part, always in reach at the top, with the part being read marked.
 * A jump lands on the part's heading and moves focus there, so a keyboard or screen-reader user starts reading at it.
 * The list under the introduction goes to the same places.
 */
import { useEffect, useState } from "react";
import s from "./judge.module.css";

export interface Step {
  id: string;
  title: string;
  time: string;
}

/**
 * Move focus to a part's heading once the browser has scrolled to it. A part that is still loading replaces its heading
 * when it arrives, which drops focus to the page; for two seconds the new heading takes focus back, unless the person
 * has moved on to something else in the meantime.
 */
export function focusPart(id: string): void {
  const started = Date.now();
  let placed: HTMLElement | null = null;
  const settle = () => {
    const h = document.getElementById(`${id}-h`);
    const active = document.activeElement;
    const movedOn = placed && active && active !== document.body && active !== placed && active !== h;
    if (movedOn) return;
    if (h && active !== h) {
      h.focus({ preventScroll: !placed });
      placed = h;
    }
    if (Date.now() - started < 2000) setTimeout(settle, 100);
  };
  requestAnimationFrame(settle);
}

/** The part whose heading has passed the reading line (the top third of the screen): the one being read. */
function readingNow(ids: readonly string[]): string | null {
  const line = window.innerHeight * 0.34;
  let now: string | null = null;
  for (const id of ids) {
    const el = document.getElementById(id);
    if (el && el.getBoundingClientRect().top <= line) now = id;
  }
  return now;
}

export function JumpNav({ steps }: { steps: readonly Step[] }) {
  const [now, setNow] = useState<string | null>(null);
  useEffect(() => {
    const ids = steps.map((st) => st.id);
    let frame = 0;
    const update = () => {
      frame = 0;
      setNow(readingNow(ids));
    };
    const soon = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    window.addEventListener("scroll", soon, { passive: true });
    window.addEventListener("resize", soon);
    return () => {
      window.removeEventListener("scroll", soon);
      window.removeEventListener("resize", soon);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [steps]);
  const at = steps.findIndex((st) => st.id === now);
  const reading = steps[at];
  return (
    <nav className={s.jumpBar} aria-label="Parts of this page">
      <p className={s.jumpNow} aria-hidden="true">
        {reading ? (
          <>
            <b>
              Part {at + 1} of {steps.length}
            </b>
            <span>{reading.title.replace(/^\d+\. /, "")}</span>
          </>
        ) : (
          <b>Jump to a part</b>
        )}
      </p>
      <ol>
        {steps.map((st, i) => (
          <li key={st.id}>
            <a
              href={`#${st.id}`}
              aria-current={st.id === now ? "location" : undefined}
              aria-label={`Part ${i + 1}: ${st.title.replace(/^\d+\. /, "")}, ${st.time}`}
              onClick={() => focusPart(st.id)}
            >
              {i + 1}
            </a>
          </li>
        ))}
      </ol>
    </nav>
  );
}
