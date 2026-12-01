/**
 * Pay with QOR (Win plan W2.2): a payer who holds QOR but not the dollars (fUSD) an invoice asks for swaps and pays in
 * ONE transaction. The transaction carries two messages, and a Cosmos transaction is atomic, so either both happen or
 * neither does:
 *
 *   1. `MsgSwapExactOut` on the native AMM (x/amm): buy exactly the missing fUSD from the QOR/fUSD pool, spending at
 *      most `max_in` QOR. The swap's own guard refuses the whole transaction if the price moved past that limit.
 *   2. `MsgSend` of exactly the amount due to the payee, with the payment memo, as every other payment does.
 *
 * Exact-out, not exact-in: the payee receives exactly what the invoice says, and the payer never spends more than the
 * limit shown before signing. Facts and their sources are in ARCHITECTURE 8p. The curve model here reproduces the
 * chain's own quotes exactly (test/amm.test.ts, against quotes recorded from pool 2 of qorechain-diana); the chain's
 * quote is what is shown and signed, the model only sizes what the pool can take.
 */
import { BinaryWriter } from "cosmjs-types/binary";
import { Coin } from "cosmjs-types/cosmos/base/v1beta1/coin";
import { DENOMS } from "./config";
import { ChainError } from "./errors";
import { msgSend, type EncodedMsg } from "./native";
import { balanceOf, getJson, type RestOpts, type TxResponse } from "./rest";

export const MSG_SWAP_EXACT_OUT = "/qorechain.amm.v1.MsgSwapExactOut";
const AMM = "/qorechain/amm/v1";
const BPS = 10_000n;

/** The slippage allowance above the quote that is signed as `max_in`, in basis points (1%). */
export const DEFAULT_TOLERANCE_BPS = 100;

// ---- the curve (pure) ------------------------------------------------------------------------------------------

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

/** The input a constant-product pool needs, before its fee, to release `out` of the other side (rounded up). */
export function netInForExactOut(reserveIn: bigint, reserveOut: bigint, out: bigint): bigint {
  if (out <= 0n || out >= reserveOut) throw new RangeError("the pool cannot release that much");
  return ceilDiv(reserveIn * out, reserveOut - out);
}

/** The input the sender pays, fee included: what `quote/exact_out` answers as `amount_in`. */
export function grossInForExactOut(reserveIn: bigint, reserveOut: bigint, out: bigint, feeBps: number): bigint {
  return ceilDiv(netInForExactOut(reserveIn, reserveOut, out) * BPS, BPS - BigInt(feeBps));
}

/** The swap fee inside `grossIn`, rounded up (the quote's `fee`). */
export function swapFeeOf(grossIn: bigint, feeBps: number): bigint {
  return ceilDiv(grossIn * BigInt(feeBps), BPS);
}

/**
 * How far the execution price (fee left out) sits above the pool's price, as the chain counts it: the quote's
 * `impact_bps`, rounded up. The chain refuses a swap above `max_swap_impact_bps`.
 */
export function impactBpsOf(reserveIn: bigint, reserveOut: bigint, out: bigint): number {
  const net = netInForExactOut(reserveIn, reserveOut, out);
  return Number(ceilDiv(BPS * (net * reserveOut - reserveIn * out), net * reserveOut));
}

/** The most the pool will release in one swap under the price-impact cap (binary search on the monotone impact). */
export function maxOutUnderCap(reserveIn: bigint, reserveOut: bigint, capBps: number): bigint {
  let lo = 0n;
  let hi = reserveOut - 1n;
  while (lo < hi) {
    const mid = (lo + hi + 1n) / 2n;
    if (impactBpsOf(reserveIn, reserveOut, mid) <= capBps) lo = mid;
    else hi = mid - 1n;
  }
  return lo;
}

/** `max_in`: the quote plus the allowance, rounded up. */
export function maxInFor(amountIn: bigint, toleranceBps: number = DEFAULT_TOLERANCE_BPS): bigint {
  if (toleranceBps < 0 || !Number.isInteger(toleranceBps)) throw new RangeError("tolerance is whole basis points");
  return ceilDiv(amountIn * (BPS + BigInt(toleranceBps)), BPS);
}

// ---- the message ------------------------------------------------------------------------------------------------

