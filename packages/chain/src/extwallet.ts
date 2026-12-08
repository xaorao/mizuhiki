/**
 * Keplr and Leap pay through QoreChain's official wallet adapter (`@qorechain/wallet-adapter`, Win plan W2.2).
 *
 * QoreChain refuses a transaction without an ML-DSA-87 signature next to the classical one, and Keplr and Leap can only
 * make the classical half: a plain SIGN_MODE_DIRECT signature over the final transaction. The adapter builds the
 * transaction so that works: it puts the ML-DSA-87 layer into the body first, then the wallet signs that body as it
 * would any other. The wallet never sees post-quantum anything, and this page never sees the wallet's key.
 *
 * Where the ML-DSA-87 key comes from: not from the wallet (the adapter withdrew that derivation in 0.3.0 because a
 * signature the page can ask for twice is not a secret) but from a random recovery code the person keeps
 * (`generatePqcRecoveryCode`, `pqcKeyFromRecoveryCode`: 256 bits, bound to the account's address). The key lives in
 * memory for the payment and is never stored. An account registers its key once, with a classical-only transaction
 * (the one message QoreChain lets a classical key send), signed by the wallet.
 *
 * Both the registration and the payment are checked on the way: what the wallet signed must be exactly what was asked
 * (a wallet that edits the fee or the memo in its own screen would break the post-quantum layer, and is refused here
 * with nothing sent).
 */
import { AuthInfo, Fee, SignerInfo, TxRaw } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import { PubKey } from "cosmjs-types/cosmos/crypto/secp256k1/keys";
import { SignMode } from "cosmjs-types/cosmos/tx/signing/v1beta1/signing";
import { buildRegisterPqKeyMessage, classicalKeyTypeFor, fromBase64 } from "@qorechain/qoresign";
import {
  broadcastTx,
  fetchPqKeyStatus,
  resolveSignBytesVersion,
  submitWithSignBytesFallback,
} from "@qorechain/qoresign/network";
import { NETWORK, chainRest } from "./config";
import { ChainError, explainRefusal } from "./errors";
import { encodeBody, feeFor, type EncodedMsg, type SendResult } from "./native";
import { accountInfo, timedFetch, waitForTx } from "./rest";
import { noteWriteBlock } from "./nodes";

/** Gas a wallet payment provisions, and so the fee it pays: the swap-and-pay simulates to about 310,000 gas. */
export const EXT_GAS_LIMIT = 400_000n;
/** Gas for the one-time key registration. */
export const EXT_REGISTER_GAS_LIMIT = 500_000n;
export const extFee = (gas: bigint = EXT_GAS_LIMIT): bigint => feeFor(gas);

/** What the pages use of the Keplr and Leap extension API (`window.keplr`, `window.leap`). */
export interface ExtWallet {
  enable(chainId: string): Promise<void>;
  experimentalSuggestChain(info: unknown): Promise<void>;
  getKey(chainId: string): Promise<{ bech32Address: string; pubKey: Uint8Array; isNanoLedger?: boolean }>;
  signDirect(
    chainId: string,
    signer: string,
    doc: { bodyBytes: Uint8Array; authInfoBytes: Uint8Array; chainId: string; accountNumber: bigint },
    options?: { preferNoSetFee?: boolean; preferNoSetMemo?: boolean },
  ): Promise<{
    signed: { bodyBytes: Uint8Array; authInfoBytes: Uint8Array };
    signature: { signature: string | Uint8Array };
  }>;
}

/** The wallet account that pays: its address and the compressed secp256k1 key the wallet signs with. */
export interface ExtSession {
  address: string;
  pubkey: Uint8Array;
}
export interface ExtPqKey {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}

const refused = (message: string): ChainError => new ChainError("WALLET_REFUSED", message, { moved: "no" });

const adapter = () => import("@qorechain/wallet-adapter");

/** A wallet that said no, in its own words ("Request rejected", "User denied"), is a person's choice, not a failure. */
export function walletDeclined(e: unknown): boolean {
  return /reject|denied|declin|cancel/i.test(e instanceof Error ? e.message : String(e));
}

