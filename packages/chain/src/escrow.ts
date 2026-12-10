/**
 * The shop escrow on QoreChain (ARCHITECTURE 8s, W7.4; contracts/src/ShopEscrow.sol): building a payment into it,
 * reading a deposit and an entry back on both public nodes, and its four actions. The rules for which terms honour a
 * seller's offer live in @mizuhiki/core (escrow.ts), shared by every party.
 *
 * A payment into the escrow is one native transaction signed by the payer: the coins move to the contract (a bank
 * send of QOR, or MsgConvertCoin of fUSD with the contract as receiver; both checked on testnet, 2026-12-08), and the
 * next message calls `deposit`, which counts only what has arrived and is not held for anyone else.
 */
import { BinaryWriter } from "cosmjs-types/binary";
import { Coin } from "cosmjs-types/cosmos/base/v1beta1/coin";
import { MsgSend } from "cosmjs-types/cosmos/bank/v1beta1/tx";
import { TxBody, TxRaw } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  concatHex,
  getAddress,
  hexToBigInt,
  keccak256,
  toBytes,
  type Address,
  type Hex,
} from "viem";
import { addressFromBytes, parseAddress } from "@qorechain/qoresign";
import { escrowDepositAddressesAbi, shopEscrowAbi } from "./abi";
import { depositProxyBytecode } from "./bytecode";
import { DENOMS } from "./config";
import { CROSSVM_CALL_TYPE_URL, decodeCrossVmCall } from "./crossvmCodec";
import { CONTRACTS } from "./deployment";
import { ChainError } from "./errors";
import { Action, bytes32Text, publicClient } from "./evm";
import { bitsOf, committedTx, mapSlot, plusSlot, snapshot, type ReadOpts } from "./nodes";
import { sendTx, type EncodedMsg } from "./native";
import { sendSigned, submitCall, type Owner, type Submitted } from "./submit";
import { crossVmCallMsg } from "./xvm";

export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as Address;
export const MSG_CONVERT_COIN = "/cosmos.evm.erc20.v1.MsgConvertCoin";
export const MSG_CONVERT_ERC20 = "/cosmos.evm.erc20.v1.MsgConvertERC20";
const MSG_SEND = "/cosmos.bank.v1beta1.MsgSend";

/** The deposit's terms, exactly as ShopEscrow.Terms (field order and types). */
export interface EscrowTerms {
  orderRef: Hex;
  seller: Address;
  deliverer: Address;
  token: Address;
  amount: bigint;
  deliverBy: bigint;
  refundSeconds: bigint;
  refundTo: Address;
  buyerSecretHash: Hex;
  salt: Hex;
}

const TERMS_TUPLE = {
  type: "tuple",
  components: [
    { name: "orderRef", type: "bytes32" },
    { name: "seller", type: "address" },
    { name: "deliverer", type: "address" },
    { name: "token", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "deliverBy", type: "uint64" },
    { name: "refundSeconds", type: "uint64" },
    { name: "refundTo", type: "address" },
    { name: "buyerSecretHash", type: "bytes32" },
    { name: "salt", type: "bytes32" },
  ],
} as const;

/** The entry's id: ShopEscrow.idOf, keccak256(abi.encode(terms)). */
export const escrowIdOf = (t: EscrowTerms): Hex => keccak256(encodeAbiParameters([TERMS_TUPLE], [t]));

// ---- one-time deposit addresses (ARCHITECTURE 8s, W8.1) -------------------------------------------------------------

/**
 * The address a buyer pays `t` to with a plain send, when their wallet signs no cross-VM call (QoreX): computed here
 * from the proxy's code and the terms (CREATE2 by EscrowDepositAddresses, salt = the escrow id), never asked of a
 * server or one node. Whatever arrives there can go only into the entry `t` describes or back to `t.refundTo`.
 */
export function escrowDepositAddress(t: EscrowTerms): Address {
  const init = concatHex([
    depositProxyBytecode,
    encodeAbiParameters([{ type: "address" }, TERMS_TUPLE], [CONTRACTS.escrowAddresses, t]),
  ]);
  const h = keccak256(concatHex(["0xff", CONTRACTS.escrowAddresses, escrowIdOf(t), keccak256(init)]));
  return getAddress(`0x${h.slice(-40)}`);
}