/**
 * `MsgSwapExactOut` (qorechain/amm/v1/tx.proto: sender 1, pool_id 2, denom_in 3, token_out 4, max_in 5), encoded
 * here instead of loading the whole SDK registry; checked byte for byte against the SDK's composer in test/amm.test.ts.
 */
export function msgSwapExactOut(a: {
  sender: string;
  poolId: bigint;
  denomIn: string;
  tokenOut: { denom: string; amount: bigint };
  maxIn: bigint;
}): EncodedMsg {
  if (a.tokenOut.amount <= 0n || a.maxIn <= 0n) throw new RangeError("a swap needs positive amounts");
  const w = new BinaryWriter();
  w.uint32(10).string(a.sender);
  if (a.poolId !== 0n) w.uint32(16).uint64(a.poolId);
  w.uint32(26).string(a.denomIn);
  Coin.encode({ denom: a.tokenOut.denom, amount: a.tokenOut.amount.toString() }, w.uint32(34).fork()).ldelim();
  w.uint32(42).string(a.maxIn.toString());
  return { typeUrl: MSG_SWAP_EXACT_OUT, value: w.finish() };
}

// ---- reading the pool and its quote -----------------------------------------------------------------------------

export interface AmmPool {
  id: bigint;
  type: string;
  status: string;
  denomA: string;
  denomB: string;
  reserveA: bigint;
  reserveB: bigint;
}
export interface AmmParams {
  swapFeeBps: number;
  maxSwapImpactBps: number;
  enabled: boolean;
}
export interface SwapQuote {
  /** What the sender pays, the swap fee included. */
  amountIn: bigint;
  fee: bigint;
  impactBps: number;
}

export const ammRefusal = (message: string, detail: string): ChainError =>
  new ChainError("REFUSED", message, { detail });

export async function readAmmParams(o: RestOpts = {}): Promise<AmmParams> {
  const { status, body } = await getJson(`${AMM}/params`, o);
  const p = (body as { params?: { swap_fee_bps?: number; max_swap_impact_bps?: number; enabled?: boolean } }).params;
  if (status !== 200 || !p || typeof p.swap_fee_bps !== "number" || typeof p.max_swap_impact_bps !== "number")
    throw new ChainError("NETWORK", "Could not read the swap pool's rules. Nothing was sent.");
  return { swapFeeBps: p.swap_fee_bps, maxSwapImpactBps: p.max_swap_impact_bps, enabled: p.enabled !== false };
}

/** The pool for a pair of denoms, in either order; null when there is none. */
export async function findPool(denomX: string, denomY: string, o: RestOpts = {}): Promise<AmmPool | null> {
  const q = new URLSearchParams({ denom_a: denomX, denom_b: denomY });
  const { status, body } = await getJson(`${AMM}/pool_by_denoms?${q.toString()}`, o);
  if (status === 404) return null;
  const p = (
    body as {
      pool?: {
        id: string;
        pool_type: string;
        status: string;
        token_a: string;
        token_b: string;
        reserve_a: string;
        reserve_b: string;
      };
    }
  ).pool;
  if (status !== 200 || !p) throw new ChainError("NETWORK", "Could not read the swap pool. Nothing was sent.");
  return {
    id: BigInt(p.id),
    type: p.pool_type,
    status: p.status,
    denomA: p.token_a,
    denomB: p.token_b,
    reserveA: BigInt(p.reserve_a),
    reserveB: BigInt(p.reserve_b),
  };
}

