import { describe, expect, it } from "vitest";
import {
  ESCROW_CALL_GRACE_SECONDS,
  ESCROW_CLOCK_SLACK_SECONDS,
  ESCROW_MAX_DELIVER_SECONDS,
  ProductDefSchema,
  deliverByFor,
  escrowPlanFor,
  escrowTermsProblem,
  type DepositTerms,
  type OrderRequest,
  type ProductDef,
} from "../src";

const SELLER = "qor1" + "a".repeat(38);
const AGENT = "qor1" + "d".repeat(38);
const SELLER_EVM = "0x" + "11".repeat(20);
const AGENT_EVM = "0x" + "22".repeat(20);
const BUYER_EVM = "0x" + "33".repeat(20);
const ZERO = "0x" + "00".repeat(20);
const DAY = 86_400;
const NOW = 1_796_000_000;

const product = (extra: Record<string, unknown> = {}): ProductDef =>
  ProductDefSchema.parse({
    v: 1,
    id: "prod_one",
    owner: SELLER,
    name: "kinari",
    slug: "presets",
    kind: "file",
    title: "Film presets",
    price: { token: "fUSD", amount: "10000000" },
    version: 3,
    updatedAt: "2026-11-19T10:00:00.000Z",
    ...extra,
  });
const line = (productId: string, slot: string | null = null) => ({
  productId,
  productVersion: 3,
  versionId: null,
  quantity: 1,
  chosen: null,
  slot,
});
const request = (lines = [line("prod_one")]): OrderRequest => ({
  v: 1,
  seller: SELLER,
  token: "fUSD",
  lines,
  recipient: { kind: "account", address: "qor1" + "c".repeat(38) },
  gift: false,
  tip: "0",
  discountCode: null,
  reviewHash: "f".repeat(64),
  nonce: "abcdefghijklmnop",
});

describe("escrow: what an old record means", () => {
  it("a record signed before escrow existed reads as paid straight to the seller, with no guarantee", () => {
    const p = product({ refund: { days: 14, finePrint: "" } });
    expect(p.protection).toBe("direct");
    expect(p.refund?.guaranteed).toBe(false);
    expect(p.deliverDays).toBe(3);
    expect(escrowPlanFor(request(), [p]).protection).toBe("direct");
  });
});

describe("escrow: the plan for an order", () => {
  it("escrow with the product's delivery days and no guarantee", () => {
    const plan = escrowPlanFor(request(), [product({ protection: "escrow", deliverDays: 5 })]);
    expect(plan).toEqual({
      protection: "escrow",
      deliverSeconds: 5 * DAY,
      deliverAfter: null,
      refundSeconds: 0,
      agent: null,
    });
  });
  it("a guaranteed refund only when every product gives one, for the shortest window", () => {
    const a = product({ id: "prod_aaa", protection: "escrow", refund: { days: 14, guaranteed: true } });
    const b = product({ id: "prod_bbb", protection: "escrow", refund: { days: 7, guaranteed: true } });
    const c = product({ id: "prod_ccc", protection: "escrow", refund: { days: 30 } });
    expect(escrowPlanFor(request([line("prod_aaa"), line("prod_bbb")]), [a, b]).refundSeconds).toBe(7 * DAY);
    expect(escrowPlanFor(request([line("prod_aaa"), line("prod_ccc")]), [a, c]).refundSeconds).toBe(0);
  });
  it("one direct product makes the whole order direct; a tip alone is never held", () => {
    const a = product({ id: "prod_aaa", protection: "escrow" });
    const b = product({ id: "prod_bbb", protection: "direct" });
    expect(escrowPlanFor(request([line("prod_aaa"), line("prod_bbb")]), [a, b]).protection).toBe("direct");
    const tip = product({ id: "prod_tip", kind: "tip", protection: "escrow" });
    expect(escrowPlanFor(request([line("prod_tip")]), [tip]).protection).toBe("direct");
  });
  it("names the delivery agent only when every product is delivered instantly by the same one", () => {
    const i1 = product({ id: "prod_aaa", protection: "escrow", delivery: "instant", agent: AGENT });
    const i2 = product({ id: "prod_bbb", protection: "escrow", delivery: "instant", agent: AGENT });
    const s = product({ id: "prod_ccc", protection: "escrow" });
    expect(escrowPlanFor(request([line("prod_aaa"), line("prod_bbb")]), [i1, i2]).agent).toBe(AGENT);
    expect(escrowPlanFor(request([line("prod_aaa"), line("prod_ccc")]), [i1, s]).agent).toBeNull();
  });
  it("a booked call is due after the call, not before", () => {
    const call = product({ protection: "escrow", kind: "call", deliverDays: 1 });
    const slot = new Date((NOW + 10 * DAY) * 1000).toISOString();
    const plan = escrowPlanFor(request([line("prod_one", slot)]), [call]);
    expect(plan.deliverAfter).toBe(NOW + 10 * DAY);
    expect(deliverByFor(plan, NOW)).toBe(NOW + 10 * DAY + ESCROW_CALL_GRACE_SECONDS);
  });
  it("never asks the contract for more than its 90 days", () => {
    const call = product({ protection: "escrow", kind: "call", deliverDays: 90 });
    const slot = new Date((NOW + 200 * DAY) * 1000).toISOString();
    expect(deliverByFor(escrowPlanFor(request([line("prod_one", slot)]), [call]), NOW)).toBe(
      NOW + ESCROW_MAX_DELIVER_SECONDS,
    );
  });
});

