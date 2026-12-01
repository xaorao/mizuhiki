/* eslint-disable @typescript-eslint/require-await -- test doubles of an async wallet API answer without awaiting */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SwapPlan } from "@mizuhiki/chain";
import { PayFailure, PriceMoved, extProvider, notWorse, type PayReview } from "@/lib/pay";

const plan = (maxIn: bigint, over: Partial<SwapPlan> = {}): SwapPlan => ({
  poolId: 2n,
  due: 50_000n,
  have: 0n,
  buy: 50_000n,
  amountIn: (maxIn * 100n) / 101n,
  swapFee: 60_000n,
  feeBps: 30,
  impactBps: 3,
  maxIn,
  toleranceBps: 100,
  messages: [],
  ...over,
});
const review = (swap: SwapPlan | null, problem: string | null = null): PayReview => ({ fee: 31_064n, problem, swap });

describe("the price is asked again before signing, and the limit the person saw is never raised", () => {
  const shown = plan(20_237_445n);

  it("signs the fresh plan when the price is the same or lower, so a better price signs the lower limit", () => {
    const same = plan(20_237_445n);
    expect(notWorse(review(same), shown)).toBe(same);
    const lower = plan(19_900_000n);
    expect(notWorse(review(lower), shown)).toBe(lower);
  });

  it("stops, with nothing sent, when the most it can now cost is above what was shown, and carries the new numbers", () => {
    const dearer = plan(20_237_446n);
    try {
      notWorse(review(dearer), shown);
      expect.unreachable("it should have stopped");
    } catch (e) {
      expect(e).toBeInstanceOf(PriceMoved);
      const moved = e as PriceMoved;
      expect(moved.moved).toBe("no");
      expect(moved.review.swap).toBe(dearer);
      expect(moved.message).toContain("above the 20.237445 QOR you were shown");
      expect(moved.message).toContain("20.237446 QOR");
      expect(moved.message).toContain("Nothing was sent.");
    }
  });

  it("stops, with nothing sent, when the fresh plan pays a different amount or goes through another pool", () => {
    expect(() => notWorse(review(plan(20_000_000n, { due: 60_000n })), shown)).toThrow(PriceMoved);
    expect(() => notWorse(review(plan(20_000_000n, { poolId: 7n })), shown)).toThrow(
      "The payment changed while you were reviewing. Nothing was sent.",
    );
  });

  it("stops with the reason when the fresh review has a problem or no swap at all", () => {
    expect(() => notWorse(review(null, "Your wallet has 1 QOR. Nothing was sent."), shown)).toThrow(
      "Your wallet has 1 QOR. Nothing was sent.",
    );
    const e = (() => {
      try {
        notWorse(review(null), shown);
      } catch (x) {
        return x;
      }
    })();
    expect(e).toBeInstanceOf(PayFailure);
    expect((e as PayFailure).moved).toBe("no");
  });
});

describe("Keplr and Leap are offered only where the extension is", () => {
  afterEach(() => vi.unstubAllGlobals());
  const wallet = { enable: async () => undefined, signDirect: async () => ({}) };

  it("finds window.keplr and window.leap, each by its own name", () => {
    vi.stubGlobal("window", { keplr: wallet });
    expect(extProvider("keplr")).toBe(wallet);
    expect(extProvider("leap")).toBeUndefined();
    vi.stubGlobal("window", { leap: wallet });
    expect(extProvider("leap")).toBe(wallet);
    expect(extProvider("keplr")).toBeUndefined();
  });

  it("ignores an object that cannot sign, and a page with no window", () => {
    vi.stubGlobal("window", { keplr: { enable: async () => undefined } });
    expect(extProvider("keplr")).toBeUndefined();
    vi.stubGlobal("window", undefined);
    expect(extProvider("keplr")).toBeUndefined();
  });
});
