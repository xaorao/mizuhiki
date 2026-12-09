/**
 * Native-lane transactions signed on this device: secp256k1 + ML-DSA-87 hybrid
 * (QoreSign), SIGN_MODE_DIRECT, simulated before signing, then confirmed by
 * polling the committed transaction. Adapted from the proven spike
 * (spikes/chain/lib.mjs, spec section 10).
 */
import { AuthInfo, Fee, SignerInfo, TxBody } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import { SignMode } from "cosmjs-types/cosmos/tx/signing/v1beta1/signing";
import { MsgSend } from "cosmjs-types/cosmos/bank/v1beta1/tx";
import { signHybrid, type ClassicalKey, type PqKeyPair, type SignBytesVersion } from "@qorechain/qoresign";
import {
  resolveSignBytesVersion,
  simulateTx,
  submitWithSignBytesFallback,
  broadcastTx,
} from "@qorechain/qoresign/network";
import { NETWORK, chainRest } from "./config";
import { ChainError, explainRefusal } from "./errors";
import { accountInfo, timedFetch, waitForTx, type RestOpts, type TxResponse } from "./rest";
import { noteWriteBlock } from "./nodes";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

export interface EncodedMsg {
  typeUrl: string;
  value: Uint8Array;
}

export interface Signer {
  address: string;
  classical: ClassicalKey;
  pq: PqKeyPair;
}

export interface SendResult {
  txHash: string;
  height: bigint;
  gasUsed: bigint;
  fee: bigint;
  tx: TxResponse;
}

function protoBytesField(field: number, bytes: Uint8Array): Uint8Array {
  const out = [(field << 3) | 2];
  let n = bytes.length;
  while (n > 127) {
    out.push((n & 127) | 128);
    n >>= 7;
  }
  out.push(n);
  return Uint8Array.from([...out, ...bytes]);
}

/**
 * The signer's public key as the chain expects it: an eth_secp256k1 key (coin 60, every Mizuhiki account) or a plain
 * secp256k1 key (coin 118, what QoreX and Keplr hold).
 */
function pubAny(key: Pick<ClassicalKey, "publicKey" | "type">) {
  return {
    typeUrl: key.type === "secp256k1" ? "/cosmos.crypto.secp256k1.PubKey" : "/cosmos.evm.crypto.v1.ethsecp256k1.PubKey",
    value: protoBytesField(1, key.publicKey),
  };
}

export function encodeBody(messages: EncodedMsg[], memo = ""): Uint8Array {
  if (new TextEncoder().encode(memo).length > 256)
    throw new ChainError("REFUSED", "The memo is longer than 256 bytes.");
  return TxBody.encode(TxBody.fromPartial({ messages, memo })).finish();
}

function authInfo(pub: Pick<ClassicalKey, "publicKey" | "type">, sequence: bigint, gasLimit: bigint): Uint8Array {
  const fee = (gasLimit * BigInt(Math.round(NETWORK.minGasPrice * 10)) + 9n) / 10n;
  return AuthInfo.encode(
    AuthInfo.fromPartial({
      signerInfos: [
        SignerInfo.fromPartial({
          publicKey: pubAny(pub),
          modeInfo: { single: { mode: SignMode.SIGN_MODE_DIRECT } },
          sequence,
        }),
      ],
      fee: Fee.fromPartial({ amount: [{ denom: "uqor", amount: fee.toString() }], gasLimit }),
    }),
  ).finish();
}

export const feeFor = (gasLimit: bigint): bigint =>
  (gasLimit * BigInt(Math.round(NETWORK.minGasPrice * 10)) + 9n) / 10n;

export function msgSend(from: string, to: string, denom: string, amount: bigint): EncodedMsg {
  return {
    typeUrl: "/cosmos.bank.v1beta1.MsgSend",
    value: MsgSend.encode({
      fromAddress: from,
      toAddress: to,
      amount: [{ denom, amount: amount.toString() }],
    }).finish(),
  };
}

// One send at a time per account, so sequence numbers never collide.
const queues = new Map<string, Promise<unknown>>();
function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = queues.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  queues.set(key, next);
  return next;
}

/** `rest` applies to simulation and broadcast; the account's number and sequence come from both nodes (accountInfo). */
export interface SendOpts extends RestOpts {
  /** "classicalOnly" only for MsgRegisterPQCKeyV2, which the chain requires to be classical. */
  mode?: "hybrid" | "classicalOnly";
  /**
   * The least gas to provision, above what simulation suggests. A smart-account execution (MsgExecuteEVM) needs the
   * transaction to provision at least the gas limit its key signed, which a simulation does not account for.
   */
  minGas?: bigint;
  /** A fixed gas limit: the simulation is skipped and exactly this is provisioned (tests of a starved transaction). */
  gas?: bigint;
  onStage?: (stage: "simulating" | "signing" | "submitted" | "confirmed", txHash?: string) => void;
  /**
   * Called with the hash of each signed transaction just before it is broadcast (64 upper-case hex). A broadcast whose
   * answer is lost may still have been taken; with the hash the caller can look it up instead of guessing.
   */
  onSigned?: (txHash: string) => void;
  /** How long to wait for the transaction to be included after the node took it (default 60 s). */
  timeoutMs?: number;
}