/** Terms as JSON carries them (numbers as decimal strings), back as the contract's tuple. */
export function escrowTermsFromJson(t: unknown): EscrowTerms {
  const x = t as Record<string, string>;
  return {
    orderRef: x.orderRef as Hex,
    seller: x.seller as Address,
    deliverer: x.deliverer as Address,
    token: x.token as Address,
    amount: BigInt(x.amount ?? "0"),
    deliverBy: BigInt(x.deliverBy ?? "0"),
    refundSeconds: BigInt(x.refundSeconds ?? "0"),
    refundTo: x.refundTo as Address,
    buyerSecretHash: x.buyerSecretHash as Hex,
    salt: x.salt as Hex,
  };
}

/** The same terms as JSON (numbers as decimal strings), for sending to our API. */
export function escrowTermsToJson(t: EscrowTerms): Record<string, string> {
  return {
    orderRef: t.orderRef,
    seller: t.seller,
    deliverer: t.deliverer,
    token: t.token,
    amount: t.amount.toString(),
    deliverBy: t.deliverBy.toString(),
    refundSeconds: t.refundSeconds.toString(),
    refundTo: t.refundTo,
    buyerSecretHash: t.buyerSecretHash,
    salt: t.salt,
  };
}

/** The buyer's payment to a deposit address: one plain send of the order's QOR, with the order's memo. QOR only. */
export function depositAddressMessages(payer: string, t: EscrowTerms): EncodedMsg[] {
  if (tokenOfEscrow(t.token) !== "QOR")
    throw new ChainError("REFUSED", "A deposit address takes QOR only. Nothing was sent.");
  return [
    {
      typeUrl: MSG_SEND,
      value: MsgSend.encode({
        fromAddress: payer,
        toAddress: qorOf(escrowDepositAddress(t)),
        amount: [{ denom: DENOMS.QOR.denom, amount: t.amount.toString() }],
      }).finish(),
    },
  ];
}

/**
 * Open a deposit address: the proxy created there deposits what arrived into the escrow, or returns it to the buyer.
 * It needs nobody's key, so it goes through the relay without a session (relay.ts ANONYMOUS_CALLS); a `sender` with
 * funds of its own sends it instead. Returns the transaction hash.
 */
export async function openDepositAddress(t: EscrowTerms, sender?: Owner): Promise<string> {
  const args = {
    address: CONTRACTS.escrowAddresses,
    abi: escrowDepositAddressesAbi,
    functionName: "open",
    args: [t],
  } as const;
  if (sender) return (await submitCall(sender, args)).txHash;
  const { relaySubmit } = await import("./relay");
  return (await relaySubmit(null, { to: CONTRACTS.escrowAddresses, data: encodeFunctionData(args) })).txHash;
}

/** The order reference as the escrow holds it: keccak256 of the payment memo's order part. */
export const escrowOrderRef = (ref: string): Hex => keccak256(toBytes(`mzk:ord:${ref}`));

/** A buyer's refund secret and its hash (ShopEscrow.claimRefund checks keccak256(abi.encode(secret))). */
export const secretHashOf = (secret: Hex): Hex => keccak256(encodeAbiParameters([{ type: "bytes32" }], [secret]));

export const escrowToken = (token: "QOR" | "fUSD"): Address => (token === "QOR" ? ZERO_ADDRESS : CONTRACTS.stableToken);
export const tokenOfEscrow = (a: Address): "QOR" | "fUSD" | null =>
  a.toLowerCase() === ZERO_ADDRESS ? "QOR" : a.toLowerCase() === CONTRACTS.stableToken.toLowerCase() ? "fUSD" : null;

/** EVM form of a qor1… or 0x… address, checksummed. */
export const evmAddressOf = (address: string): Address => getAddress(parseAddress(address).hex);
/** qor1… form of an EVM address. */
export const qorOf = (evm: Address): string => addressFromBytes(toBytes(evm)).bech32;

/** fUSD bank coin to its ERC-20 form, credited to `receiver` (an EVM address). */
export function msgConvertCoin(sender: string, denom: string, amount: bigint, receiver: Address): EncodedMsg {
  const coin = Coin.encode({ denom, amount: amount.toString() }).finish();
  const w = new BinaryWriter();
  w.uint32(10).bytes(coin);
  w.uint32(18).string(receiver);
  w.uint32(26).string(sender);
  return { typeUrl: MSG_CONVERT_COIN, value: w.finish() };
}

