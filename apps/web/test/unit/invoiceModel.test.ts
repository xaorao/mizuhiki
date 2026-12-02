import { describe, expect, it } from "vitest";
import {
  billToOf,
  sendProblems,
  sendable,
  switchBillTo,
  totals,
  type InvoiceDoc,
  type PrivateCopy,
} from "../../src/invoices/model";

const ADDRESS = "qor1qqqsyqcyq5rqwzqfpg9scrgwpugpzysnzs23v";

const doc = (billTo: Partial<InvoiceDoc["billTo"]>): InvoiceDoc => ({
  v: 1,
  id: "inv1",
  number: "1",
  issued: "2026-12-01T10:00:00.000Z",
  from: { address: "qor1owner", name: "aria", displayName: "Aria", business: "" },
  billTo: { kind: "link", name: "", address: "", business: "", label: "", ...billTo },
  items: [{ id: "a", name: "Logo", qty: "1", price: "5", description: "" }],
  discount: "",
  other: "",
  otherLabel: "",
  token: "fUSD",
  due: { preset: "receipt", date: "" },
  message: "",
  attachments: [],
});

describe("bill to carries only what its kind says", () => {
  it("drops a looked-up @name when the kind changes to an address", () => {
    const b = switchBillTo(doc({ kind: "name", name: "nobody-zz-999", business: "Kinari" }).billTo, "address");
    expect(b).toEqual({ kind: "address", name: "", address: "", business: "Kinari", label: "" });
  });
  it("drops a typed address when the kind changes to a @name", () => {
    const b = switchBillTo(doc({ kind: "address", address: ADDRESS }).billTo, "name");
    expect(b.address).toBe("");
    expect(sendProblems({ ...doc({}), billTo: b })).toContain("Pick a Mizuhiki @name to bill, or send it as a link.");
  });
  it("keeps the link label only for a link", () => {
    expect(switchBillTo(doc({ kind: "link", label: "Mika" }).billTo, "address").label).toBe("");
    expect(switchBillTo(doc({ kind: "name", label: "Mika" }).billTo, "link").label).toBe("Mika");
  });
  it("leaves bill to alone when the same kind is picked again", () => {
    const b = doc({ kind: "name", name: "mika", address: ADDRESS }).billTo;
    expect(switchBillTo(b, "name")).toBe(b);
  });
  it("cleans an older draft that still holds another kind's payer before it is sent", () => {
    const stale: PrivateCopy = {
      v: 1,
      memo: "",
      doc: doc({ kind: "address", name: "nobody-zz-999", address: ADDRESS }),
    };
    expect(sendable(stale).doc.billTo).toEqual({
      kind: "address",
      name: "",
      address: ADDRESS,
      business: "",
      label: "",
    });
    expect(billToOf(doc({ kind: "link", name: "x", address: ADDRESS, label: "Mika" }).billTo)).toEqual({
      kind: "link",
      name: "",
      address: "",
      business: "",
      label: "Mika",
    });
  });
});

describe("a discount larger than the subtotal", () => {
  const priced = (discount: string, other = ""): InvoiceDoc => ({ ...doc({}), discount, other });
  it("is marked and refused at Send with the subtotal named, not as a zero total", () => {
    const t = totals(priced("999"));
    expect(t.discountOver).toBe(true);
    expect(sendProblems(priced("999"))).toEqual(["The discount is more than the subtotal (5 fUSD). Lower it to send."]);
  });
  it("is refused even when another amount would lift the total above zero", () => {
    expect(sendProblems(priced("6", "10"))).toEqual([
      "The discount is more than the subtotal (5 fUSD). Lower it to send.",
    ]);
  });
  it("up to the whole subtotal is a discount, not a problem; the arithmetic of sent invoices is unchanged", () => {
    expect(totals(priced("5")).discountOver).toBe(false);
    expect(totals(priced("5")).total).toBe(0n);
    expect(totals(priced("2", "1")).total).toBe(4_000000n);
    expect(totals(priced("6", "10")).total).toBe(9_000000n);
    expect(sendProblems(priced("2"))).toEqual([]);
  });
});
