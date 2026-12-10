/**
 * Pay me (spec 5.5), on the payer's device.
 *
 * The note is sealed here to the owner (and to the payer when they have
 * Mizuhiki keys), so its envelope hash is known before paying and goes into
 * the memo `mzk:pay:<ref>:<noteHash>`. Then:
 * - Mizuhiki wallet or QoreX: pay first, deliver the note once the transfer
 *   is confirmed (no note without a payment);
 * - manual: deliver the note first (we cannot know when they pay), then wait
 *   for the payment with this reference to appear.
 * A note that could not be delivered is kept on this device and offered again.
 */
import {
  Purpose,
  buildMemo,
  publicRecipient,
  randomBytes,
  sealItem,
  solvePowAsync,
  toBase64Url,
  fromBase64Url,
  utf8,
  type RecipientCard,
  type SealRecipient,
} from "@mizuhiki/core";
import {
  ChainError,
  DENOMS,
  NETWORK,
  balanceOf,
  denomBySymbol,
  fromBaseUnits,
  estimateTx,
  extFee,
  extGasFor,
  getTx,
  msgSend,
  planSwapPay,
  pqKeyOnChain,
  resolveOwner,
  sendTx,
  sendViaWallet,
  swapFillOf,
  toBaseUnits,
  type Denom,
  type ExtPqKey,
  type ExtSession,
  type ExtWallet,
  type SwapPlan,
  depositAddressMessages,
  escrowPayMessages,
  type EncodedMsg,
  type EscrowTerms,
  CONTRACTS,
  msgConvertErc20,
  sampleEscrowTerms,
  stableErc20Of,
} from "@mizuhiki/chain";
import { getQorexNative, type QorexNativeProvider } from "@qorechain/qorex-types";
import type { Account } from "@/account/AccountProvider";
import { api, ApiFailure } from "@/lib/api";
import { passRecipients } from "@/lib/passKeys";
import { idb } from "@/lib/idb";
import { PAY_UNKNOWN_TEXT } from "@/lib/failure";

export type PayToken = "fUSD" | "QOR";
/**
 * "swap": the Mizuhiki wallet pays dollars it does not hold by swapping QOR for them in the same transaction.
 * "keplr" and "leap": those extensions pay through QoreChain's wallet adapter (chain/extwallet.ts), swapping the same way
 * when the account lacks the dollars due.
 */
export type PayMethod = "mizuhiki" | "swap" | "qorex" | "manual" | "keplr" | "leap";
export type ExtWalletId = "keplr" | "leap";
export const EXT_NAMES: Record<ExtWalletId, string> = { keplr: "Keplr", leap: "Leap" };

export interface PayNotePayload {
  v: 1;
  kind: "paynote";
  note: string;
  amount: string;
  tip: string;
  token: PayToken;
  ref: string;
  from?: string;
}

export interface PreparedPayment {
  ref: string;
  memo: string;
  denom: Denom;
  /** Base units, amount plus tip. */
  units: bigint;
  /** Display amounts. */
  amount: string;
  tip: string;
  total: string;
  token: PayToken;
  note: { envelope: Uint8Array; hash: string; readers: number } | null;
}

const REF_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
export function newRef(): string {
  const b = randomBytes(10);
  return Array.from(b, (x) => REF_ALPHABET[x % REF_ALPHABET.length]).join("");
}

/** "12.5" + 15% → "14.375", exact in base units, trimmed. */
export function addTip(amount: string, tipPercent: number, decimals: number): { tip: string; total: string } {
  const base = toBaseUnits(amount, decimals);
  const tip = (base * BigInt(Math.round(tipPercent * 100))) / 10_000n;
  const fmt = (u: bigint) => {
    const s = u.toString().padStart(decimals + 1, "0");
    const whole = s.slice(0, -decimals);
    const frac = s.slice(-decimals).replace(/0+$/, "");
    return frac ? `${whole}.${frac}` : whole;
  };
  return { tip: fmt(tip), total: fmt(base + tip) };
}

export async function ownerRecipient(address: string, card: RecipientCard | null): Promise<SealRecipient> {
  const c = card ?? (await api.get<{ card: RecipientCard }>(`/cards/${address}`)).card;
  return resolveOwner(address, c);
}

