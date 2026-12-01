/**
 * The lines a person reads before signing a swap-and-pay (Win plan W2.2), as plain text: what is bought, at what rate,
 * what it should cost, the most it can cost and what the pool and the network keep. Pure, so the same numbers read the
 * same on every screen that offers the swap and can be tested without a browser.
 */
import { fromBaseUnits, type SwapPlan } from "@mizuhiki/chain";

export interface SwapLine {
  term: string;
  value: string;
  note?: string;
}

const qor = (units: bigint): string => `${fromBaseUnits(units, 6)} QOR`;
const fusd = (units: bigint): string => `${fromBaseUnits(units, 6)} fUSD`;
/** 2 decimals: 30 bps reads "0.30%". */
const percent = (bps: number): string => `${(bps / 100).toFixed(2)}%`;

/** QOR per fUSD with 4 decimals, rounded up: what one dollar of the swap costs, the pool fee included. */
export function rateText(amountIn: bigint, buy: bigint): string {
  const scaled = (amountIn * 10_000n + buy - 1n) / buy;
  const whole = scaled / 10_000n;
  const frac = (scaled % 10_000n).toString().padStart(4, "0");
  return `${whole.toString()}.${frac}`;
}

export function swapLines(plan: SwapPlan): SwapLine[] {
  if (plan.buy === 0n)
    return [{ term: "Swap", value: "None needed", note: `You already hold ${fusd(plan.have)}, enough for this.` }];
  return [
    {
      term: "You buy",
      value: fusd(plan.buy),
      ...(plan.have > 0n ? { note: `You already hold ${fusd(plan.have)}` } : {}),
    },
    {
      term: "Rate",
      value: `1 fUSD = ${rateText(plan.amountIn, plan.buy)} QOR`,
      note: `Includes the ${percent(plan.feeBps)} pool fee`,
    },
    {
      term: "You pay",
      value: `about ${qor(plan.amountIn)}`,
      note: `Pool fee ${qor(plan.swapFee)} · price impact ${percent(plan.impactBps)}`,
    },
    {
      term: "At most",
      value: qor(plan.maxIn),
      note: "The whole payment stops, with nothing sent, if the price goes past this.",
    },
  ];
}
