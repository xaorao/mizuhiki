/**
 * The shop escrow's terms, as one set of rules every party applies (ARCHITECTURE 8s, W7.4): the buyer's browser makes
 * the terms it deposits under, and the server and the deliverer check a deposit's terms against the same rules before
 * they count it as paid or deliver. The contract (contracts/src/ShopEscrow.sol) enforces the money side; these rules
 * make sure the terms are the ones the seller's signed product record offers.
 */
import type { OrderRequest, ProductDef } from "./shop";

/** The contract's own limits (ShopEscrow.MAX_DELIVER_IN, MAX_REFUND_WINDOW). */
export const ESCROW_MAX_DELIVER_SECONDS = 90 * 86_400;
export const ESCROW_MAX_REFUND_SECONDS = 365 * 86_400;
/** How far a buyer's clock may have been behind the block that took the deposit (the buyer reads it before signing). */
export const ESCROW_CLOCK_SLACK_SECONDS = 15 * 60;
/** A booked call counts as delivered once it has happened: the seller has this long after its start to record it. */
export const ESCROW_CALL_GRACE_SECONDS = 86_400;

export interface EscrowPlan {
  /** "escrow" only when every product in the order offers it; tips alone and mixed orders go straight to the seller. */
  protection: "escrow" | "direct";
  /** How long after the deposit the seller has to record delivery. */
  deliverSeconds: number;
  /** A booked call's start (seconds since 1970): delivery is due after it, not before. Null for other orders. */
  deliverAfter: number | null;
  /** With a guaranteed refund: how long after the deposit the buyer may take it back alone (0: no guarantee). */
  refundSeconds: number;
  /** Who may record the delivery besides the seller: the named delivery agent of an instant-delivery order. */
  agent: string | null;
}

/** The plan for one order, from the seller's signed product records (the same records `orderTotal` reads). */
export function escrowPlanFor(req: OrderRequest, products: ProductDef[]): EscrowPlan {
  const used = req.lines.map((l) => {
    const p = products.find((x) => x.id === l.productId);
    if (!p) throw new Error("A product in this order is no longer available.");
    return { p, slot: l.slot };
  });
  const all = used.map((u) => u.p);
  const escrow = all.every((p) => p.protection === "escrow") && !all.every((p) => p.kind === "tip");
  const deliverSeconds = Math.min(ESCROW_MAX_DELIVER_SECONDS, Math.max(...all.map((p) => p.deliverDays)) * 86_400);
  const slots = used.map((u) => (u.slot ? Math.floor(Date.parse(u.slot) / 1000) : null)).filter((x) => x !== null);
  const deliverAfter = slots.length > 0 ? Math.max(...slots) : null;
  const guaranteed = all.every((p) => p.refund?.guaranteed === true);
  const refundSeconds = guaranteed
    ? Math.min(ESCROW_MAX_REFUND_SECONDS, ...all.map((p) => (p.refund?.days ?? 0) * 86_400))
    : 0;
  const agents = new Set(all.map((p) => (p.delivery === "instant" ? p.agent : null)));
  const agent = agents.size === 1 ? ([...agents][0] ?? null) : null;
  return { protection: escrow ? "escrow" : "direct", deliverSeconds, deliverAfter, refundSeconds, agent };
}

/** The `deliverBy` a buyer deposits under, from the chain's time read just before signing. */
export function deliverByFor(plan: EscrowPlan, chainNow: number): number {
  const base = chainNow + plan.deliverSeconds;
  const call = plan.deliverAfter === null ? 0 : plan.deliverAfter + ESCROW_CALL_GRACE_SECONDS;
  return Math.min(chainNow + ESCROW_MAX_DELIVER_SECONDS, Math.max(base, call));
}

/** A deposit's terms as the contract holds them, with addresses in one form (EVM hex, lower case). */
export interface DepositTerms {
  seller: string;
  deliverer: string;
  token: "QOR" | "fUSD";
  amount: bigint;
  deliverBy: number;
  refundSeconds: number;
  refundTo: string;
}

/**
 * Why a deposit does not honour the seller's offer, or null when it does. A deposit is the buyer's own act, so a buyer
 * may give the seller more time or ask a shorter refund window; what the seller's record did not offer (a shorter
 * delivery time, a refund guarantee it does not give, another delivery agent, less money, another token or seller)
 * makes it not count as payment for this order.
 */
export function escrowTermsProblem(
  terms: DepositTerms,
  want: { plan: EscrowPlan; seller: string; token: "QOR" | "fUSD"; due: bigint; agent: string | null },
  depositTime: number,
): string | null {
  const zero = "0x0000000000000000000000000000000000000000";
  if (want.plan.protection !== "escrow") return "this order is paid straight to the seller, not into escrow";
  if (terms.seller.toLowerCase() !== want.seller.toLowerCase()) return "the deposit names another seller";
  if (terms.token !== want.token) return "the deposit is in another token";
  if (terms.amount < want.due) return "the deposit is less than the order's total";
  const minBy = deliverByFor(want.plan, depositTime - ESCROW_CLOCK_SLACK_SECONDS);
  if (terms.deliverBy < minBy) return "the deposit gives the seller less time to deliver than the product offers";
  if (terms.refundSeconds > want.plan.refundSeconds)
    return "the deposit asks a refund guarantee the product does not give";
  const d = terms.deliverer.toLowerCase();
  if (d !== zero && (!want.agent || d !== want.agent.toLowerCase())) return "the deposit names another delivery helper";
  return null;
}