export async function preparePayment(args: {
  owner: { address: string; card: RecipientCard | null };
  token: PayToken;
  amount: string;
  tipPercent: number;
  note: string;
  payer?: Account | undefined;
}): Promise<PreparedPayment> {
  const denom = denomBySymbol(args.token);
  if (!denom) throw new ChainError("REFUSED", "That token is not accepted here. Nothing was sent.");
  const { tip, total } = addTip(args.amount, args.tipPercent, denom.decimals);
  const units = toBaseUnits(total, denom.decimals);
  if (units <= 0n) throw new ChainError("REFUSED", "Enter an amount above zero. Nothing was sent.");
  const ref = newRef();
  let note: PreparedPayment["note"] = null;
  if (args.note.trim()) {
    const readers = [await ownerRecipient(args.owner.address, args.owner.card)];
    if (args.payer && args.payer.owner.address !== args.owner.address)
      readers.push(publicRecipient(args.payer.keys.seal));
    readers.push(...(await passRecipients(args.owner.address, "payments")));
    const payload: PayNotePayload = {
      v: 1,
      kind: "paynote",
      note: args.note.trim(),
      amount: args.amount,
      tip,
      token: args.token,
      ref,
      ...(args.payer ? { from: args.payer.owner.address } : {}),
    };
    const sealed = sealItem({
      purpose: Purpose.payNote,
      readers,
      plaintext: utf8(JSON.stringify(payload)),
      anonymous: true,
    });
    note = { envelope: sealed.envelope, hash: sealed.hash, readers: sealed.readers };
  }
  return {
    ref,
    memo: buildMemo("pay", ref, note?.hash),
    denom,
    units,
    amount: args.amount,
    tip,
    total,
    token: args.token,
    note,
  };
}

/** An invoice payment: amount, token and reference come from the signed invoice and cannot change. */
export function prepareInvoicePayment(inv: { id: string; total: bigint; token: PayToken }): PreparedPayment {
  const denom = denomBySymbol(inv.token);
  if (!denom) throw new ChainError("REFUSED", "This invoice asks for a token that is not accepted. Nothing was sent.");
  const total = fromBaseUnits(inv.total, denom.decimals);
  return {
    ref: inv.id,
    memo: buildMemo("inv", inv.id),
    denom,
    units: inv.total,
    amount: total,
    tip: "0",
    total,
    token: inv.token,
    note: null,
  };
}

// ---- the note: deliver, and keep it here until it is delivered ----------------

interface PendingNote {
  owner: string;
  ownerName: string;
  ref: string;
  hash: string;
  envelope: string;
  txHash?: string;
  at: string;
}
const PENDING_KEY = "pay:pending-notes";

async function pending(): Promise<PendingNote[]> {
  return (await idb.get<PendingNote[]>(PENDING_KEY).catch(() => undefined)) ?? [];
}
async function savePending(list: PendingNote[]): Promise<void> {
  await idb.set(PENDING_KEY, list).catch(() => undefined);
}
export async function pendingNotesFor(owner: string): Promise<PendingNote[]> {
  return (await pending()).filter((p) => p.owner === owner);
}
export async function rememberNote(p: PendingNote): Promise<void> {
  const list = (await pending()).filter((x) => x.hash !== p.hash);
  await savePending([...list, p]);
}
export async function forgetNote(hash: string): Promise<void> {
  await savePending((await pending()).filter((x) => x.hash !== hash));
}

export async function deliverNote(owner: string, ref: string, envelope: Uint8Array, hash: string): Promise<void> {
  const cfg = await api.get<{ powBits: number }>("/drop/config");
  const pow = await solvePowAsync(owner, hash, cfg.powBits);
  const r = await api.post<{ hash: string }>(`/drop/${owner}`, {
    envelope: toBase64Url(envelope),
    kind: "paynote",
    ref: `pay:${ref}`,
    chunks: [],
    pow,
  });
  if (r.hash !== hash)
    throw new ApiFailure(500, "MISMATCH", "The server stored something other than the sealed note.", "unknown");
  await forgetNote(hash);
}

export async function retryPending(p: PendingNote): Promise<void> {
  await deliverNote(p.owner, p.ref, fromBase64Url(p.envelope), p.hash);
}

// ---- paying -----------------------------------------------------------------

export type PayStage = "review" | "signing" | "submitted" | "confirmed" | "note" | "done";

export class PayFailure extends Error {
  readonly moved: "no" | "yes" | "unknown";
  readonly txHash: string | undefined;
  constructor(message: string, moved: "no" | "yes" | "unknown", txHash?: string) {
    super(message);
    this.moved = moved;
    this.txHash = txHash;
  }
}

const NETWORK_NAMES: Record<string, string> = { "qorechain-vladi": "mainnet", "qorechain-diana": "testnet" };