describe("escrow: does a deposit honour the offer", () => {
  const plan = escrowPlanFor(request(), [
    product({ protection: "escrow", deliverDays: 3, refund: { days: 7, guaranteed: true } }),
  ]);
  const want = { plan, seller: SELLER_EVM, token: "fUSD" as const, due: 10_000_000n, agent: null };
  const good: DepositTerms = {
    seller: SELLER_EVM,
    deliverer: ZERO,
    token: "fUSD",
    amount: 10_000_000n,
    deliverBy: NOW + 3 * DAY,
    refundSeconds: 7 * DAY,
    refundTo: BUYER_EVM,
  };
  it("accepts the terms the buyer's browser makes", () => {
    expect(escrowTermsProblem(good, want, NOW)).toBeNull();
  });
  it("allows a buyer's clock a little behind the block, and more time or a shorter window", () => {
    expect(
      escrowTermsProblem({ ...good, deliverBy: NOW + 3 * DAY - ESCROW_CLOCK_SLACK_SECONDS }, want, NOW),
    ).toBeNull();
    expect(escrowTermsProblem({ ...good, deliverBy: NOW + 10 * DAY, refundSeconds: DAY }, want, NOW)).toBeNull();
  });
  it("refuses what the seller did not offer", () => {
    const cases: [Partial<DepositTerms>, string][] = [
      [{ seller: AGENT_EVM }, "another seller"],
      [{ token: "QOR" }, "another token"],
      [{ amount: 9_999_999n }, "less than"],
      [{ deliverBy: NOW + 3 * DAY - ESCROW_CLOCK_SLACK_SECONDS - 1 }, "less time"],
      [{ refundSeconds: 7 * DAY + 1 }, "refund guarantee"],
      [{ deliverer: AGENT_EVM }, "delivery helper"],
    ];
    for (const [change, words] of cases) expect(escrowTermsProblem({ ...good, ...change }, want, NOW)).toContain(words);
  });
  it("accepts the named agent, and a direct order is never paid by a deposit", () => {
    expect(escrowTermsProblem({ ...good, deliverer: AGENT_EVM }, { ...want, agent: AGENT_EVM }, NOW)).toBeNull();
    const direct = escrowPlanFor(request(), [product()]);
    expect(escrowTermsProblem(good, { ...want, plan: direct }, NOW)).toContain("straight to the seller");
  });
});
