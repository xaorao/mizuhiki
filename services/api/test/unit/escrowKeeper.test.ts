import { describe, expect, it } from "vitest";
import { dueAction } from "../../src/lib/escrowKeeper";
import type { EscrowDepositRow } from "@mizuhiki/indexer";

const NOW = 1_796_000_000n;
const row = (r: Partial<EscrowDepositRow>): EscrowDepositRow =>
  ({ status: "held", deliverBy: NOW + 100n, refundUntil: 0n, ...r }) as EscrowDepositRow;

describe("the escrow keeper settles only what the contract allows", () => {
  it("pays the seller once delivered and any guaranteed window is over", () => {
    expect(dueAction(row({ status: "delivered", refundUntil: 0n }), NOW)).toBe("release");
    expect(dueAction(row({ status: "delivered", refundUntil: NOW - 1n }), NOW)).toBe("release");
    expect(dueAction(row({ status: "delivered", refundUntil: NOW }), NOW)).toBeNull();
    expect(dueAction(row({ status: "delivered", refundUntil: NOW + 60n }), NOW)).toBeNull();
  });
  it("gives an undelivered payment back only after its delivery time", () => {
    expect(dueAction(row({ status: "held", deliverBy: NOW }), NOW)).toBeNull();
    expect(dueAction(row({ status: "held", deliverBy: NOW - 1n }), NOW)).toBe("refundUndelivered");
  });
  it("leaves settled entries alone", () => {
    for (const status of ["released", "refunded"]) expect(dueAction(row({ status, deliverBy: 0n }), NOW)).toBeNull();
  });
  it("opens a payment waiting at its one-time deposit address (W8.1), and only such a payment", () => {
    expect(dueAction(row({ status: "pending", via: "address" }), NOW)).toBe("open");
    expect(dueAction(row({ status: "pending", via: "call" }), NOW)).toBeNull();
    // Once opened it is an ordinary entry: held until delivered, given back after its time.
    expect(dueAction(row({ status: "held", via: "address", deliverBy: NOW + 60n }), NOW)).toBeNull();
    expect(dueAction(row({ status: "held", via: "address", deliverBy: NOW - 1n }), NOW)).toBe("refundUndelivered");
  });
});