/**
 * QoreX signs only on the network selected in the wallet, and a page cannot switch it ("QoreX: chain
 * qorechain-diana does not match the active network qorechain-vladi"). Say what to do, in the wallet's terms. A page
 * cannot tell the app's browser from the extension, so the words give both ways: the extension (0.4.2, checked in the
 * shipped one) keeps its testnet switch in Developer mode, which opens after seven taps on the version number at the
 * bottom of the wallet; the phone app has Settings, "Use testnet (developers)" (QoreX docs, testnet-features).
 */
export function qorexNetworkMismatch(message: string, then = "pay again. No money moved."): string | null {
  const m = /does not match the active network ([\w-]+)/i.exec(message);
  if (!m) return null;
  const active = NETWORK_NAMES[m[1] ?? ""] ?? m[1] ?? "another network";
  const wanted = NETWORK_NAMES[NETWORK.chainId] ?? NETWORK.chainId;
  const how =
    wanted === "testnet"
      ? "In the QoreX app, open Settings and turn on “Use testnet (developers)”; in the extension, tap the version number at the bottom 7 times and choose “Switch to testnet (diana)”."
      : `Switch QoreX to ${wanted}.`;
  return `QoreX is on QoreChain ${active}, and this page uses ${wanted}. ${how} Then ${then}`;
}

export function asFailure(e: unknown): PayFailure {
  if (e instanceof PayFailure) return e;
  if (e instanceof ChainError) return new PayFailure(e.message, e.moved, e.txHash);
  const msg = (e as Error).message;
  const network = qorexNetworkMismatch(msg);
  if (network) return new PayFailure(network, "no");
  // QoreX takes one request per site at a time. An earlier one may still be paid if it is approved, so this says
  // only that this attempt sent nothing.
  if (/already waiting for your answer/i.test(msg))
    return new PayFailure(
      "QoreX still has an earlier request from this page. Open QoreX and answer it first (reject it if you did not mean it), then pay again. This attempt sent nothing.",
      "no",
    );
  // QoreX's own text for a locked wallet (its error table: "wallet locked" is "QoreX: wallet is locked").
  if (/wallet is locked/i.test(msg))
    return new PayFailure("QoreX is locked. Open QoreX and unlock it, then pay again. No money moved.", "no");
  if (/reject|denied|cancel/i.test(msg)) return new PayFailure("You cancelled in the wallet. No money moved.", "no");
  return new PayFailure(msg.startsWith("QoreX") ? msg : PAY_UNKNOWN_TEXT, "unknown");
}

export function qorex(): QorexNativeProvider | undefined {
  const q = getQorexNative();
  return q && q.capabilities.includes("signAndBroadcast") ? q : undefined;
}

/** What a review screen shows before anything is signed: the network fee, why paying this way is not possible (if so), the swap. */
export interface PayReview {
  fee: bigint | null;
  problem: string | null;
  /** Set when the wallet is short of dollars the page asks for and QOR could cover them: the screen offers the swap. */
  swapHint?: boolean;
  /** The swap that will be signed, for the "swap" method; its `buy` is 0 when the wallet already holds enough. */
  swap?: SwapPlan | null;
}

/**
 * fUSD the escrow paid out arrives as its ERC-20 (a release to a seller, a refund to a buyer). When the wallet's fUSD
 * coin alone does not cover a payment but the ERC-20 makes up the difference, the payment's transaction first turns
 * that difference back into the coin (MsgConvertERC20), so nothing has to be moved by hand first.
 */
async function stableTopUp(
  address: string,
  p: Pick<PreparedPayment, "denom" | "units">,
): Promise<{
  have: bigint;
  erc20: bigint;
  convert: EncodedMsg | null;
}> {
  const have = await balanceOf(address, p.denom.denom);
  if (p.denom.denom !== DENOMS.fUSD.denom || have >= p.units) return { have, erc20: 0n, convert: null };
  const erc20 = await stableErc20Of(address).catch(() => 0n);
  const short = p.units - have;
  return {
    have,
    erc20,
    convert: erc20 >= short ? msgConvertErc20(address, CONTRACTS.stableToken, short) : null,
  };
}

