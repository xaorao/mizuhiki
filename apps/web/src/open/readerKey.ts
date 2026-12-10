/**
 * The reader key at /open (ARCHITECTURE 8s, W8.2): sealing keys a QoreChain address with no Mizuhiki account makes
 * in this browser from 12 words, vouched for by a card its wallet signs. The words are the key: they are shown once,
 * kept here only wrapped by a browser key that cannot be exported (as buyer keys are), and they are the way back on
 * another device. Nothing secret leaves the browser; the card holds the two public keys.
 */
import { deriveSealKeys, type SealKeyPair } from "@qorechain/qoreseal";
import { BUYER_PHRASE_WORDS, fromUtf8, newPhrase, normalizePhrase, randomBytes, utf8 } from "@mizuhiki/core";
import {
  NETWORK,
  assembleReaderCard,
  readerCardFields,
  readerCardHolds,
  readerCardText,
  type ReaderCard,
} from "@mizuhiki/chain";
import type { MessageSignature } from "@qorechain/qoresign";
import { api } from "@/lib/api";
import { idb } from "@/lib/idb";
import { SITE_HOST } from "@/lib/site";

export interface ReaderKey {
  phrase: string;
  keys: SealKeyPair;
}

/** Keys from 12 words: the same derivation as an account's sealing keys (QoreSeal, index 0). */
export function readerKeyFrom(phraseInput: string): ReaderKey {
  const phrase = normalizePhrase(phraseInput);
  return { phrase, keys: deriveSealKeys({ mnemonic: phrase, index: 0 }) };
}

export const newReaderKey = (): ReaderKey => readerKeyFrom(newPhrase(BUYER_PHRASE_WORDS));

const ab = (b: Uint8Array): ArrayBuffer => b.slice().buffer;
const slot = (address: string) => `open:reader:${address}`;

async function wrapKey(): Promise<CryptoKey> {
  const existing = await idb.get<CryptoKey>("open:wrap").catch(() => undefined);
  if (existing) return existing;
  const k = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  await idb.set("open:wrap", k);
  return k;
}

/** Keep the words for `address` in this browser, wrapped. */
export async function rememberReaderKey(address: string, k: ReaderKey): Promise<void> {
  const iv = randomBytes(12);
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: ab(iv) }, await wrapKey(), ab(utf8(k.phrase))),
  );
  await idb.set(slot(address), { iv, ct });
}

/** The reader key this browser keeps for `address`, or null. */
export async function readerKeyOf(address: string): Promise<ReaderKey | null> {
  const r = await idb.get<{ iv: Uint8Array; ct: Uint8Array }>(slot(address)).catch(() => undefined);
  if (!r) return null;
  try {
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: ab(r.iv) }, await wrapKey(), ab(r.ct));
    return readerKeyFrom(fromUtf8(new Uint8Array(plain)));
  } catch {
    // Unreadable here (storage from another browser profile); the 12 words still work.
    return null;
  }
}

export async function forgetReaderKey(address: string): Promise<void> {
  await idb.del(slot(address)).catch(() => undefined);
}

/** The card in force for `address`, as our server keeps it (checked by every sender against the chain). */
export async function readerCardOf(address: string): Promise<ReaderCard | null> {
  return (await api.get<{ card: ReaderCard | null }>(`/reader-cards/${address}?missing=ok`)).card;
}

export const holds = (card: ReaderCard | null, k: ReaderKey | null): boolean =>
  !!card && !!k && readerCardHolds(card, k.keys);

/**
 * Sign a card for `keys` with the wallet and store it. `sign` is the wallet's message signing (QoreX
 * `signArbitrary`); it must add the ML-DSA-87 half, which our server and every sender check against the chain.
 */
export async function publishReaderCard(
  address: string,
  k: ReaderKey,
  sign: (text: string) => Promise<MessageSignature>,
): Promise<ReaderCard> {
  const fields = readerCardFields({ address, site: SITE_HOST, keys: k.keys });
  const signature = await sign(readerCardText(fields));
  const card = assembleReaderCard(fields, signature);
  const r = await api.post<{ card: ReaderCard }>("/reader-cards", { card });
  if (!readerCardHolds(r.card, k.keys)) throw new Error("Our server kept a different card. Nothing changed here.");
  return r.card;
}

export const READER_CHAIN = NETWORK.chainId;