/** The chain's own answer to "what does this swap cost" (`quote/exact_out`), or a plain refusal. */
export async function quoteExactOut(
  poolId: bigint,
  denomOut: string,
  amountOut: bigint,
  o: RestOpts = {},
): Promise<SwapQuote> {
  const q = new URLSearchParams({
    pool_id: poolId.toString(),
    denom_out: denomOut,
    amount_out: amountOut.toString(),
  });
  const { status, body } = await getJson(`${AMM}/quote/exact_out?${q.toString()}`, o);
  const b = body as { amount_in?: string; fee?: string; impact_bps?: number; message?: string };
  if (status === 200 && b.amount_in && b.fee !== undefined)
    return { amountIn: BigInt(b.amount_in), fee: BigInt(b.fee), impactBps: b.impact_bps ?? 0 };
  const why = b.message ?? "";
  if (/price impact|impact \d+ bps/i.test(why))
    throw ammRefusal("That is more than the swap pool can take at once. Nothing was sent.", `AMM_IMPACT: ${why}`);
  if (/paused/i.test(why))
    throw ammRefusal("The swap pool is paused right now. Nothing was sent.", `AMM_PAUSED: ${why}`);
  if (/liquidity/i.test(why))
    throw ammRefusal("The swap pool does not hold enough dollars for that. Nothing was sent.", `AMM_LIQUIDITY: ${why}`);
  if (status === 400 || status === 404)
    throw ammRefusal("The swap pool would not quote that. Nothing was sent.", `AMM_QUOTE: ${why || String(status)}`);
  throw new ChainError("NETWORK", "Could not get a swap quote from QoreChain. Nothing was sent.", { detail: why });
}

// ---- the plan: what the payer is shown, and what is signed -------------------------------------------------------

export interface SwapPlan {
  poolId: bigint;
  /** fUSD due to the payee, held by the payer, and bought by the swap (base units). `buy` is `due - have`, at least 0. */
  due: bigint;
  have: bigint;
  buy: bigint;
  /** What the swap is quoted to cost in QOR, swap fee included, and the fee alone. Both 0 when nothing is bought. */
  amountIn: bigint;
  swapFee: bigint;
  feeBps: number;
  impactBps: number;
  /** The most QOR the swap may take: signed into the message, shown before signing. */
  maxIn: bigint;
  toleranceBps: number;
  /** The transaction's messages: the swap (when something is bought), then the payment. */
  messages: EncodedMsg[];
}

const FUSD = DENOMS.fUSD;
const QOR = DENOMS.QOR;

/** `6.5 fUSD` style, trimmed, for the plain sentences below. */
const show = (units: bigint, decimals = 6): string => {
  const s = units.toString().padStart(decimals + 1, "0");
  const frac = s.slice(-decimals).replace(/0+$/, "");
  return `${s.slice(0, -decimals)}${frac ? `.${frac}` : ""}`;
};

/**
 * Plan paying `due` fUSD to `to` from `payer`, buying only what `payer` lacks. Reads the pool, its rules, the payer's
 * fUSD balance and the chain's quote. Throws a plain refusal (nothing sent) when the swap cannot be done.
 */