/** What the Mizuhiki wallet would pay: balance check and the simulated network fee. */
export async function reviewMizuhiki(
  account: Account,
  to: string,
  p: PreparedPayment,
  /** Into the shop escrow: the fee is estimated on a deposit, which costs more than a transfer. */
  escrow = false,
): Promise<PayReview> {
  const [top, qor] = await Promise.all([
    stableTopUp(account.owner.address, p),
    balanceOf(account.owner.address, "uqor"),
  ]);
  const balance = top.have + (top.convert ? top.erc20 : 0n);
  // Check the balance before simulating: a transfer larger than the balance fails simulation with a
  // generic "insufficient funds" that would otherwise read as a fee problem.
  if (balance < p.units)
    return {
      fee: null,
      problem: `Your Mizuhiki wallet has ${fromBaseUnits(top.have + top.erc20, p.denom.decimals)} ${p.token}. Add funds or pay another way. Nothing was sent.`,
      swapHint: p.denom.denom === DENOMS.fUSD.denom && qor > 0n,
    };
  const sample = escrow
    ? () => sampleEscrowTerms(account.owner.address, to, p.token, p.units, BigInt(Math.floor(Date.now() / 1000)))
    : undefined;
  const { fee } = await estimateTx(
    account.owner,
    [...(top.convert ? [top.convert] : []), ...payMessages(account.owner.address, to, p, null, sample)],
    p.memo,
  );
  const needQor = p.denom.denom === "uqor" ? p.units + fee : fee;
  if (qor < needQor)
    return {
      fee,
      problem:
        p.denom.denom === "uqor"
          ? `Your Mizuhiki wallet has ${fromBaseUnits(qor, 6)} QOR, not enough for this amount plus the ${fromBaseUnits(fee, 6)} QOR network fee. Nothing was sent.`
          : `Your Mizuhiki wallet needs ${fromBaseUnits(fee, 6)} test QOR for the network fee. Nothing was sent.`,
    };
  return { fee, problem: null };
}

/**
 * What paying with QOR would do, for the review screen: the swap quoted by the chain, the most it may cost, the network
 * fee of the whole transaction (simulated, nothing sent) and whether the wallet's QOR covers that most.
 */
export async function reviewSwap(account: Account, to: string, p: PreparedPayment): Promise<PayReview> {
  if (p.denom.denom !== DENOMS.fUSD.denom)
    return { fee: null, problem: "Swapping is for payments in dollars (fUSD). Nothing was sent.", swap: null };
  try {
    const plan = await planSwapPay({ payer: account.owner.address, to, due: p.units });
    const [{ fee }, qor] = await Promise.all([
      estimateTx(account.owner, plan.messages, p.memo),
      balanceOf(account.owner.address, DENOMS.QOR.denom),
    ]);
    const need = plan.maxIn + fee;
    if (qor < need)
      return {
        fee,
        swap: plan,
        problem:
          plan.buy === 0n
            ? `Your Mizuhiki wallet has ${fromBaseUnits(qor, 6)} QOR, not enough for the ${fromBaseUnits(fee, 6)} QOR network fee. Nothing was sent.`
            : `Your Mizuhiki wallet has ${fromBaseUnits(qor, 6)} QOR. This payment needs up to ${fromBaseUnits(need, 6)} QOR: the swap's limit of ${fromBaseUnits(plan.maxIn, 6)} plus the ${fromBaseUnits(fee, 6)} QOR network fee. Nothing was sent.`,
      };
    return { fee, swap: plan, problem: null };
  } catch (e) {
    if (e instanceof ChainError) return { fee: null, swap: null, problem: e.message };
    throw e;
  }
}

/** The price moved while the review was open: carries the new review, so the screen can show it. */
export class PriceMoved extends PayFailure {
  readonly review: PayReview;
  constructor(review: PayReview, message: string) {
    super(message, "no");
    this.review = review;
  }
}

/**
 * Right before signing: ask the chain again. The person agreed to at most `shown.maxIn`; if the swap now needs more
 * than that, nothing is sent and the new numbers go back to the review. A lower price signs the lower limit.
 */
export function notWorse(fresh: PayReview, shown: SwapPlan): SwapPlan {
  if (fresh.problem || !fresh.swap)
    throw new PayFailure(fresh.problem ?? "The swap could not be checked. Nothing was sent.", "no");
  // The payment itself must be the one reviewed: the same amount due, through the same pool.
  if (fresh.swap.due !== shown.due || fresh.swap.poolId !== shown.poolId)
    throw new PriceMoved(
      fresh,
      "The payment changed while you were reviewing. Nothing was sent. Check it and pay again.",
    );
  if (fresh.swap.maxIn > shown.maxIn)
    throw new PriceMoved(
      fresh,
      `The swap price moved while you were reviewing: the most it can now cost is ${fromBaseUnits(fresh.swap.maxIn, 6)} QOR, above the ${fromBaseUnits(shown.maxIn, 6)} QOR you were shown. Nothing was sent. Check the new numbers and pay again.`,
    );
  return fresh.swap;
}
export async function confirmSwap(
  account: Account,
  to: string,
  p: PreparedPayment,
  shown: SwapPlan,
): Promise<SwapPlan> {
  return notWorse(await reviewSwap(account, to, p), shown);
}

