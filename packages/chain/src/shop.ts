/**
 * Delivering a shop order (ARCHITECTURE 8b). Shared by the seller's own device
 * and the opt-in delivery helper. Trusts the server for nothing but a
 * transaction hash: the payment is read from QoreChain here, the order
 * reference is recomputed from the stored request (so a swapped recipient key
 * is caught), and the recipient's key is read from chain before anything is sealed.
 */
import type { SealRecipient } from "@qorechain/qoreseal";
import {
  CHAIN_ID,
  Purpose,
  balanceRef,
  deliveryPayload,
  escrowPlanFor,
  escrowTermsProblem,
  type EscrowPlan,
  orderRef,
  orderTotal,
  sealItem,
  type Discount,
  type OrderRequest,
  type ProductDef,
  type RecipientCard,
} from "@mizuhiki/core";
import { DENOMS } from "./config";
import { TxBody, TxRaw } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import { MsgSend } from "cosmjs-types/cosmos/bank/v1beta1/tx";
import { committedTx } from "./nodes";
import { resolveOwner } from "./recipients";
import { hexToBytes, type Hex } from "viem";
import {
  escrowOrderRef,
  escrowTermsFromJson,
  evmAddressOf,
  readDeposit,
  readEscrowEntry,
  recordEscrowDelivery,
  tokenOfEscrow,
  type EscrowStatus,
  type EscrowTerms,
} from "./escrow";

export interface DeliverableOrder {
  ref: string;
  seller: string;
  request: OrderRequest;
  token: string;
  depositTx: string | null;
  balanceTx: string | null;
  /** Every transaction that paid towards the order and towards its rest, when a payment came in parts. */
  paymentTxs?: { now: string[]; rest: string[] };
  /**
   * Terms of payments sent to one-time deposit addresses (W8.1), as our server holds them: only a hint, since each is
   * checked by the address it fixes and the entry it names on chain.
   */
  viaAddress?: readonly unknown[];
}

export class DeliveryRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeliveryRefused";
  }
}

/**
 * What an escrow payment must honour: the seller's plan and the amount due; and, for a payment sent to a one-time
 * deposit address (W8.1), the terms it may have been sent under (each is checked by the address it fixes).
 */
export interface EscrowOffer {
  plan: EscrowPlan;
  due: bigint;
  viaAddress?: readonly EscrowTerms[];
}

/** What a payment transaction did for an order: the sum it paid, when, and the escrow entry when it went there. */
export interface OrderPayment {
  sum: bigint;
  at: Date | null;
  /** Set when the payment went into the shop escrow (ARCHITECTURE 8s, W7.4) and still counts. */
  /** chainTime: the chain's own clock when the entry was read (seconds). */
  escrow?: { id: Hex; deliverBy: bigint; status: EscrowStatus; chainTime: bigint };
  /** Why an escrow deposit does not count for this order (terms not honouring the offer, refunded), when it does not. */
  refused?: string;
}

/**
 * What one transaction paid towards an order: `token` sent to `seller` with memo `mzk:ord:<ref>`, or deposited into
 * the shop escrow with that memo under terms that honour the seller's offer (escrowTermsProblem) and still held there.
 * Read from both QoreChain nodes, the committed bytes hashed to the id and decoded here (committedTx), and the
 * escrow's entry read from both nodes too, so neither one node nor our server decides that an order was paid.
 * `offer` is needed to count an escrow deposit: without it only a direct payment counts.
 */