/**
 * Add QoreChain to the wallet if it lacks it, ask the person to connect, and read the account. Refuses an account the
 * adapter cannot sign for: a Ledger (it has no SIGN_MODE_DIRECT) or an Ethereum-style key (the adapter writes a
 * secp256k1 signer into the transaction).
 */
export async function connectExtWallet(wallet: ExtWallet): Promise<ExtSession> {
  const { qoreChainInfo } = await adapter();
  try {
    await wallet.experimentalSuggestChain(
      qoreChainInfo({ chainId: NETWORK.chainId, rpc: NETWORK.rpc, rest: NETWORK.rest }),
    );
  } catch (e) {
    // A person who turned the request down stops here; a wallet that already has the chain may refuse to add it again.
    if (walletDeclined(e)) throw refused("You declined adding QoreChain testnet in the wallet. Nothing was sent.");
  }
  try {
    await wallet.enable(NETWORK.chainId);
  } catch (e) {
    throw refused(
      walletDeclined(e)
        ? "You declined the connection in the wallet. Nothing was sent."
        : "The wallet would not connect to QoreChain testnet. Nothing was sent.",
    );
  }
  const key = await wallet.getKey(NETWORK.chainId);
  if (key.isNanoLedger)
    throw refused("A Ledger account cannot sign this kind of transaction here. Use another account. Nothing was sent.");
  const type = classicalKeyTypeFor(key.pubKey, key.bech32Address);
  if (type !== "secp256k1")
    throw refused(
      "This wallet account uses an Ethereum-style key, which the wallet adapter cannot sign for. Pay with QoreX or your Mizuhiki wallet. Nothing was sent.",
    );
  return { address: key.bech32Address, pubkey: key.pubKey };
}

export type ExtPqState = { state: "none" } | { state: "has"; publicKey: Uint8Array };