// ---- Keplr and Leap, through the wallet adapter ---------------------------------------------------------------------

/** A connected wallet account that can pay: the wallet, its classical key, and the post-quantum key from the recovery code. */
export interface ExtLink {
  id: ExtWalletId;
  wallet: ExtWallet;
  session: ExtSession;
  key: ExtPqKey;
}

/** The extension in this browser, if there is one (`window.keplr`, `window.leap`). */
export function extProvider(id: ExtWalletId): ExtWallet | undefined {
  if (typeof window === "undefined") return undefined;
  const w = (window as unknown as Record<ExtWalletId, ExtWallet | undefined>)[id];
  return w && typeof w.signDirect === "function" && typeof w.enable === "function" ? w : undefined;
}

/**
 * What paying from the wallet account would do: dollars are bought with QOR only for what the account lacks (the same
 * swap as the Mizuhiki wallet), a QOR payment is sent as it is. The network fee is the fixed one the wallet signs.
 */
export async function reviewExt(
  link: ExtLink,
  to: string,
  p: PreparedPayment,
  /** Into the shop escrow: the wallet is asked for the gas a deposit needs (extGasFor), so the fee shown is that. */
  escrow = false,
): Promise<PayReview> {
  const fee = extFee(
    escrow
      ? extGasFor(
          payMessages(link.session.address, to, p, null, () =>
            sampleEscrowTerms(link.session.address, to, p.token, p.units, BigInt(Math.floor(Date.now() / 1000))),
          ),
        )
      : undefined,
  );
  const who = EXT_NAMES[link.id];
  const qor = await balanceOf(link.session.address, DENOMS.QOR.denom);
  if (p.denom.denom === DENOMS.QOR.denom) {
    const need = p.units + fee;
    return qor < need
      ? {
          fee,
          swap: null,
          problem: `Your ${who} account has ${fromBaseUnits(qor, 6)} QOR, not enough for ${fromBaseUnits(p.units, 6)} QOR plus the ${fromBaseUnits(fee, 6)} QOR network fee. Nothing was sent.`,
        }
      : { fee, swap: null, problem: null };
  }
  if (p.denom.denom !== DENOMS.fUSD.denom)
    return { fee: null, swap: null, problem: "That token cannot be paid from here. Nothing was sent." };
  try {
    const plan = await planSwapPay({ payer: link.session.address, to, due: p.units });
    const need = plan.maxIn + fee;
    if (qor < need)
      return {
        fee,
        swap: plan,
        problem:
          plan.buy === 0n
            ? `Your ${who} account has ${fromBaseUnits(qor, 6)} QOR, not enough for the ${fromBaseUnits(fee, 6)} QOR network fee. Nothing was sent.`
            : `Your ${who} account has ${fromBaseUnits(qor, 6)} QOR. This payment needs up to ${fromBaseUnits(need, 6)} QOR: the swap's limit of ${fromBaseUnits(plan.maxIn, 6)} plus the ${fromBaseUnits(fee, 6)} QOR network fee. Nothing was sent.`,
      };
    return { fee, swap: plan, problem: null };
  } catch (e) {
    if (e instanceof ChainError) return { fee: null, swap: null, problem: e.message };
    throw e;
  }
}

/** Right before the wallet is asked: the price again; a payment that now costs more than was shown stops here. */
export async function confirmExt(
  link: ExtLink,
  to: string,
  p: PreparedPayment,
  shown: SwapPlan | null,
): Promise<SwapPlan | null> {
  const fresh = await reviewExt(link, to, p);
  if (!shown) {
    if (fresh.problem) throw new PayFailure(fresh.problem, "no");
    return fresh.swap?.buy ? fresh.swap : null;
  }
  return notWorse(fresh, shown);
}

export interface PaidResult {
  txHash: string;
  height: string;
  from: string;
  fee: string | null;
  noteDelivered: boolean | null;
  /** What the pool actually did for a swap-and-pay, read from the committed transaction (base units). */
  swapped?: { qor: string; fusd: string } | null;
  /** Paid to a one-time escrow deposit address (W8.1): the terms it was computed from, for the order to name. */
  escrowTerms?: EscrowTerms;
}

const swappedOf = (tx: Parameters<typeof swapFillOf>[0], from: string): { qor: string; fusd: string } | null => {
  const fill = swapFillOf(tx, from);
  return fill ? { qor: fill.amountIn.toString(), fusd: fill.amountOut.toString() } : null;
};

