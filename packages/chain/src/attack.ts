/**
 * What a thief holding only an account's classical (secp256k1) key can try, and nothing more: sends the chain must
 * refuse, built exactly as `pnpm verify` builds them (tests/testnet/src/verify.ts) and run by /judge in the visitor's
 * own browser against the published stolen key (apps/web/public/evidence/stolen-key.json). Nothing here can move
 * value: the account's ML-DSA-87 key is registered and is not published, so QoreChain refuses a classical-only send
 * with pqc code 20 and a forged ML-DSA-87 layer with pqc code 21, both before any block.
 */
import { AuthInfo, Fee, SignerInfo } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import { SignMode } from "cosmjs-types/cosmos/tx/signing/v1beta1/signing";
import { createWalletClient, http, parseGwei, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  addressFromBytes,
  pqKeyFromSeed,
  signHybrid,
  type ClassicalKey,
  type SignBytesVersion,
} from "@qorechain/qoresign";
import { broadcastTx, resolveSignBytesVersion, type BroadcastResult } from "@qorechain/qoresign/network";
import { DENOMS, NETWORK, chainRest } from "./config";
import { encodeBody, msgSend } from "./native";
import { accountInfo, timedFetch } from "./rest";

/** Nobody's account: the all-zero address. A thief's send goes here, so a send that got through would be visible. */
export const NOBODY: string = addressFromBytes(new Uint8Array(20)).bech32;
/** The EVM form of nobody's account the EVM transfer goes to (0x…dEaD). */
export const EVM_SINK: Address = "0x000000000000000000000000000000000000dEaD";

/** Network fee the attempt offers and the gas it asks for; far above the minimum, so no refusal can be about the fee. */
const FEE_UQOR = 300_000n;
const GAS_LIMIT = 400_000n;

/** The protobuf encoding of `cosmos.evm.crypto.v1.ethsecp256k1.PubKey`: field 1 holds the compressed key. */
function ethPubKeyAny(publicKey: Uint8Array) {
  return {
    typeUrl: "/cosmos.evm.crypto.v1.ethsecp256k1.PubKey",
    value: Uint8Array.from([10, publicKey.length, ...publicKey]),
  };
}

export type ThiefMode = "classicalOnly" | "hybrid";

export interface ThiefSendArgs {
  chainId: string;
  accountNumber: bigint;
  sequence: bigint;
  /** The stolen classical key. */
  key: ClassicalKey;
  /** The account being robbed (bech32). */
  from: string;
  to: string;
  denom: string;
  amount: bigint;
  /**
   * "classicalOnly": the transaction carries the classical signature alone.
   * "hybrid": the thief adds an ML-DSA-87 signature made with a key of their own, which is not the account's.
   */
  mode: ThiefMode;
  signBytesVersion: SignBytesVersion;
  /** The thief's own ML-DSA-87 seed (32 bytes) for "hybrid"; random when left out. */
  pqSeed?: Uint8Array;
  memo?: string;
}

/** A signed, encoded transaction a thief could broadcast. Building it touches no network. */
export function buildThiefSend(a: ThiefSendArgs): { txBytes: Uint8Array } {
  const authInfoBytes = AuthInfo.encode(
    AuthInfo.fromPartial({
      signerInfos: [
        SignerInfo.fromPartial({
          publicKey: ethPubKeyAny(a.key.publicKey),
          modeInfo: { single: { mode: SignMode.SIGN_MODE_DIRECT } },
          sequence: a.sequence,
        }),
      ],
      fee: Fee.fromPartial({ amount: [{ denom: "uqor", amount: FEE_UQOR.toString() }], gasLimit: GAS_LIMIT }),
    }),
  ).finish();
  const seed = a.pqSeed ?? globalThis.crypto.getRandomValues(new Uint8Array(32));
  const { txBytes } = signHybrid({
    chainId: a.chainId,
    accountNumber: a.accountNumber,
    bodyBytes: encodeBody(
      [msgSend(a.from, a.to, a.denom, a.amount)],
      a.memo ?? "Mizuhiki /judge: a stolen classical key",
    ),
    authInfoBytes,
    classicalKey: a.key,
    pqKey: pqKeyFromSeed(seed),
    mode: a.mode,
    signBytesVersion: a.signBytesVersion,
  });
  return { txBytes };
}

/** The sign-bytes version the chain currently expects (one REST read). */
export function chainSignBytesVersion(): Promise<SignBytesVersion> {
  return resolveSignBytesVersion({ rest: chainRest(), fetch: timedFetch, chainId: NETWORK.chainId });
}

/**
 * Broadcast a thief's send of all but a sliver of the account's QOR to nobody, and return the chain's answer as it
 * is (`code` 0 would mean it was accepted into the mempool, which must never happen). `balanceUqor` is the account's
 * balance just read, so the attempt is for nearly everything the account holds.
 */
export async function thiefSend(args: {
  key: ClassicalKey;
  address: string;
  balanceUqor: bigint;
  mode: ThiefMode;
  signBytesVersion?: SignBytesVersion;
  to?: string;
}): Promise<BroadcastResult> {
  const acct = await accountInfo(args.address);
  const version = args.signBytesVersion ?? (await chainSignBytesVersion());
  const amount = args.balanceUqor > FEE_UQOR + 1n ? args.balanceUqor - FEE_UQOR - 1n : 1n;
  const { txBytes } = buildThiefSend({
    chainId: NETWORK.chainId,
    accountNumber: acct.accountNumber,
    sequence: acct.sequence,
    key: args.key,
    from: args.address,
    to: args.to ?? NOBODY,
    denom: DENOMS.QOR.denom,
    amount,
    mode: args.mode,
    signBytesVersion: version,
  });
  return broadcastTx({ rest: chainRest(), txBytes });
}

/** The innermost, shortest explanation in an error chain: what the chain said, not the library around it. */
export function refusalReason(e: unknown): string {
  let x = e as { cause?: unknown; shortMessage?: string; message?: string } | undefined;
  while (x?.cause && typeof x.cause === "object") x = x.cause;
  return (x?.shortMessage ?? x?.message ?? String(e)).replace(/\s+/g, " ").slice(0, 600);
}

/**
 * An EVM transfer signed with the stolen classical key, sent to QoreChain's EVM endpoint. QoreChain gives an account
 * with a registered ML-DSA-87 key no EVM lane unless its owner opened an authorisation window, so it is refused.
 */
export async function evmSendWithClassicalKey(
  privateKey: Hex,
): Promise<{ accepted: true; hash: Hex } | { accepted: false; reason: string }> {
  const wallet = createWalletClient({ account: privateKeyToAccount(privateKey), transport: http(NETWORK.evmRpc) });
  try {
    const hash = await wallet.sendTransaction({
      chain: null,
      to: EVM_SINK,
      value: 1n,
      gas: 21_000n,
      // Well above the chain's minimum, so a refusal cannot be about the fee.
      maxFeePerGas: parseGwei("500"),
      maxPriorityFeePerGas: parseGwei("200"),
    });
    return { accepted: true, hash };
  } catch (e) {
    return { accepted: false, reason: refusalReason(e) };
  }
}
