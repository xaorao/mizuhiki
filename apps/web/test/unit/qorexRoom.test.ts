import { describe, expect, it } from "vitest";
import { DENOMS } from "@mizuhiki/chain";
import { asFailure, qorexShortfall } from "@/lib/pay";

const qorPayment = { denom: DENOMS.QOR, token: "QOR" as const, total: "0.03", units: 30_000n };
const usdPayment = { denom: DENOMS.fUSD, token: "fUSD" as const, total: "2", units: 2_000_000n };

describe("QoreX: does the account hold enough, counting QoreX's one-time key registration", () => {
  it("lets a registered account pay when it holds the amount and a fee", () => {
    expect(qorexShortfall({ qor: 130_000n, held: 130_000n, registered: true }, qorPayment)).toBeNull();
  });

  it("refuses a first payment that could not also pay for the key registration", () => {
    // 0.03 QOR to pay + 0.1 QOR fee fits in 0.13, but QoreX's own registration of the key costs a second fee.
    const text = qorexShortfall({ qor: 130_000n, held: 130_000n, registered: false }, qorPayment);
    expect(text).toContain("holds 0.13 QOR");
    expect(text).toContain("0.03 QOR plus about 0.2 QOR for the network fees");
    expect(text).toContain("one-time key registration");
    expect(text?.endsWith("Nothing was sent.")).toBe(true);
  });

  it("lets a first payment through when there is room for both fees", () => {
    expect(qorexShortfall({ qor: 230_000n, held: 230_000n, registered: false }, qorPayment)).toBeNull();
  });

  it("names the dollars it lacks before the fee", () => {
    expect(qorexShortfall({ qor: 1_000_000n, held: 500_000n, registered: true }, usdPayment)).toBe(
      "Your QoreX account holds 0.5 fUSD, less than the 2 fUSD to pay. Nothing was sent.",
    );
  });

  it("asks for the fees in QOR when the dollars are there but the QOR is not", () => {
    expect(qorexShortfall({ qor: 50_000n, held: 5_000_000n, registered: true }, usdPayment)).toBe(
      "Your QoreX account needs about 0.1 QOR for the network fee and holds 0.05 QOR. Nothing was sent.",
    );
  });

  it("never refuses on a balance or a key it could not read: QoreX and the chain still decide", () => {
    expect(qorexShortfall({ qor: null, held: null, registered: null }, qorPayment)).toBeNull();
    expect(qorexShortfall({ qor: 1n, held: 1n, registered: null }, qorPayment)).toContain("holds 0.000001 QOR");
  });
});

describe("QoreX locked", () => {
  it("says to unlock QoreX and that no money moved (QoreX's own text: 'QoreX: wallet is locked')", () => {
    const f = asFailure(new Error("QoreX: wallet is locked"));
    expect(f.message).toBe("QoreX is locked. Open QoreX and unlock it, then pay again. No money moved.");
    expect(f.moved).toBe("no");
  });
});