async function afterPaid(args: {
  owner: string;
  ownerName: string;
  p: PreparedPayment;
  txHash: string;
  onStage: (s: PayStage) => void;
}): Promise<boolean | null> {
  if (!args.p.note) return null;
  args.onStage("note");
  const n = args.p.note;
  try {
    await deliverNote(args.owner, args.p.ref, n.envelope, n.hash);
    return true;
  } catch {
    await rememberNote({
      owner: args.owner,
      ownerName: args.ownerName,
      ref: args.p.ref,
      hash: n.hash,
      envelope: toBase64Url(n.envelope),
      txHash: args.txHash,
      at: new Date().toISOString(),
    });
    return false;
  }
}

/** Terms for a payment into the shop escrow, made once the paying address is known (it is the refund address). */
export type EscrowTermsFor = (payer: string) => EscrowTerms;

/**
 * The messages that pay `p`: a transfer straight to `owner`, or, with `escrow`, the coins into the shop escrow and its
 * deposit call under those terms (ARCHITECTURE 8s, W7.4). With a planned swap, the swap comes first and replaces
 * nothing but the plain transfer at its end.
 */
export function payMessages(
  payer: string,
  owner: string,
  p: Pick<PreparedPayment, "denom" | "units">,
  swap: SwapPlan | null | undefined,
  escrow: EscrowTermsFor | undefined,
): EncodedMsg[] {
  const pay = escrow ? escrowPayMessages(payer, escrow(payer)) : [msgSend(payer, owner, p.denom.denom, p.units)];
  if (!swap) return pay;
  return [...swap.messages.slice(0, -1), ...pay];
}

export async function payWithMizuhiki(args: {
  account: Account;
  owner: string;
  ownerName: string;
  p: PreparedPayment;
  /** Pay with QOR: the swap and the payment, as planned and shown (confirmSwap). Left out, only the payment is sent. */
  swap?: SwapPlan | null;
  /** Pay into the shop escrow under these terms instead of straight to the seller. */
  escrow?: EscrowTermsFor;
  onStage: (s: PayStage, txHash?: string) => void;
}): Promise<PaidResult> {
  try {
    args.onStage("signing");
    // fUSD the escrow paid out to this wallet (its ERC-20) makes up a shortfall in the same transaction.
    const top = args.swap ? null : await stableTopUp(args.account.owner.address, args.p);
    const r = await sendTx(
      args.account.owner,
      [
        ...(top?.convert ? [top.convert] : []),
        ...payMessages(args.account.owner.address, args.owner, args.p, args.swap, args.escrow),
      ],
      args.p.memo,
      {
        onStage: (st, h) => {
          if (st === "submitted") args.onStage("submitted", h);
          if (st === "confirmed") args.onStage("confirmed", h);
        },
      },
    );
    const noteDelivered = await afterPaid({
      owner: args.owner,
      ownerName: args.ownerName,
      p: args.p,
      txHash: r.txHash,
      onStage: args.onStage,
    });
    return {
      txHash: r.txHash,
      height: r.height.toString(),
      from: args.account.owner.address,
      fee: r.fee.toString(),
      noteDelivered,
      swapped: args.swap && args.swap.buy > 0n ? swappedOf(r.tx, args.account.owner.address) : null,
    };
  } catch (e) {
    throw asFailure(e);
  }
}

/** The Cosmos SDK's code for a transfer larger than the account holds. */
const INSUFFICIENT_FUNDS = 5;
/** QoreX's own fee for a payment: 400,000 gas at its price came to 0.04-0.06 QOR on testnet; 0.1 leaves room. */
const QOREX_FEE_ROOM = 100_000n;
/**
 * The first payment from a QoreX account is preceded by a transaction of QoreX's own that registers the account's
 * post-quantum key (the QoreX wallet's source: "the first hybrid transaction of an account is preceded by its key
 * registration"). It is paid from the account like any transaction; 0.09 QOR was charged for it on testnet.
 */
const QOREX_REGISTRATION_ROOM = 100_000n;

/**
 * Why a QoreX account cannot make this payment, in plain words, or null when it can. `registered` is whether its
 * post-quantum key is already on QoreChain: when it is not, QoreX registers it first and that costs a fee too.
 * A balance that is unknown (null) is never a reason to refuse: QoreX and the chain still refuse what cannot be paid.
 */
