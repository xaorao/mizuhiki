import { describe, expect, it } from "vitest";
import type { SwapPlan } from "@mizuhiki/chain";
import { rateText, swapLines } from "@/lib/swapLines";

const plan = (over: Partial<SwapPlan> = {}): SwapPlan => ({
  poolId: 2n,
  due: 50_000n,
  have: 0n,
  buy: 50_000n,
  amountIn: 20_037_074n,
  swapFee: 60_112n,
  feeBps: 30,
  impactBps: 3,
  maxIn: 20_237_445n,
  toleranceBps: 100,
  messages: [],
  ...over,
});

describe("the lines shown before signing a swap-and-pay", () => {
  it("name what is bought, the rate, the cost and the most it can cost", () => {
    expect(swapLines(plan())).toEqual([
      { term: "You buy", value: "0.05 fUSD" },
      { term: "Rate", value: "1 fUSD = 400.7415 QOR", note: "Includes the 0.30% pool fee" },
      { term: "You pay", value: "about 20.037074 QOR", note: "Pool fee 0.060112 QOR · price impact 0.03%" },
      {
        term: "At most",
        value: "20.237445 QOR",
        note: "The whole payment stops, with nothing sent, if the price goes past this.",
      },
    ]);
  });
  it("says what the payer already holds when only a shortfall is bought", () => {
    const lines = swapLines(plan({ have: 20_000n, buy: 30_000n, amountIn: 12_034_454n, maxIn: 12_154_799n }));
    expect(lines[0]).toEqual({ term: "You buy", value: "0.03 fUSD", note: "You already hold 0.02 fUSD" });
  });
  it("says no swap is needed for a payer who holds enough", () => {
    expect(swapLines(plan({ have: 50_000n, buy: 0n, amountIn: 0n, maxIn: 0n, swapFee: 0n }))).toEqual([
      { term: "Swap", value: "None needed", note: "You already hold 0.05 fUSD, enough for this." },
    ]);
  });
  it("rounds the rate up, never down, so the shown rate is never kinder than the cost", () => {
    expect(rateText(20_037_074n, 50_000n)).toBe("400.7415"); // 400.74148 -> up
    expect(rateText(402n, 1n)).toBe("402.0000");
    expect(rateText(1n, 3n)).toBe("0.3334");
  });
});