export function sendTx(signer: Signer, messages: EncodedMsg[], memo = "", o: SendOpts = {}): Promise<SendResult> {
  return serial(signer.address, async () => {
    const rest = o.rest ?? chainRest();
    const mode = o.mode ?? "hybrid";
    const acct = await accountInfo(signer.address);
    if (!acct.exists) {
      throw new ChainError(
        "NO_ACCOUNT",
        "This account has no test QOR yet, so it cannot pay the network fee. Nothing was sent.",
      );
    }
    const bodyBytes = encodeBody(messages, memo);
    const version: SignBytesVersion = await resolveSignBytesVersion({
      rest,
      fetch: timedFetch,
      chainId: NETWORK.chainId,
    });
    const sign = (gas: bigint, v: SignBytesVersion) =>
      signHybrid({
        chainId: NETWORK.chainId,
        accountNumber: acct.accountNumber,
        bodyBytes,
        authInfoBytes: authInfo(signer.classical, acct.sequence, gas),
        classicalKey: signer.classical,
        pqKey: signer.pq,
        mode,
        signBytesVersion: v,
      }).txBytes;
    o.onStage?.("simulating");
    let gasLimit: bigint;
    if (o.gas !== undefined) gasLimit = o.gas;
    else {
      try {
        const simulated = (await simulateTx({ rest, fetch: timedFetch, txBytes: sign(400_000n, version) }))
          .suggestedGasLimit;
        gasLimit = o.minGas !== undefined && o.minGas > simulated ? o.minGas : simulated;
      } catch (e) {
        const d = (e as { details?: { codespace?: string; code?: number; log?: string } }).details;
        const r = explainRefusal(d?.codespace ?? "", d?.code ?? 0, d?.log ?? String(e));
        throw new ChainError(r.code === "REFUSED" ? "SIMULATION_FAILED" : r.code, r.message, {
          detail: d?.log ?? String(e),
        });
      }
    }
    o.onStage?.("signing");
    const signed = (txBytes: Uint8Array) => {
      o.onSigned?.(bytesToHex(sha256(txBytes)).toUpperCase());
      return txBytes;
    };
    const res =
      mode === "hybrid"
        ? await submitWithSignBytesFallback({
            rest,
            chainId: NETWORK.chainId,
            signBytesVersion: version,
            sign: (v) => signed(sign(gasLimit, v)),
          })
        : await broadcastTx({ rest, txBytes: signed(sign(gasLimit, version)) });
    if (res.code !== 0) {
      const r = explainRefusal(res.codespace, res.code, res.log);
      throw new ChainError(r.code, r.message, { detail: res.log });
    }
    o.onStage?.("submitted", res.txhash);
    const tx = await waitForTx(res.txhash, o);
    if (tx.code !== 0) {
      throw new ChainError(
        "FAILED_IN_BLOCK",
        "The network accepted this step but it failed. Only the network fee was spent.",
        {
          moved: "yes",
          txHash: res.txhash,
          detail: tx.raw_log ?? "",
        },
      );
    }
    o.onStage?.("confirmed", res.txhash);
    noteWriteBlock(BigInt(tx.height));
    return { txHash: res.txhash, height: BigInt(tx.height), gasUsed: BigInt(tx.gas_used), fee: feeFor(gasLimit), tx };
  });
}

/**
 * The network fee a transaction would cost, by simulating it signed (nothing
 * is broadcast). Used to show the fee on a review screen before paying.
 */
export async function estimateTx(
  signer: Signer,
  messages: EncodedMsg[],
  memo = "",
  o: RestOpts = {},
): Promise<{ gasLimit: bigint; fee: bigint }> {
  const rest = o.rest ?? chainRest();
  const acct = await accountInfo(signer.address);
  if (!acct.exists)
    throw new ChainError("NO_ACCOUNT", "This account has no test QOR yet, so it cannot pay the network fee.");
  const bodyBytes = encodeBody(messages, memo);
  const version = await resolveSignBytesVersion({ rest, fetch: timedFetch, chainId: NETWORK.chainId });
  const { txBytes } = signHybrid({
    chainId: NETWORK.chainId,
    accountNumber: acct.accountNumber,
    bodyBytes,
    authInfoBytes: authInfo(signer.classical, acct.sequence, 400_000n),
    classicalKey: signer.classical,
    pqKey: signer.pq,
    mode: "hybrid",
    signBytesVersion: version,
  });
  try {
    const gasLimit = (await simulateTx({ rest, fetch: timedFetch, txBytes })).suggestedGasLimit;
    return { gasLimit, fee: feeFor(gasLimit) };
  } catch (e) {
    const d = (e as { details?: { codespace?: string; code?: number; log?: string } }).details;
    const r = explainRefusal(d?.codespace ?? "", d?.code ?? 0, d?.log ?? String(e));
    throw new ChainError(r.code === "REFUSED" ? "SIMULATION_FAILED" : r.code, r.message, {
      detail: d?.log ?? String(e),
    });
  }
}