/** The ML-DSA-87 key the account has registered on QoreChain, if any. */
export async function extPqState(address: string): Promise<ExtPqState> {
  const s = await fetchPqKeyStatus({ rest: chainRest(), fetch: timedFetch, address });
  return s.registered && s.publicKey ? { state: "has", publicKey: s.publicKey } : { state: "none" };
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** The ML-DSA-87 key a recovery code makes for `address`; refused when it is not the key the account registered. */
export async function extKeyFromCode(code: string, address: string, registered?: Uint8Array): Promise<ExtPqKey> {
  const { isValidRecoveryCode, pqcKeyFromRecoveryCode } = await adapter();
  if (!isValidRecoveryCode(code))
    throw new ChainError(
      "REFUSED",
      "That is not a recovery code. It starts with QRC1 and has 14 groups of 4 letters and digits; check it for a typo.",
    );
  const key = await pqcKeyFromRecoveryCode(code, address);
  if (registered && !sameBytes(key.publicKey, registered))
    throw new ChainError("REFUSED", "That code is not the one this account's post-quantum key was made from.");
  return key;
}

/** A new recovery code. Shown once; the key is derived from it again each time it is typed back. */
export async function newRecoveryCode(): Promise<string> {
  return (await adapter()).generatePqcRecoveryCode();
}

// ---- the signature the wallet makes -----------------------------------------------------------------------------------

/**
 * The wallet signs `bodyBytes` and `authInfoBytes` exactly as given. Keplr lets a person change the fee or the memo
 * in its own screen unless told not to; a changed document no longer matches the post-quantum layer, so it is
 * refused here, before anything is sent.
 */
async function signAsAsked(
  wallet: ExtWallet,
  session: ExtSession,
  doc: { bodyBytes: Uint8Array; authInfoBytes: Uint8Array; chainId: string; accountNumber: bigint },
): Promise<{ signed: { bodyBytes: Uint8Array; authInfoBytes: Uint8Array }; signature: Uint8Array }> {
  let r: Awaited<ReturnType<ExtWallet["signDirect"]>>;
  try {
    r = await wallet.signDirect(doc.chainId, session.address, doc, { preferNoSetFee: true, preferNoSetMemo: true });
  } catch (e) {
    if (walletDeclined(e)) throw refused("You declined in the wallet. No money moved.");
    throw e;
  }
  if (!sameBytes(r.signed.bodyBytes, doc.bodyBytes) || !sameBytes(r.signed.authInfoBytes, doc.authInfoBytes))
    throw refused(
      "The wallet changed the transaction (its fee or memo) before signing it, so it cannot be sent. No money moved. Pay again without editing the fee in the wallet.",
    );
  const sig = typeof r.signature.signature === "string" ? fromBase64(r.signature.signature) : r.signature.signature;
  return { signed: r.signed, signature: sig };
}

const secpPubKey = (pubkey: Uint8Array) => ({
  typeUrl: "/cosmos.crypto.secp256k1.PubKey",
  value: PubKey.encode(PubKey.fromPartial({ key: pubkey })).finish(),
});

function authInfoFor(session: ExtSession, sequence: bigint, gas: bigint): Uint8Array {
  return AuthInfo.encode(
    AuthInfo.fromPartial({
      signerInfos: [
        SignerInfo.fromPartial({
          publicKey: secpPubKey(session.pubkey),
          modeInfo: { single: { mode: SignMode.SIGN_MODE_DIRECT } },
          sequence,
        }),
      ],
      fee: Fee.fromPartial({ amount: [{ denom: "uqor", amount: feeFor(gas).toString() }], gasLimit: gas }),
    }),
  ).finish();
}

/** The classical-only transaction that registers an account's ML-DSA-87 key, signed by the wallet. No network. */
export async function buildRegistrationTx(
  wallet: ExtWallet,
  session: ExtSession,
  pqKey: ExtPqKey,
  acct: { accountNumber: bigint; sequence: bigint },
): Promise<Uint8Array> {
  const msg = buildRegisterPqKeyMessage({
    chainId: NETWORK.chainId,
    account: session.address,
    pqKey,
    classicalPublicKey: session.pubkey,
  });
  const bodyBytes = encodeBody([msg], "mzk:register-pq");
  const authInfoBytes = authInfoFor(session, acct.sequence, EXT_REGISTER_GAS_LIMIT);
  const { signature } = await signAsAsked(wallet, session, {
    bodyBytes,
    authInfoBytes,
    chainId: NETWORK.chainId,
    accountNumber: acct.accountNumber,
  });
  return TxRaw.encode(TxRaw.fromPartial({ bodyBytes, authInfoBytes, signatures: [signature] })).finish();
}

/**
 * The hybrid transaction the adapter builds around `messages`: ML-DSA-87 layer in the body, the wallet's SIGN_MODE_DIRECT
 * signature over it. `version` is the sign-bytes form this network verifies (qoresign resolveSignBytesVersion). No network.
 */
export async function buildHybridTx(
  wallet: ExtWallet,
  session: ExtSession,
  pqKey: ExtPqKey,
  a: {
    messages: EncodedMsg[];
    memo: string;
    accountNumber: bigint;
    sequence: bigint;
    version: "v1" | "v2";
    gas?: bigint;
  },
): Promise<Uint8Array> {
  const { QoreChainSigner } = await adapter();
  if (new TextEncoder().encode(a.memo).length > 256)
    throw new ChainError("REFUSED", "The memo is longer than 256 bytes.");
  const gas = a.gas ?? EXT_GAS_LIMIT;
  // The adapter calls `signDirect` with the final document; the check that the wallet signed exactly that runs here.
  const checked = {
    signDirect: async (
      chainId: string,
      _signer: string,
      doc: { bodyBytes: Uint8Array; authInfoBytes: Uint8Array; accountNumber: bigint; chainId: string },
    ) => {
      const r = await signAsAsked(wallet, session, { ...doc, chainId });
      return { signed: r.signed, signature: { signature: r.signature } };
    },
  };
  const signer = new QoreChainSigner({
    wallet: checked,
    chainId: NETWORK.chainId,
    address: session.address,
    pubkeySecp256k1: session.pubkey,
    accountNumber: a.accountNumber,
    pqc: pqKey,
    rest: chainRest(),
    signBytesVersion: a.version,
  });
  return signer.signHybrid({
    messages: a.messages,
    fee: { amount: [{ denom: "uqor", amount: feeFor(gas).toString() }], gasLimit: gas },
    memo: a.memo,
    sequence: a.sequence,
  });
}

// ---- sending ---------------------------------------------------------------------------------------------------------

async function finish(
  hash: string,
  gas: bigint,
  o: { onStage?: (s: "submitted" | "confirmed", txHash?: string) => void },
): Promise<SendResult> {
  o.onStage?.("submitted", hash);
  const tx = await waitForTx(hash);
  if (tx.code !== 0)
    throw new ChainError(
      "FAILED_IN_BLOCK",
      "The network accepted this step but it failed. Only the network fee was spent.",
      { moved: "yes", txHash: hash, detail: tx.raw_log ?? "" },
    );
  o.onStage?.("confirmed", hash);
  noteWriteBlock(BigInt(tx.height));
  return { txHash: hash, height: BigInt(tx.height), gasUsed: BigInt(tx.gas_used), fee: feeFor(gas), tx };
}

/** Register the account's ML-DSA-87 key (once). The wallet asks the person to approve one classical transaction. */
export async function registerPqKeyViaWallet(
  wallet: ExtWallet,
  session: ExtSession,
  pqKey: ExtPqKey,
  o: { onStage?: (s: "submitted" | "confirmed", txHash?: string) => void } = {},
): Promise<SendResult> {
  const acct = await accountInfo(session.address);
  if (!acct.exists)
    throw new ChainError("NO_ACCOUNT", "This wallet account has no test QOR on QoreChain yet. Nothing was sent.");
  const txBytes = await buildRegistrationTx(wallet, session, pqKey, acct);
  const res = await broadcastTx({ rest: chainRest(), txBytes });
  if (res.code !== 0) {
    const r = explainRefusal(res.codespace, res.code, res.log);
    throw new ChainError(r.code, r.message, { detail: res.log });
  }
  return finish(res.txhash, EXT_REGISTER_GAS_LIMIT, o);
}

/**
 * Gas for a transaction signed in Keplr or Leap, which cannot be simulated first (the wallet signs once). A plain
 * payment, or a swap and a payment, fits EXT_GAS_LIMIT. A payment into the shop escrow needs more; whole transactions
 * measured on testnet on 2026-12-08/09 (gas used): QOR into the escrow, a bank send and the deposit call, 523,451; fUSD,
 * the conversion and the deposit call, 834,671; a swap on its own 267,733, of which about 120,000 is the swap itself
 * (the rest is the transaction's own signature checks). The limit asked for is the measured total with a quarter more.
 */
export function extGasFor(messages: readonly EncodedMsg[]): bigint {
  const has = (t: string) => messages.some((m) => m.typeUrl === t);
  if (!has("/qorechain.crossvm.v1.MsgCrossVMCall")) return EXT_GAS_LIMIT;
  const base = has("/cosmos.evm.erc20.v1.MsgConvertCoin") ? 834_671n : 523_451n;
  const swap = has("/qorechain.amm.v1.MsgSwapExactOut") ? 120_000n : 0n;
  return ((base + swap) * 5n) / 4n;
}

/** Sign `messages` with the wallet and the account's ML-DSA-87 key, broadcast, and wait until QoreChain commits it. */
export async function sendViaWallet(
  wallet: ExtWallet,
  session: ExtSession,
  pqKey: ExtPqKey,
  messages: EncodedMsg[],
  memo: string,
  o: { onStage?: (s: "signing" | "submitted" | "confirmed", txHash?: string) => void } = {},
): Promise<SendResult> {
  const rest = chainRest();
  const gas = extGasFor(messages);
  const acct = await accountInfo(session.address);
  if (!acct.exists)
    throw new ChainError("NO_ACCOUNT", "This wallet account has no test QOR on QoreChain yet. Nothing was sent.");
  const version = await resolveSignBytesVersion({ rest, fetch: timedFetch, chainId: NETWORK.chainId });
  o.onStage?.("signing");
  const res = await submitWithSignBytesFallback({
    rest,
    chainId: NETWORK.chainId,
    signBytesVersion: version,
    sign: (v) =>
      buildHybridTx(wallet, session, pqKey, {
        messages,
        memo,
        accountNumber: acct.accountNumber,
        sequence: acct.sequence,
        version: v,
        gas,
      }),
  });
  if (res.code !== 0) {
    const r = explainRefusal(res.codespace, res.code, res.log);
    throw new ChainError(r.code, r.message, { detail: res.log });
  }
  return finish(res.txhash, gas, o);
}
