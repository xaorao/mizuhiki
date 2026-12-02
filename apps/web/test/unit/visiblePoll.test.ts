import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pollWhileVisible, type PollDocument } from "../../src/lib/visiblePoll";

/** A document stand-in whose visibility the test flips, and which remembers who is listening. */
function fakeDoc(initial: DocumentVisibilityState = "visible") {
  const listeners = new Set<() => void>();
  const doc: PollDocument & { set(v: DocumentVisibilityState): void; listening(): number } = {
    visibilityState: initial,
    addEventListener: (_t, l) => void listeners.add(l),
    removeEventListener: (_t, l) => void listeners.delete(l),
    set(v) {
      doc.visibilityState = v;
      for (const l of [...listeners]) l();
    },
    listening: () => listeners.size,
  };
  return doc;
}

describe("pollWhileVisible", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("refreshes on every interval while the page is visible", async () => {
    const doc = fakeDoc();
    const run = vi.fn();
    const stop = pollWhileVisible(run, 8000, { doc });
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(8000);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(16000);
    expect(run).toHaveBeenCalledTimes(3);
    stop();
  });

  it("can refresh once straight away", async () => {
    const run = vi.fn();
    const stop = pollWhileVisible(run, 8000, { doc: fakeDoc(), immediate: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    stop();
  });

  it("does not run at all while hidden, and refreshes once the moment it is shown again", async () => {
    const doc = fakeDoc("hidden");
    const run = vi.fn();
    const stop = pollWhileVisible(run, 8000, { doc, immediate: true });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).not.toHaveBeenCalled();
    doc.set("visible");
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(8000);
    expect(run).toHaveBeenCalledTimes(2);
    stop();
  });

  it("pauses when the page is hidden: the timer is stopped, not only ignored", async () => {
    const doc = fakeDoc();
    const run = vi.fn();
    const stop = pollWhileVisible(run, 8000, { doc });
    await vi.advanceTimersByTimeAsync(8000);
    expect(run).toHaveBeenCalledTimes(1);
    doc.set("hidden");
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(run).toHaveBeenCalledTimes(1);
    stop();
  });

  it("never overlaps: a slow refresh makes the next tick wait", async () => {
    const doc = fakeDoc();
    let release: () => void = () => undefined;
    const run = vi.fn(() => new Promise<void>((r) => (release = r)));
    const stop = pollWhileVisible(run, 1000, { doc });
    await vi.advanceTimersByTimeAsync(5000);
    expect(run).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(1000);
    expect(run).toHaveBeenCalledTimes(2);
    stop();
  });

  it("a refresh that fails does not stop the polling", async () => {
    const doc = fakeDoc();
    const run = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
    const stop = pollWhileVisible(run, 1000, { doc });
    await vi.advanceTimersByTimeAsync(3000);
    expect(run).toHaveBeenCalledTimes(3);
    stop();
  });

  it("stop() clears the timer and the listener, and a late visibility change does nothing", async () => {
    const doc = fakeDoc();
    const run = vi.fn();
    const stop = pollWhileVisible(run, 1000, { doc });
    expect(doc.listening()).toBe(1);
    stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(doc.listening()).toBe(0);
    doc.set("hidden");
    doc.set("visible");
    await vi.advanceTimersByTimeAsync(5000);
    expect(run).not.toHaveBeenCalled();
  });
});