/**
 * fUSD's ERC-20 form back to the bank coin, for the account `sender` (qor1…). Field order from the node's
 * cosmos.evm.erc20.v1.MsgConvertERC20: contract_address, amount, receiver, sender; the sender in qor1 form
 * (docs.qorechain.io, developer-guide/evm-development.md, "Converting between the two forms").
 */
export function msgConvertErc20(sender: string, contract: Address, amount: bigint): EncodedMsg {
  const w = new BinaryWriter();
  w.uint32(10).string(contract);
  w.uint32(18).string(amount.toString());
  w.uint32(26).string(sender);
  w.uint32(34).string(sender);
  return { typeUrl: MSG_CONVERT_ERC20, value: w.finish() };
}

/** The two messages that pay into the escrow: the coins to the contract, then the deposit. Same transaction. */
export function escrowPayMessages(payer: string, terms: EscrowTerms): EncodedMsg[] {
  const token = tokenOfEscrow(terms.token);
  if (!token) throw new ChainError("REFUSED", "The escrow holds only QOR and fUSD. Nothing was sent.");
  const escrow = CONTRACTS.shopEscrow;
  const move =
    token === "QOR"
      ? {
          typeUrl: MSG_SEND,
          value: MsgSend.encode({
            fromAddress: payer,
            toAddress: qorOf(escrow),
            amount: [{ denom: DENOMS.QOR.denom, amount: terms.amount.toString() }],
          }).finish(),
        }
      : msgConvertCoin(payer, DENOMS.fUSD.denom, terms.amount, escrow);
  const deposit = encodeFunctionData({ abi: shopEscrowAbi, functionName: "deposit", args: [terms] });
  return [move, crossVmCallMsg(payer, escrow, deposit)];
}

export interface DepositRead {
  txHash: string;
  height: bigint;
  time: Date;
  code: number;
  memo: string;
  /** The payer: the signer of the deposit call. */
  payer: string;
  terms: EscrowTerms;
  id: Hex;
  /**
   * "call": the buyer's transaction deposited itself. "address": a plain send to the terms' one-time deposit address
   * (W8.1); the entry exists once that address is opened (openDepositAddress).
   */
  via: "call" | "address";
}

/**
 * A payment into the escrow, read on both nodes: the transaction must hold the coins moving to the escrow (the right
 * token and at least the amount) and the deposit call, from the same account, and have succeeded (a failed deposit
 * fails the whole transaction). Null when the transaction is not a deposit into this escrow.
 */
export async function readDeposit(hash: string, viaAddress: readonly EscrowTerms[] = []): Promise<DepositRead | null> {
  const t = await committedTx(hash);
  if (!t) return null;
  const body = TxBody.decode(TxRaw.decode(t.bytes).bodyBytes);
  const escrow = CONTRACTS.shopEscrow.toLowerCase();
  let call: { payer: string; terms: EscrowTerms } | null = null;
  let moved: { payer: string; token: "QOR" | "fUSD"; amount: bigint } | null = null;
  let via: "call" | "address" = "call";
  for (const m of body.messages) {
    if (m.typeUrl === CROSSVM_CALL_TYPE_URL) {
      const c = decodeCrossVmCall(m.value);
      if (c.targetContract.toLowerCase() !== escrow || c.async || c.funds.length > 0) continue;
      try {
        const d = decodeFunctionData({ abi: shopEscrowAbi, data: `0x${Buffer.from(c.payload).toString("hex")}` });
        if (d.functionName === "deposit") call = { payer: c.sender, terms: d.args[0] };
      } catch {
        // not a call of this contract's
      }
    } else if (m.typeUrl === MSG_SEND) {
      const s = MsgSend.decode(m.value);
      const coin = s.amount.find((x) => x.denom === DENOMS.QOR.denom);
      if (s.toAddress === qorOf(CONTRACTS.shopEscrow) && coin)
        moved = { payer: s.fromAddress, token: "QOR", amount: BigInt(coin.amount) };
      // A plain send to a one-time deposit address (W8.1): the terms come from the caller and are checked by the
      // address they fix; the payer must be the account the terms refund to.
      else if (coin)
        for (const t of viaAddress)
          if (
            tokenOfEscrow(t.token) === "QOR" &&
            s.toAddress === qorOf(escrowDepositAddress(t)) &&
            evmAddressOf(s.fromAddress).toLowerCase() === t.refundTo.toLowerCase()
          ) {
            call = { payer: s.fromAddress, terms: t };
            moved = { payer: s.fromAddress, token: "QOR", amount: BigInt(coin.amount) };
            via = "address";
          }
    } else if (m.typeUrl === MSG_CONVERT_COIN) {
      const c = decodeConvertCoin(m.value);
      if (c.receiver.toLowerCase() === escrow && c.denom === DENOMS.fUSD.denom)
        moved = { payer: c.sender, token: "fUSD", amount: c.amount };
    }
  }
  if (!call || !moved) return null;
  if (moved.payer !== call.payer) return null;
  if (tokenOfEscrow(call.terms.token) !== moved.token || moved.amount < call.terms.amount) return null;
  return {
    txHash: t.hash,
    height: t.height,
    time: t.time,
    code: t.code,
    memo: body.memo,
    payer: call.payer,
    terms: call.terms,
    id: escrowIdOf(call.terms),
    via,
  };
}