export async function planSwapPay(
  a: { payer: string; to: string; due: bigint; toleranceBps?: number },
  o: RestOpts & { have?: bigint } = {},
): Promise<SwapPlan> {
  if (a.due <= 0n) throw ammRefusal("Enter an amount above zero. Nothing was sent.", "AMM_ZERO");
  const tolerance = a.toleranceBps ?? DEFAULT_TOLERANCE_BPS;
  const [params, pool, have] = await Promise.all([
    readAmmParams(o),
    findPool(QOR.denom, FUSD.denom, o),
    o.have !== undefined ? Promise.resolve(o.have) : balanceOf(a.payer, FUSD.denom, o),
  ]);
  if (!params.enabled)
    throw ammRefusal("Swaps are switched off on this network right now. Nothing was sent.", "AMM_OFF");
  if (!pool)
    throw ammRefusal(
      "There is no QOR and fUSD swap pool on this network. Pay with fUSD, or send it yourself. Nothing was sent.",
      "AMM_NO_POOL",
    );
  if (pool.status !== "active") throw ammRefusal("The swap pool is paused right now. Nothing was sent.", "AMM_PAUSED");
  const buy = a.due > have ? a.due - have : 0n;
  const pay = msgSend(a.payer, a.to, FUSD.denom, a.due);
  if (buy === 0n)
    return {
      poolId: pool.id,
      due: a.due,
      have,
      buy,
      amountIn: 0n,
      swapFee: 0n,
      feeBps: params.swapFeeBps,
      impactBps: 0,
      maxIn: 0n,
      toleranceBps: tolerance,
      messages: [pay],
    };
  let quote: SwapQuote;
  try {
    quote = await quoteExactOut(pool.id, FUSD.denom, buy, o);
  } catch (e) {
    if (e instanceof ChainError && e.detail?.startsWith("AMM_IMPACT") && pool.type === "constant_product") {
      const reserveIn = pool.denomA === QOR.denom ? pool.reserveA : pool.reserveB;
      const reserveOut = pool.denomA === QOR.denom ? pool.reserveB : pool.reserveA;
      const most = maxOutUnderCap(reserveIn, reserveOut, params.maxSwapImpactBps);
      throw ammRefusal(
        `This payment needs ${show(buy)} fUSD more than you hold, and the swap pool can turn QOR into about ${show(most)} fUSD at once. Pay with fUSD, or pay a smaller amount. Nothing was sent.`,
        e.detail,
      );
    }
    throw e;
  }
  if (quote.impactBps > params.maxSwapImpactBps)
    throw ammRefusal("That is more than the swap pool can take at once. Nothing was sent.", "AMM_IMPACT");
  // The quote and the pool both come from one REST host. Where the pool is a constant-product pool, the quote must agree
  // with the pool's own curve (the model matches the chain's quotes exactly; 0.5% allows for a trade in between), so a
  // host that inflates one of them without the other is refused before anything is signed.
  const sameDenoms =
    (pool.denomA === QOR.denom && pool.denomB === FUSD.denom) ||
    (pool.denomA === FUSD.denom && pool.denomB === QOR.denom);
  if (!sameDenoms) throw ammRefusal("The swap pool named is not a QOR and fUSD pool. Nothing was sent.", "AMM_POOL");
  if (pool.type === "constant_product" && params.swapFeeBps >= 0 && params.swapFeeBps < 10_000) {
    const reserveIn = pool.denomA === QOR.denom ? pool.reserveA : pool.reserveB;
    const reserveOut = pool.denomA === QOR.denom ? pool.reserveB : pool.reserveA;
    let model: bigint;
    try {
      model = grossInForExactOut(reserveIn, reserveOut, buy, params.swapFeeBps);
    } catch {
      throw ammRefusal("The swap pool cannot release that much. Nothing was sent.", "AMM_IMPACT");
    }
    const gap = quote.amountIn > model ? quote.amountIn - model : model - quote.amountIn;
    if (gap * 10_000n > model * 50n)
      throw ammRefusal(
        "The swap price QoreChain's node gave does not match its own pool, so it was not used. Nothing was sent. Try again in a moment.",
        "AMM_QUOTE_MISMATCH",
      );
  }
  const maxIn = maxInFor(quote.amountIn, tolerance);
  const swap = msgSwapExactOut({
    sender: a.payer,
    poolId: pool.id,
    denomIn: QOR.denom,
    tokenOut: { denom: FUSD.denom, amount: buy },
    maxIn,
  });
  return {
    poolId: pool.id,
    due: a.due,
    have,
    buy,
    amountIn: quote.amountIn,
    swapFee: quote.fee,
    feeBps: params.swapFeeBps,
    impactBps: quote.impactBps,
    maxIn,
    toleranceBps: tolerance,
    messages: [swap, pay],
  };
}

// ---- what the chain says happened ---------------------------------------------------------------------------------

/** What the pool actually did for one swap, read from the committed transaction's `amm_swap` event. */
export interface SwapFill {
  poolId: bigint;
  sender: string;
  denomIn: string;
  denomOut: string;
  amountIn: bigint;
  amountOut: bigint;
}

/** The swap `sender` made in a committed transaction, or null: this is the source of truth for the receipt. */
export function swapFillOf(tx: Pick<TxResponse, "events">, sender: string): SwapFill | null {
  for (const ev of tx.events ?? []) {
    if (ev.type !== "amm_swap") continue;
    const at = (k: string) => ev.attributes.find((a) => a.key === k)?.value;
    if (at("sender") !== sender) continue;
    const [pool, denomIn, denomOut, amountIn, amountOut] = [
      at("pool_id"),
      at("denom_in"),
      at("denom_out"),
      at("amount_in"),
      at("amount_out"),
    ];
    if (!pool || !denomIn || !denomOut || !amountIn || !amountOut) return null;
    return {
      poolId: BigInt(pool),
      sender,
      denomIn,
      denomOut,
      amountIn: BigInt(amountIn),
      amountOut: BigInt(amountOut),
    };
  }
  return null;
}
