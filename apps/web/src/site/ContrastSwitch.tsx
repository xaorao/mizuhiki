"use client";
/**
 * The high-contrast theme for a visitor: a switch in the footer of every public page, so nobody has to sign up (or
 * know the Settings screen exists) to read the page in black on white. It is the same setting as Settings > Display
 * (`mz-contrast` on this device, apps/web/src/lib/contrast): turning it on or off here is seen there, and the other way.
 */
import { Icon } from "@mizuhiki/ui";
import { useContrast, useContrastOn } from "@/lib/contrast";
import s from "./site.module.css";

export function ContrastSwitch({ className }: { className?: string | undefined }) {
  const [, choose] = useContrast();
  const on = useContrastOn();
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      className={[s.contrast, className ?? ""].join(" ")}
      onClick={() => choose(on ? "off" : "on")}
    >
      <Icon name="contrast" size={16} />
      <span>High contrast</span>
      <span className={s.track} aria-hidden="true">
        <span className={s.knob} />
      </span>
    </button>
  );
}
