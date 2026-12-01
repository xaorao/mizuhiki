/* eslint-disable @typescript-eslint/require-await -- test doubles of an async wallet API answer without awaiting */
/**
 * A stand-in for the Keplr or Leap extension, signing for real. It is an account with a plain secp256k1 key (a Cosmos
 * address, as those wallets hold it) and the one thing the extensions do for a page: `signDirect` over the document it
 * is given, answering with a base64 signature. Everything after that, the adapter, the hybrid transaction, the chain,
 * is the real thing. The key is derived from a stored test phrase (var/personas.json) and never printed.
 */
import { SignDoc } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import {
  addressFromPublicKey,
  classicalSign,
  deriveClassicalKey,
  toBase64,
  type ClassicalKey,
} from "@qorechain/qoresign";
import type { ExtSession, ExtWallet } from "@mizuhiki/chain";
import { personaPhrase } from "./personas";

export interface KeplrAccount {
  key: ClassicalKey;
  session: ExtSession;
  wallet: ExtWallet;
  /** Signs a SignDoc the way an extension does and returns the base64 signature (what `signDirect` answers with). */
  signDoc(doc: { bodyBytes: Uint8Array; authInfoBytes: Uint8Array; chainId: string; accountNumber: bigint }): string;
}

export function keplrAccount(label: string): KeplrAccount {
  const key = deriveClassicalKey({ mnemonic: personaPhrase(label), type: "secp256k1" });
  const session: ExtSession = {
    address: addressFromPublicKey(key.publicKey, "secp256k1").bech32,
    pubkey: key.publicKey,
  };
  const signDoc: KeplrAccount["signDoc"] = (doc) =>
    toBase64(
      classicalSign(
        key,
        SignDoc.encode(
          SignDoc.fromPartial({
            bodyBytes: doc.bodyBytes,
            authInfoBytes: doc.authInfoBytes,
            chainId: doc.chainId,
            accountNumber: doc.accountNumber,
          }),
        ).finish(),
      ),
    );
  const wallet: ExtWallet = {
    enable: async () => undefined,
    experimentalSuggestChain: async () => undefined,
    getKey: async () => ({ bech32Address: session.address, pubKey: session.pubkey }),
    signDirect: async (_chain, _signer, doc) => ({
      signed: { bodyBytes: doc.bodyBytes, authInfoBytes: doc.authInfoBytes },
      signature: { signature: signDoc(doc) },
    }),
  };
  return { key, session, wallet, signDoc };
}