export function qorexShortfall(
  have: { qor: bigint | null; held: bigint | null; registered: boolean | null },
  p: Pick<PreparedPayment, "denom" | "token" | "total" | "units">,
): string | null {
  const { qor, held } = have;
  if (qor === null || held === null) return null;
  const registering = have.registered === false;
  const fees = QOREX_FEE_ROOM + (registering ? QOREX_REGISTRATION_ROOM : 0n);
  const needQor = fees + (p.denom.denom === DENOMS.QOR.denom ? p.units : 0n);
  if (p.denom.denom !== DENOMS.QOR.denom && held < p.units)
    return `Your QoreX account holds ${fromBaseUnits(held, p.denom.decimals)} ${p.token}, less than the ${p.total} ${p.token} to pay. Nothing was sent.`;
  if (qor >= needQor) return null;
  const feeWords = registering
    ? `about ${fromBaseUnits(fees, 6)} QOR for the network fees (this account's first payment also pays QoreX's one-time key registration)`
    : `about ${fromBaseUnits(fees, 6)} QOR for the network fee`;
  return p.denom.denom === DENOMS.QOR.denom
    ? `Your QoreX account holds ${fromBaseUnits(qor, 6)} QOR. This payment needs ${p.total} QOR plus ${feeWords}. Nothing was sent.`
    : `Your QoreX account needs ${feeWords} and holds ${fromBaseUnits(qor, 6)} QOR. Nothing was sent.`;
}

/** Why a QoreX account cannot make this payment, in plain words, or null when it can. */
export async function qorexRoom(address: string, p: PreparedPayment): Promise<string | null> {
  const qor = await balanceOf(address, DENOMS.QOR.denom).catch(() => null);
  const held = p.denom.denom === DENOMS.QOR.denom ? qor : await balanceOf(address, p.denom.denom).catch(() => null);
  const key = await pqKeyOnChain(address).catch(() => null);
  return qorexShortfall({ qor, held, registered: key ? key.registered : null }, p);
}

export async function payWithQorex(args: {
  owner: string;
  ownerName: string;
  p: PreparedPayment;
  /** Pay into the shop escrow under these terms instead of straight to the seller. */
  escrow?: EscrowTermsFor;
  /**
   * Pay into the shop escrow through the order's one-time deposit address (W8.1): QoreX signs no cross-VM call, but a
   * plain send of QOR, and the address puts it into the escrow entry these terms describe (or back to the buyer).
   */
  escrowViaAddress?: EscrowTermsFor;
  /** Announce the one-time address to our server before paying it, so its keeper watches it (required with it). */
  announceAddress?: (terms: EscrowTerms) => Promise<void>;
  onStage: (s: PayStage, txHash?: string) => void;
}): Promise<PaidResult> {
  const q = qorex();
  if (!q) throw new PayFailure("QoreX was not found in this browser. No money moved.", "no");
  let txHash: string | undefined;
  try {
    await q.enable(NETWORK.chainId);
    const key = await q.getKey(NETWORK.chainId);
    // QoreX lets a person approve more than they hold, and the chain then refuses it and keeps the fee. Check the
    // balance first, so nothing is sent that cannot succeed.
    const room = await qorexRoom(key.bech32Address, args.p);
    if (room) throw new PayFailure(room, "no");
    const terms = args.escrowViaAddress?.(key.bech32Address);
    if (terms) {
      if (!args.announceAddress)
        throw new PayFailure("This payment's escrow address was not set up. No money moved.", "no");
      // Nothing is sent to an address our keeper is not watching: a closed tab must never leave money there.
      await args.announceAddress(terms).catch(() => {
        throw new PayFailure("Mizuhiki could not set up this order's escrow address just now. No money moved.", "no");
      });
    }
    const messages = terms
      ? depositAddressMessages(key.bech32Address, terms)
      : payMessages(key.bech32Address, args.owner, args.p, null, args.escrow);
    args.onStage("signing");
    const r = await q.signAndBroadcast({
      chainId: NETWORK.chainId,
      messages,
      memo: args.p.memo,
    });
    txHash = r.txHash;
    args.onStage("submitted", r.txHash);
    if (r.code !== 0)
      throw new PayFailure(
        r.code === INSUFFICIENT_FUNDS
          ? "QoreChain refused the payment: the QoreX account did not hold enough. Only the network fee was spent."
          : "The payment reached the network but failed. Only the network fee was spent.",
        "yes",
        r.txHash,
      );
    // Source of truth: read the committed transaction back from chain.
    const tx = await getTx(r.txHash);
    if (!tx || tx.code !== 0)
      throw new PayFailure(
        "The payment could not be confirmed on chain yet. Check the transaction before paying again.",
        "unknown",
        r.txHash,
      );
    args.onStage("confirmed", r.txHash);
    const noteDelivered = await afterPaid({
      owner: args.owner,
      ownerName: args.ownerName,
      p: args.p,
      txHash: r.txHash,
      onStage: args.onStage,
    });
    return {
      txHash: r.txHash,
      height: tx.height,
      from: key.bech32Address,
      fee: null,
      noteDelivered,
      ...(terms ? { escrowTerms: terms } : {}),
    };
  } catch (e) {
    const f = asFailure(e);
    throw txHash && !f.txHash ? new PayFailure(f.message, f.moved === "no" ? "unknown" : f.moved, txHash) : f;
  }
}

