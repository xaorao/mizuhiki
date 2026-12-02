/**
 * Run a refresh on a timer, but only while the page is on screen.
 *
 * A browser tab that is in the background still holds its timers, and a phone that is locked still runs them
 * sometimes; refreshing then spends the network and the server for a reader who is not looking. So the timer here is
 * stopped the moment the page is hidden, and the first thing that happens when it is shown again is one refresh, so a
 * reader who comes back to a tab left open for an hour sees the present, not the hour-old copy.
 *
 * Calls never overlap: if a refresh is still running when the next tick comes, that tick is skipped.
 * Returns the function that stops everything (call it from the effect's cleanup).
 */
export interface PollDocument {
  visibilityState: DocumentVisibilityState;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

export interface PollOptions {
  /** Refresh once right away (when the page is visible), not only after the first interval. */
  immediate?: boolean;
  /** The document whose visibility is followed. The page's own by default; a stand-in in tests. */
  doc?: PollDocument;
}

export function pollWhileVisible(run: () => unknown, everyMs: number, opts: PollOptions = {}): () => void {
  const doc: PollDocument = opts.doc ?? document;
  let timer: ReturnType<typeof setInterval> | undefined;
  let running = false;
  let stopped = false;

  const tick = () => {
    if (stopped || running || doc.visibilityState !== "visible") return;
    running = true;
    void Promise.resolve()
      .then(run)
      .catch(() => undefined)
      .finally(() => {
        running = false;
      });
  };
  const start = () => {
    if (timer !== undefined) return;
    timer = setInterval(tick, everyMs);
  };
  const halt = () => {
    if (timer === undefined) return;
    clearInterval(timer);
    timer = undefined;
  };
  const onVisibility = () => {
    if (stopped) return;
    if (doc.visibilityState === "visible") {
      start();
      tick();
    } else halt();
  };

  doc.addEventListener("visibilitychange", onVisibility);
  if (doc.visibilityState === "visible") {
    start();
    if (opts.immediate) tick();
  }
  return () => {
    stopped = true;
    halt();
    doc.removeEventListener("visibilitychange", onVisibility);
  };
}
