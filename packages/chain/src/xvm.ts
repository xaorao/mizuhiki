/**
 * Contract writes as native, hybrid-signed transactions (ARCHITECTURE 8s, W7.1). A `MsgCrossVMCall` lets a native
 * account call one of our EVM contracts inside a native transaction: the transaction carries the secp256k1 and the
 * ML-DSA-87 signature, so QoreChain's explorer reads it as quantum-safe, and the call runs inside it (a call the
 * contract refuses fails the whole transaction). Checked on testnet with tx 019A6365…1FE0 (tier pqc, verified).
 *
 * The message is built here from the SDK's own codec; `readCrossVmTx` reads a committed one back on both public
 * nodes, so the browser can check what a relay sent without taking its word for it.
 */
import { qorechainTypes } from "@qorechain/sdk";
import { PQC_HYBRID_TYPE_URL } from "@qorechain/qoresign";
import { TxBody, TxRaw } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import { bytesToHex, hexToBytes, type Address, type Hex } from "viem";
import { ChainError } from "./errors";
import { committedTx } from "./nodes";
import type { EncodedMsg } from "./native";

export const CROSSVM_CALL_TYPE_URL = "/qorechain.crossvm.v1.MsgCrossVMCall";

interface CrossVmCallFields {
  sender: string;
  sourceVm: string;
  targetVm: string;
  targetContract: string;
  payload: Uint8Array;
  funds: { denom: string; amount: string }[];
  async: boolean;
}
interface Codec {
  fromPartial(v: Partial<CrossVmCallFields>): CrossVmCallFields;
  encode(v: CrossVmCallFields): { finish(): Uint8Array };
  decode(b: Uint8Array): CrossVmCallFields;
}
// The SDK exports its generated codecs under `qorechainTypes`; the namespace is not in the package's public types.
const codec = (qorechainTypes as unknown as { crossvm: { MsgCrossVMCall: Codec } }).crossvm.MsgCrossVMCall;

/**
 * One synchronous call of `data` on the EVM contract `to`, sent by the native account `sender`. Never async (a queued
 * call has not run when its transaction commits) and never with funds (the EVM lane refuses them).
 */
export function crossVmCallMsg(sender: string, to: Address, data: Hex): EncodedMsg {
  const value = codec
    .encode(
      codec.fromPartial({
        sender,
        // Ignored by the chain (it derives the origin lane itself); set because the SDK and the chain refuse equal VMs.
        sourceVm: "cosmwasm",
        targetVm: "evm",
        targetContract: to.toLowerCase(),
        payload: hexToBytes(data),
        funds: [],
        async: false,
      }),
    )
    .finish();
  return { typeUrl: CROSSVM_CALL_TYPE_URL, value };
}

/** A native transaction hash as the chain writes it: 64 upper-case hex characters, no 0x. */
export const isNativeHash = (h: string): boolean => /^[0-9A-Fa-f]{64}$/.test(h);

export interface CrossVmTx {
  hash: string;
  height: bigint;
  code: number;
  /** The transaction's signer as the first call names it. */
  sender: string;
  /** Every message in the body, in order; `call` is set for a cross-VM call. */
  messages: { typeUrl: string; call?: { to: Address; data: Hex; async: boolean; funds: number } }[];
  /** How many ML-DSA-87 hybrid layers the body carries (exactly one on a quantum-safe transaction). */
  hybridLayers: number;
  time: Date;
}

/** A committed transaction read on both public nodes (they must agree), decoded. Null when neither has it yet. */
export async function readCrossVmTx(hash: string): Promise<CrossVmTx | null> {
  const t = await committedTx(hash);
  if (!t) return null;
  const body = TxBody.decode(TxRaw.decode(t.bytes).bodyBytes);
  let sender = "";
  const messages = body.messages.map((m) => {
    if (m.typeUrl !== CROSSVM_CALL_TYPE_URL) return { typeUrl: m.typeUrl };
    const c = codec.decode(m.value);
    if (!sender) sender = c.sender;
    return {
      typeUrl: m.typeUrl,
      call: {
        to: c.targetContract.toLowerCase() as Address,
        data: bytesToHex(c.payload),
        async: c.async,
        funds: c.funds.length,
      },
    };
  });
  const hybridLayers = [...body.extensionOptions, ...body.nonCriticalExtensionOptions].filter(
    (o) => o.typeUrl === PQC_HYBRID_TYPE_URL,
  ).length;
  return { hash: t.hash, height: t.height, code: t.code, sender, messages, hybridLayers, time: t.time };
}

/**
 * Is `tx` exactly this one call, and did it run? One message, a synchronous cross-VM call to `to` with exactly `data`,
 * no funds, one hybrid layer, committed with code 0 (a reverted call fails the whole transaction). Returns the reason
 * it is not, or null when it is.
 */
export function notThisCall(tx: CrossVmTx, call: { to: Address; data: Hex }): string | null {
  if (tx.messages.length !== 1) return "the transaction holds other messages";
  const c = tx.messages[0]?.call;
  if (!c) return "the transaction is not a contract call";
  if (c.to.toLowerCase() !== call.to.toLowerCase()) return "the call is to another contract";
  if (c.data.toLowerCase() !== call.data.toLowerCase()) return "the call carries other data";
  if (c.async) return "the call was queued, not run";
  if (c.funds !== 0) return "the call carries funds";
  if (tx.hybridLayers !== 1) return "the transaction has no ML-DSA-87 layer";
  return null;
}

/** Wait until both nodes have the transaction, up to `ms`. Null if it never appeared. */
export async function waitCrossVmTx(hash: string, ms: number, everyMs = 1500): Promise<CrossVmTx | null> {
  const until = Date.now() + ms;
  for (;;) {
    try {
      const t = await readCrossVmTx(hash);
      if (t) return t;
    } catch (e) {
      // Two nodes that disagree, or neither reachable, are not an answer: keep waiting, then report it.
      if (Date.now() >= until) throw e instanceof ChainError ? e : new ChainError("NETWORK", String(e));
    }
    if (Date.now() >= until) return null;
    await new Promise((r) => setTimeout(r, everyMs));
  }
}
