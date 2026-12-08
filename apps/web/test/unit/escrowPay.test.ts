import { describe, expect, it } from "vitest";

import { DENOMS, escrowPayMessages, escrowToken, msgSend, type EscrowTerms } from "@mizuhiki/chain";
import { payMessages } from "@/lib/pay";

const PAYER = "qor1" + "a".repeat(38);
const SELLER = "qor1" + "c".repeat(38);
const terms = (token: "QOR" | "fUSD"): EscrowTerms => ({
  orderRef: `0x${"01".repeat(32)}`,
  seller: `0x${"11".repeat(20)}`,
  deliverer: `0x${"00".repeat(20)}`,
  token: escrowToken(token),
  amount: 20_000n,
  deliverBy: 1_800_000_000n,
  refundSeconds: 0n,
  refundTo: `0x${"33".repeat(20)}`,
  buyerSecretHash: `0x${"00".repeat(32)}`,
  salt: `0x${"44".repeat(32)}`,
});
const p = (token: "QOR" | "fUSD") => ({ denom: DENOMS[token], units: 20_000n });

describe("paying into the shop escrow from the app", () => {
  it("a direct payment stays the one transfer to the seller", () => {
    expect(payMessages(PAYER, SELLER, p("QOR"), null, undefined)).toEqual([
      msgSend(PAYER, SELLER, DENOMS.QOR.denom, 20_000n),
    ]);
  });
  it("with escrow, the payment is the escrow's two messages under the terms made for this payer", () => {
    const seen: string[] = [];
    const m = payMessages(PAYER, SELLER, p("QOR"), null, (payer) => {
      seen.push(payer);
      return terms("QOR");
    });
    expect(seen).toEqual([PAYER]);
    expect(m).toEqual(escrowPayMessages(PAYER, terms("QOR")));
  });
  it("with a swap first, the swap stays and only its plain transfer is replaced", () => {
    const swapMsg = { typeUrl: "/qorechain.amm.v1.MsgSwapExactOut", value: new Uint8Array([1]) };
    const swap = { messages: [swapMsg, msgSend(PAYER, SELLER, DENOMS.fUSD.denom, 20_000n)] } as never;
    const m = payMessages(PAYER, SELLER, p("fUSD"), swap, () => terms("fUSD"));
    expect(m).toEqual([swapMsg, ...escrowPayMessages(PAYER, terms("fUSD"))]);
  });
});
