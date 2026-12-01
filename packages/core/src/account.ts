import {
  addressFromPublicKey,
  deriveCanonicalPqKey,
  deriveClassicalKey,
  type AccountAddress,
  type ClassicalKey,
  type PqKeyPair,
} from "@qorechain/qoresign";
import { deriveSealKeys, recipientOf, type SealKeyPair, type SealRecipient } from "@qorechain/qoreseal";
import { MizuhikiError } from "./errors";
import { normalizePhrase, isValidPhrase } from "./phrase";

export {
  PHRASE_WORDS,
  BUYER_PHRASE_WORDS,
  newPhrase,
  normalizePhrase,
  isValidPhrase,
  phraseWords,
  isPhraseWord,
  pickCheckPositions,
} from "./phrase";

/** Every key an account derives from its phrase. Hold only in memory while unlocked. */
export interface AccountKeys {
  phrase: string;
  address: AccountAddress;
  /** eth_secp256k1, so the same 20 bytes serve the native and EVM lanes. */
  classical: ClassicalKey;
  /** The canonical ML-DSA-87 key QoreChain wallets derive for this address. */
  pq: PqKeyPair;
  /** Seal key at index 0: the owner's own sealing key. */
  seal: SealKeyPair;
}

export function deriveAccount(phraseInput: string): AccountKeys {
  const phrase = normalizePhrase(phraseInput);
  if (!isValidPhrase(phrase)) {
    throw new MizuhikiError("INVALID_PHRASE", "That phrase is not valid. Check each word and its order.", {
      dataState: "nothing-changed",
    });
  }
  const classical = deriveClassicalKey({ mnemonic: phrase, type: "eth_secp256k1" });
  const address = addressFromPublicKey(classical.publicKey, "eth_secp256k1");
  const pq = deriveCanonicalPqKey({ mnemonic: phrase, address: address.bech32 });
  const seal = deriveSealKeys({ mnemonic: phrase, index: 0 });
  return { phrase, address, classical, pq, seal };
}

/**
 * A scoped seal key derived from the same phrase: period keys for passes,
 * the offline recovery reader. Index 0 is the owner's own key and is refused.
 */
export function deriveScopedSealKey(phraseInput: string, index: number): SealKeyPair {
  if (!Number.isInteger(index) || index < 1 || index > 0x7fffffff) {
    throw new MizuhikiError("INVALID_INPUT", "scoped key index must be a positive integer");
  }
  return deriveSealKeys({ mnemonic: normalizePhrase(phraseInput), index });
}

/** Period key index: one per calendar quarter, from 1,000,000 up, so it never meets other scoped indexes. */
export function periodIndex(year: number, quarter: 1 | 2 | 3 | 4): number {
  if (!Number.isInteger(year) || year < 2000 || year > 2999)
    throw new MizuhikiError("INVALID_INPUT", "year out of range");
  return 1_000_000 + (year - 2000) * 4 + (quarter - 1);
}

/** Offline recovery reader, a fixed index. */
export const RECOVERY_READER_INDEX = 1;

export function publicRecipient(keys: SealKeyPair): SealRecipient {
  return recipientOf(keys);
}