function decodeConvertCoin(b: Uint8Array): { denom: string; amount: bigint; receiver: string; sender: string } {
  // Field 1: Coin (denom 1, amount 2); 2: receiver; 3: sender. Read with the generic protobuf reader.
  const out = { denom: "", amount: 0n, receiver: "", sender: "" };
  let i = 0;
  const varint = (): number => {
    let v = 0;
    let s = 0;
    for (;;) {
      const x = b[i++] ?? 0;
      v |= (x & 0x7f) << s;
      if ((x & 0x80) === 0) return v >>> 0;
      s += 7;
    }
  };
  const bytes = () => {
    const n = varint();
    const v = b.slice(i, i + n);
    i += n;
    return v;
  };
  while (i < b.length) {
    const tag = varint();
    const f = tag >>> 3;
    if ((tag & 7) !== 2) throw new Error("unexpected wire type in MsgConvertCoin");
    const v = bytes();
    if (f === 1) {
      const c = Coin.decode(v);
      out.denom = c.denom;
      out.amount = BigInt(c.amount || "0");
    } else if (f === 2) out.receiver = new TextDecoder().decode(v);
    else if (f === 3) out.sender = new TextDecoder().decode(v);
  }
  return out;
}

export type EscrowStatus = "none" | "held" | "delivered" | "refunded" | "released";
const STATUS: EscrowStatus[] = ["none", "held", "delivered", "refunded", "released"];

export interface EscrowEntry {
  status: EscrowStatus;
  seller: Address;
  deliverer: Address;
  token: Address;
  refundTo: Address;
  held: bigint;
  refunded: bigint;
  depositedAt: bigint;
  deliverBy: bigint;
  refundUntil: bigint;
  deliveredAt: bigint;
  orderRef: Hex;
  buyerSecretHash: Hex;
  deliveryHash: Hex;
  /** The block it was read at, and that block's time. */
  block: bigint;
  time: bigint;
}

/** ShopEscrow's storage: `_entries` is slot 1 (forge inspect ShopEscrow storageLayout; pinned by test/layout.test.ts). */
export const ESCROW_SLOTS = { nonceOf: 0n, entries: 1n, heldTotal: 2n } as const;

/** One entry, read on both nodes at one block (nodes.ts snapshot). */
/**
 * Whether `t`'s deposit address has been opened: its proxy's code is there, read on both nodes. Opened with no escrow
 * entry means the money went back to the buyer (too late, too little, or not QOR).
 */
export async function depositAddressOpened(t: EscrowTerms, opts: ReadOpts = {}): Promise<boolean> {
  const code = await (await snapshot(opts)).code(escrowDepositAddress(t));
  return code !== "0x" && code.length > 2;
}

export async function readEscrowEntry(id: Hex, opts: ReadOpts = {}): Promise<EscrowEntry> {
  const snap = await snapshot(opts);
  const base = mapSlot("bytes32", id, ESCROW_SLOTS.entries);
  const w = await Promise.all(
    Array.from({ length: 10 }, (_, i) => snap.storage(CONTRACTS.shopEscrow, plusSlot(base, BigInt(i)))),
  );
  const word = (i: number): Hex => w[i] ?? "0x";
  const addr = (i: number, offset = 0): Address =>
    getAddress(`0x${bitsOf(word(i), offset, 20).toString(16).padStart(40, "0")}`);
  const status = STATUS[Number(bitsOf(word(0), 0, 1))] ?? "none";
  return {
    status,
    seller: addr(0, 1),
    deliverer: addr(1),
    token: addr(2),
    refundTo: addr(3),
    held: hexToBigInt(word(4) === "0x" ? "0x0" : word(4)),
    refunded: hexToBigInt(word(5) === "0x" ? "0x0" : word(5)),
    depositedAt: bitsOf(word(6), 0, 8),
    deliverBy: bitsOf(word(6), 8, 8),
    refundUntil: bitsOf(word(6), 16, 8),
    deliveredAt: bitsOf(word(6), 24, 8),
    orderRef: word(7) === "0x" ? `0x${"0".repeat(64)}` : word(7),
    buyerSecretHash: word(8) === "0x" ? `0x${"0".repeat(64)}` : word(8),
    deliveryHash: word(9) === "0x" ? `0x${"0".repeat(64)}` : word(9),
    block: snap.height,
    time: snap.time,
  };
}

