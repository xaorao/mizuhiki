import { describe, expect, it } from "vitest";
import { followInvoice, type Followed } from "../../src/invoices/follow";

const base: Followed = {
  id: "inv1",
  owner: "qor1owner",
  ownerName: "aria",
  envelope: "env-hash",
  state: "sent",
  sentAt: "2026-12-01T10:00:00.000Z",
  payments: [],
};
const pay = { txHash: "AB12", from: "qor1payer", denom: "ufusd", amount: "100000", at: "2026-12-01T11:00:00.000Z" };

describe("an open invoice page follows the invoice", () => {
  it("takes a payment that arrived since the page opened", () => {
    const next = followInvoice(base, { ...base, payments: [pay] });
    expect(next?.payments).toEqual([pay]);
  });
  it("takes a cancellation", () => {
    expect(followInvoice(base, { ...base, state: "cancelled" })?.state).toBe("cancelled");
  });
  it("keeps what it has when nothing changed", () => {
    expect(followInvoice({ ...base, payments: [pay] }, { ...base, payments: [{ ...pay }] })).toBeNull();
  });
  it("sees a second payment on top of the first", () => {
    const second = { ...pay, txHash: "CD34" };
    expect(followInvoice({ ...base, payments: [pay] }, { ...base, payments: [pay, second] })?.payments).toHaveLength(2);
  });
  it("never lets a read about another invoice, another sender or another sealed copy replace this one", () => {
    expect(followInvoice(base, { ...base, id: "other", payments: [pay] })).toBeNull();
    expect(followInvoice(base, { ...base, owner: "qor1thief", payments: [pay] })).toBeNull();
    expect(followInvoice(base, { ...base, envelope: "another", payments: [pay] })).toBeNull();
  });
});
