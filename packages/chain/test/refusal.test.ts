import { describe, expect, it } from "vitest";
import { explainRefusal } from "../src/errors";

// Logs as QoreChain testnet returns them from a simulation (captured 2026-11-24).
const bank = (have: string, need: string, denom: string) =>
  `failed to execute message; message index: 0: spendable balance ${have}${denom} is smaller than ${need}${denom}: insufficient funds [cosmos/cosmos-sdk@v0.53.8/x/bank/keeper/send.go:298] with gas used: '175539'`;
const FUSD = "erc20:0x97143B771D34ddb9130b807b135Ae675A5a963CA";

describe("explainRefusal: insufficient funds", () => {
  it("names fUSD, with both amounts, when a payment is short of fUSD", () => {
    expect(explainRefusal("sdk", 5, bank("1585000", "10000000", FUSD))).toEqual({
      code: "NO_FUNDS",
      message: "Not enough test dollars (fUSD): this needs 10 fUSD and the account has 1.585 fUSD. Nothing was sent.",
    });
  });

  it("names QOR when the amount sent is more QOR than the account holds", () => {
    expect(explainRefusal("sdk", 5, bank("666006322", "10000000000", "uqor")).message).toBe(
      "Not enough test QOR: this needs 10000 QOR and the account has 666.006322 QOR. Nothing was sent.",
    );
  });

  it("falls back to the network fee when the log does not name a known coin", () => {
    expect(explainRefusal("sdk", 5, "insufficient funds to pay for fees; 10uqor < 20000uqor").message).toBe(
      "Not enough test QOR to pay the network fee. Nothing was sent.",
    );
  });
});

// Logs as the chain returned them for the QOR to fUSD swap (simulation of MsgSwapExactOut with a max_in under the
// quote, and of a send after a swap that bought too little).
describe("explainRefusal: the swap pool", () => {
  it("a price that moved past max_in stops the payment and says nothing was sent", () => {
    const log =
      "failed to execute message; message index: 0: slippage tolerance exceeded [cosmos/cosmos-sdk@v0.53.8/baseapp/baseapp.go:1057] with gas used: '181512'";
    expect(explainRefusal("amm", 4, log)).toEqual({
      code: "REFUSED",
      message:
        "The swap price moved past the most you agreed to pay, so the payment was stopped. Nothing was sent. Review it again for the new price.",
    });
    expect(explainRefusal("", 0, log).message).toBe(explainRefusal("amm", 4, log).message);
  });
  it("the pool's size cap, liquidity, pause and a missing pool each get their own sentence", () => {
    expect(explainRefusal("amm", 18, "swap price impact exceeds max_swap_impact_bps").message).toBe(
      "That is more than the swap pool can take at once. Nothing was sent.",
    );
    expect(explainRefusal("amm", 3, "insufficient liquidity").message).toBe(
      "The swap pool does not hold enough dollars for that. Nothing was sent.",
    );
    expect(explainRefusal("amm", 5, "pool is paused").message).toBe(
      "The swap pool is paused right now. Nothing was sent.",
    );
    expect(explainRefusal("amm", 1, "pool not found").message).toBe(
      "The swap pool for this payment was not found. Nothing was sent.",
    );
  });
  it("a payer short of QOR for the swap is told so in QOR, not blamed on the pool", () => {
    expect(explainRefusal("sdk", 5, bank("3000000", "20037074", "uqor")).message).toBe(
      "Not enough test QOR: this needs 20.037074 QOR and the account has 3 QOR. Nothing was sent.",
    );
  });
});