export async function paidOnChain(
  txHash: string,
  seller: string,
  token: "QOR" | "fUSD",
  ref: string,
  offer?: EscrowOffer,
): Promise<OrderPayment> {
  const t = await committedTx(txHash);
  if (!t || t.code !== 0) return { sum: 0n, at: null };
  const body = TxBody.decode(TxRaw.decode(t.bytes).bodyBytes);
  if (body.memo.trim() !== `mzk:ord:${ref}`) return { sum: 0n, at: null };
  const denom = DENOMS[token].denom;
  let sum = 0n;
  for (const m of body.messages) {
    if (m.typeUrl !== "/cosmos.bank.v1beta1.MsgSend") continue;
    const send = MsgSend.decode(m.value);
    if (send.toAddress !== seller) continue;
    for (const c of send.amount) if (c.denom === denom) sum += BigInt(c.amount);
  }
  if (sum > 0n || !offer) return { sum, at: t.time };
  // Not sent to the seller: was it deposited into the escrow for this order?
  const d = await readDeposit(txHash, offer.viaAddress ?? []);
  if (!d) return { sum: 0n, at: null };
  const dTok = tokenOfEscrow(d.terms.token);
  if (!dTok || d.terms.orderRef.toLowerCase() !== escrowOrderRef(ref).toLowerCase()) return { sum: 0n, at: null };
  const problem = escrowTermsProblem(
    {
      seller: d.terms.seller,
      deliverer: d.terms.deliverer,
      token: dTok,
      amount: d.terms.amount,
      deliverBy: Number(d.terms.deliverBy),
      refundSeconds: Number(d.terms.refundSeconds),
      refundTo: d.terms.refundTo,
    },
    {
      plan: offer.plan,
      seller: evmAddressOf(seller),
      token,
      due: offer.due,
      agent: offer.plan.agent ? evmAddressOf(offer.plan.agent) : null,
    },
    Math.floor(t.time.getTime() / 1000),
  );
  if (problem) return { sum: 0n, at: null, refused: problem };
  const entry = await readEscrowEntry(d.id);
  // Paid to its one-time deposit address (W8.1) and not opened yet: it counts once the address is opened.
  if (entry.status === "none" && d.via === "address")
    return { sum: 0n, at: null, refused: "the payment is at its deposit address and counts once that is opened" };
  if (entry.status === "none" || entry.status === "refunded")
    return { sum: 0n, at: null, refused: "the deposit was given back to the buyer" };
  return {
    sum: entry.held,
    at: t.time,
    escrow: { id: d.id, deliverBy: entry.deliverBy, status: entry.status, chainTime: entry.time },
  };
}

/**
 * What several transactions paid towards one order reference, added up, each read from the chain (paidOnChain). The
 * earliest time stands for when it was paid; an escrow entry, when one of them went to the escrow, is kept.
 */
export async function paidInParts(
  txHashes: readonly string[],
  seller: string,
  token: "QOR" | "fUSD",
  ref: string,
  offer?: EscrowOffer,
): Promise<OrderPayment> {
  let sum = 0n;
  let at: Date | null = null;
  let escrow: OrderPayment["escrow"];
  let refused: string | undefined;
  for (const h of new Set(txHashes)) {
    const p = await paidOnChain(h, seller, token, ref, offer);
    sum += p.sum;
    if (p.at && (!at || p.at < at)) at = p.at;
    escrow ??= p.escrow;
    refused ??= p.refused;
  }
  return { sum, at, ...(escrow ? { escrow } : {}), ...(refused && sum === 0n ? { refused } : {}) };
}

/** How long an unpaid order may keep the price it was given (the server's hold). */
export const PRICE_HOLD_MS = 60 * 60_000;

export async function recipientOfOrder(
  req: OrderRequest,
  cardOf: (address: string) => Promise<RecipientCard>,
): Promise<SealRecipient> {
  if (req.recipient.kind === "account") return resolveOwner(req.recipient.address, await cardOf(req.recipient.address));
  return {
    mlkemPublicKey: hexToBytes(`0x${req.recipient.mlkem}`),
    x25519PublicKey: hexToBytes(`0x${req.recipient.x25519}`),
  };
}

/**
 * Check everything and seal the product keys to the buyer. Returns the
 * envelope to upload; throws DeliveryRefused with a plain reason otherwise.
 */