/** Pay from a Keplr or Leap account: the wallet signs the classical half, this page the post-quantum half (the adapter). */
export async function payWithExt(args: {
  link: ExtLink;
  owner: string;
  ownerName: string;
  p: PreparedPayment;
  /** The swap as reviewed and confirmed; left out, only the payment is sent. */
  swap?: SwapPlan | null;
  /** Pay into the shop escrow under these terms instead of straight to the seller. */
  escrow?: EscrowTermsFor;
  onStage: (s: PayStage, txHash?: string) => void;
}): Promise<PaidResult> {
  const { link, p } = args;
  try {
    const messages = payMessages(link.session.address, args.owner, p, args.swap, args.escrow);
    const r = await sendViaWallet(link.wallet, link.session, link.key, messages, p.memo, {
      onStage: (st, h) => {
        if (st === "signing") args.onStage("signing");
        if (st === "submitted") args.onStage("submitted", h);
        if (st === "confirmed") args.onStage("confirmed", h);
      },
    });
    const noteDelivered = await afterPaid({
      owner: args.owner,
      ownerName: args.ownerName,
      p,
      txHash: r.txHash,
      onStage: args.onStage,
    });
    return {
      txHash: r.txHash,
      height: r.height.toString(),
      from: link.session.address,
      fee: r.fee.toString(),
      noteDelivered,
      swapped: args.swap && args.swap.buy > 0n ? swappedOf(r.tx, link.session.address) : null,
    };
  } catch (e) {
    throw asFailure(e);
  }
}

/** Manual payment: deliver the note now, then the screen waits for the payment with this reference. */
export async function startManual(args: { owner: string; ownerName: string; p: PreparedPayment }): Promise<void> {
  if (!args.p.note) return;
  const n = args.p.note;
  try {
    await deliverNote(args.owner, args.p.ref, n.envelope, n.hash);
  } catch {
    await rememberNote({
      owner: args.owner,
      ownerName: args.ownerName,
      ref: args.p.ref,
      hash: n.hash,
      envelope: toBase64Url(n.envelope),
      at: new Date().toISOString(),
    });
  }
}

export interface SeenPayment {
  txHash: string;
  from: string;
  height: string;
  denom: string;
  amount: string;
}

/** Every payment QoreChain has carried to `owner` with this reference (newest first, as the indexer read them). */
export async function findPayments(owner: string, ref: string): Promise<SeenPayment[]> {
  return (await api.get<{ payments: SeenPayment[] }>(`/pay/${owner}/${ref}`)).payments;
}

/** What a person paying by hand has sent so far, judged from the chain, never from the reference alone. */
export type ManualState =
  | { s: "none" }
  | { s: "paid"; last: SeenPayment; received: bigint }
  | { s: "short"; received: bigint; missing: bigint }
  | { s: "wrong"; denoms: string[] };

/**
 * Only payments that arrived after the person started waiting count (`before` holds the transactions already seen
 * then, so an earlier part-payment or another try on the same reference is not counted twice). They must be in the
 * coin asked for and add up to at least the amount; anything else is said as it is, so the payer and the owner are
 * never told different stories.
 */
export function judgeManual(seen: SeenPayment[], before: ReadonlySet<string>, p: PreparedPayment): ManualState {
  const fresh = seen.filter((x) => !before.has(x.txHash));
  if (!fresh.length) return { s: "none" };
  const right = fresh.filter((x) => x.denom === p.denom.denom);
  const received = right.reduce((n, x) => n + BigInt(x.amount), 0n);
  if (!right.length) return { s: "wrong", denoms: [...new Set(fresh.map((x) => x.denom))] };
  if (received < p.units) return { s: "short", received, missing: p.units - received };
  const last = right.reduce((a, b) => (BigInt(b.height) > BigInt(a.height) ? b : a));
  return { s: "paid", last, received };
}

export { fromBase64Url };
