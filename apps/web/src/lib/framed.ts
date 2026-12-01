/**
 * True when this page runs inside another site's frame: the sealed-send frame and embedded forms. A framed page never
 * acts as the owner's app (no account, no tab lock) and never asks a question that lowers a check, because the site
 * around it could cover the question and steer the click.
 */
export function framed(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.top !== window.self;
  } catch {
    return true;
  }
}