const escrow = { address: CONTRACTS.shopEscrow, abi: shopEscrowAbi } as const;

/** Record the delivery: signed by the seller or the order's delivery agent (`by`). */
export function recordEscrowDelivery(by: Owner, id: Hex, deliveryHash: Hex): Promise<Submitted> {
  return sendSigned(
    by,
    { ...escrow, functionName: "deliver", args: [id, by.evm, deliveryHash] },
    Action.escrowDeliver(id, deliveryHash),
  );
}

/** The seller gives back `amount` (all or part) before release. */
export function refundEscrow(seller: Owner, id: Hex, amount: bigint): Promise<Submitted> {
  return sendSigned(
    seller,
    { ...escrow, functionName: "refund", args: [id, seller.evm, amount] },
    Action.escrowRefund(id, amount),
  );
}

/** Pay the seller a delivered entry whose refund window is over. Needs no key: anyone may send it. */
export function releaseEscrow(sender: Owner, id: Hex): Promise<Submitted> {
  return submitCall(sender, { ...escrow, functionName: "release", args: [id] });
}

/** Undelivered past `deliverBy`: everything back to the buyer. Anyone may send it. */
export function refundUndelivered(sender: Owner, id: Hex): Promise<Submitted> {
  return submitCall(sender, { ...escrow, functionName: "refundUndelivered", args: [id] });
}

/** A guaranteed refund, with the secret the buyer's device kept. */
export function claimEscrowRefund(sender: Owner, id: Hex, secret: Hex): Promise<Submitted> {
  return submitCall(sender, { ...escrow, functionName: "claimRefund", args: [id, secret] });
}

/** A label for the escrow's reasons (bytes32 strings in its Refunded event). */
export const refundReason = (r: "guaranteed" | "undelivered" | "seller"): Hex => bytes32Text(r);

// ---- fUSD in its ERC-20 form ---------------------------------------------------------------------------------------

const ERC20_BALANCE = [
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ type: "uint256" }],
  },
] as const;

/**
 * fUSD the account holds in its ERC-20 form: what the escrow pays out (a release to a seller, a refund to a buyer)
 * arrives this way. It is moved back to the bank coin with MsgConvertERC20 (msgConvertErc20).
 */
export async function stableErc20Of(address: string): Promise<bigint> {
  return publicClient().readContract({
    address: CONTRACTS.stableToken,
    abi: ERC20_BALANCE,
    functionName: "balanceOf",
    args: [evmAddressOf(address)],
  });
}

/** Move `amount` of fUSD from the account's ERC-20 form back to its bank coin, in a transaction of its own. */
export async function moveStableToBank(owner: Owner, amount: bigint): Promise<string> {
  const r = await sendTx(owner, [msgConvertErc20(owner.address, CONTRACTS.stableToken, amount)], "mzk:wallet:fusd");
  return r.txHash;
}

/**
 * Terms shaped like a real deposit, for estimating a payment's network fee before the order exists: the contract
 * would accept them, so the simulation runs the same code a real deposit runs.
 */
export function sampleEscrowTerms(
  payer: string,
  seller: string,
  token: "QOR" | "fUSD",
  amount: bigint,
  now: bigint,
): EscrowTerms {
  return {
    orderRef: escrowOrderRef("AAAAAAAAAAAAAAAAAAAAAA"),
    seller: evmAddressOf(seller),
    deliverer: ZERO_ADDRESS,
    token: escrowToken(token),
    amount,
    deliverBy: now + 3n * 86_400n,
    refundSeconds: 0n,
    refundTo: evmAddressOf(payer),
    buyerSecretHash: `0x${"00".repeat(32)}`,
    salt: `0x${"00".repeat(32)}`,
  };
}