export async function prepareDelivery(args: {
  order: DeliverableOrder;
  /** The signed records the order names, already verified against the seller's key. */
  products: ProductDef[];
  /** Product keys this deliverer holds, by product id, with each product's content hash. */
  keys: Map<string, { key: Uint8Array; content: string | null }>;
  discount: Discount | null;
  cardOf: (address: string) => Promise<RecipientCard>;
  /**
   * The current signed records the deliverer knows (its own drafts, or the helper's product list).
   * An order priced with an older version is refused when it was paid more than the price hold after
   * the newer version was published: a server cannot sell at an old, lower price.
   */
  current?: ProductDef[];
}): Promise<{ envelope: Uint8Array; escrow: Hex[] }> {
  const { order } = args;
  if (orderRef(order.request) !== order.ref)
    throw new DeliveryRefused("This order's details do not match its reference. Nothing was sealed.");
  if (order.request.seller !== order.seller)
    throw new DeliveryRefused("This order is for another seller. Nothing was sealed.");
  const token = order.request.token;
  const total = orderTotal(order.request, args.products, args.discount);
  // Nothing due now (a 100% discount, recomputed here from the signed records and the discount): no payment to read.
  const free = total.dueNow === 0n;
  if (!free && !order.depositTx) throw new DeliveryRefused("No payment for this order is known yet.");
  const plan = escrowPlanFor(order.request, args.products);
  const via = (order.viaAddress ?? []).map(escrowTermsFromJson);
  // A payment may have come in parts: each transaction is read from the chain and the parts are added up.
  const deposit: OrderPayment = free
    ? { sum: 0n, at: null }
    : await paidInParts(
        order.paymentTxs?.now.length ? order.paymentTxs.now : [order.depositTx ?? ""],
        order.seller,
        token,
        order.ref,
        { plan, due: total.dueNow, viaAddress: via },
      );
  if (deposit.sum < total.dueNow)
    throw new DeliveryRefused(
      deposit.refused
        ? `The payment into escrow does not count for this order: ${deposit.refused}. Nothing was sealed.`
        : "QoreChain does not show the full payment for this order. Nothing was sealed.",
    );
  if (deposit.escrow) {
    // "delivered": an earlier attempt recorded the delivery on chain and then failed to hand it over; finish it now.
    if (deposit.escrow.status !== "held" && deposit.escrow.status !== "delivered")
      throw new DeliveryRefused("This order's escrow entry is no longer waiting for a delivery. Nothing was sealed.");
    // The delivery must be recorded by deliverBy, or the buyer may take the money back: leave room to record it. Chain
    // time, not this machine's clock.
    const now = deposit.escrow.chainTime;
    if (deposit.escrow.status === "held" && deposit.escrow.deliverBy <= now + ESCROW_RECORD_MARGIN_SECONDS)
      throw new DeliveryRefused(
        "The time to deliver this order has passed, so the buyer can take the payment back. Nothing was sealed.",
      );
  }
  for (const p of args.products) {
    const now = args.current?.find((c) => c.id === p.id);
    if (
      now &&
      now.version > p.version &&
      deposit.at &&
      deposit.at.getTime() > Date.parse(now.updatedAt) + PRICE_HOLD_MS
    )
      throw new DeliveryRefused(
        `This order was priced with an old version of “${p.title}” and paid long after it changed. Nothing was sealed.`,
      );
  }
  let restEscrow: OrderPayment["escrow"];
  if (total.dueLater > 0n) {
    if (!order.balanceTx) throw new DeliveryRefused("The rest of this commission has not been paid yet.");
    const rest = await paidInParts(
      order.paymentTxs?.rest.length ? order.paymentTxs.rest : [order.balanceTx],
      order.seller,
      token,
      balanceRef(order.ref),
      { plan, due: total.dueLater, viaAddress: via },
    );
    restEscrow = rest.escrow;
    if (rest.sum < total.dueLater)
      throw new DeliveryRefused("QoreChain does not show the rest of this commission. Nothing was sealed.");
  }
  // Every product in the order, and every product inside a bundle.
  const wanted = new Set<string>();
  for (const line of order.request.lines) {
    wanted.add(line.productId);
    const p = args.products.find((x) => x.id === line.productId);
    for (const part of p?.bundle?.productIds ?? []) wanted.add(part);
  }
  const keys = [...wanted].map((id) => {
    const k = args.keys.get(id);
    if (!k) throw new DeliveryRefused("This device does not hold the key of every product in the order.");
    return { productId: id, key: k.key, content: k.content };
  });
  const recipient = await recipientOfOrder(order.request, args.cardOf);
  const sealed = sealItem({
    chainId: CHAIN_ID,
    purpose: Purpose.order(order.ref),
    readers: [recipient],
    plaintext: deliveryPayload(order.ref, keys),
    anonymous: true,
  });
  // The escrow entries this delivery settles: the deliverer records the delivery on each, with the envelope's hash.
  const escrow = [deposit.escrow, restEscrow].filter((x): x is NonNullable<typeof x> => x !== undefined);
  return { envelope: sealed.envelope, escrow: escrow.map((e) => e.id) };
}

/** A delivery recorded this close to `deliverBy` might land after it; the deliverer does not start one. */
export const ESCROW_RECORD_MARGIN_SECONDS = 600n;

/**
 * Record a delivery on the escrow before the goods are handed over (security review of W7.4): only once every entry
 * reads Delivered on chain does the caller upload the envelope and mark the order delivered. If recording fails, the
 * order is still undelivered and is tried again; it can never be handed over while its money can still go back to the
 * buyer as undelivered. An entry an earlier attempt already recorded is left as it is.
 */
export async function recordEscrowFirst(
  sender: Parameters<typeof recordEscrowDelivery>[0],
  ids: readonly Hex[],
  envelopeHash: string,
): Promise<void> {
  for (const id of ids) {
    const entry = await readEscrowEntry(id, { oneNode: "never" });
    if (entry.status === "delivered") continue;
    if (entry.status !== "held")
      throw new DeliveryRefused("This order's escrow entry is no longer waiting for a delivery. Nothing was sealed.");
    await recordEscrowDelivery(sender, id, `0x${envelopeHash}`);
    const after = await readEscrowEntry(id, { oneNode: "never" });
    if (after.status !== "delivered")
      throw new DeliveryRefused(
        "QoreChain does not show the delivery recorded yet. Nothing was handed over; it is tried again.",
      );
  }
}
