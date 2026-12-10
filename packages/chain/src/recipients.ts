/**
 * Resolve an account as a sealing recipient, from the visitor's browser, without trusting Mizuhiki's server for the
 * part that matters (ARCHITECTURE 8k). The account's ML-DSA-87 key and its ML-KEM-1024 key come from the PQC module's
 * own queries, asked of both public QoreChain nodes at one block (`snapshot`), and must be identical on both; the card
 * our server keeps is then checked against them: its signature against the ML-DSA-87 key, its sealing key against
 * the ML-KEM-1024 key.
 */
import { parseAddress } from "@qorechain/qoresign";
import { verifyRecipientCard, type RecipientCard, type SealRecipient } from "@qorechain/qoreseal";
import { cardHash } from "@mizuhiki/core";
import { NETWORK } from "./config";
import { CONTRACTS } from "./deployment";
import { REGISTRY_SLOTS } from "./registry";
import { mapSlot } from "./nodes";
import { ChainError } from "./errors";
import { snapshot, type NodeCheck, type ReadOpts, type Snapshot } from "./nodes";
import { decodeAccountResponse, decodeKemResponse, encodeAddressRequest } from "./pqcproto";
import { verifyReaderCard, type ReaderCard } from "./readerCard";

/** PQC module algorithm ids (`/qorechain/pqc/v1/algorithms`): 1 is ML-DSA-87 (dilithium5), 2 is ML-KEM-1024. */
const ML_DSA_87 = 1;
const ML_KEM_1024 = 2;

export interface PqKey {
  registered: boolean;
  publicKey?: Uint8Array;
  possessionProven: boolean;
}

export interface KemKey {
  registered: boolean;
  publicKey?: Uint8Array;
  algorithmName?: string;
  registeredHeight?: bigint;
}

/** The ML-DSA-87 key registered for an account, at a snapshot's block on both nodes. */
export async function pqKeyAt(snap: Snapshot, address: string): Promise<PqKey> {
  const bech = parseAddress(address).bech32;
  const r = decodeAccountResponse(await snap.abci("/qorechain.pqc.v1.Query/Account", encodeAddressRequest(bech)));
  const a = r.account;
  if (!r.found || !a || a.algorithmId !== ML_DSA_87 || a.publicKey.length === 0)
    return { registered: false, possessionProven: false };
  return { registered: true, publicKey: a.publicKey, possessionProven: a.possessionProven };
}

/** The ML-KEM-1024 key an account published, at a snapshot's block on both nodes. */
export async function kemKeyAt(snap: Snapshot, address: string): Promise<KemKey> {
  const bech = parseAddress(address).bech32;
  const r = decodeKemResponse(await snap.abci("/qorechain.pqc.v1.Query/KEMKey", encodeAddressRequest(bech)));
  const k = r.key;
  if (!r.found || !k || k.publicKey.length === 0) return { registered: false };
  if (k.algorithmId !== ML_KEM_1024)
    throw new ChainError("REFUSED", "This account's sealing key is not an ML-KEM-1024 key. Nothing was sent.");
  return {
    registered: true,
    publicKey: k.publicKey,
    algorithmName: k.algorithmName,
    registeredHeight: k.registeredHeight,
  };
}

/** The ML-DSA-87 key registered for an account, read on both nodes at one block, with how it was checked. */
export async function pqKeyChecked(address: string, opts: ReadOpts = {}): Promise<{ key: PqKey; check: NodeCheck }> {
  const snap = await snapshot(opts);
  return { key: await pqKeyAt(snap, address), check: snap.check };
}

/** The ML-DSA-87 key registered for an account (both nodes agreeing). */
export async function pqKeyOnChain(address: string, opts: ReadOpts = {}): Promise<PqKey> {
  return (await pqKeyChecked(address, opts)).key;
}

/** The ML-KEM-1024 key an account published (both nodes agreeing), with how it was checked. */
export async function kemKeyChecked(address: string): Promise<{ value: KemKey; check: NodeCheck }> {
  const snap = await snapshot();
  return { value: await kemKeyAt(snap, address), check: snap.check };
}

/** Whether an account holds a Mizuhiki name on the registry (a primary name), at a snapshot's block. */
export async function hasMizuhikiName(snap: Snapshot, address: string): Promise<boolean> {
  const evm = parseAddress(address).hex as `0x${string}`;
  const w = await snap.storage(CONTRACTS.registry, mapSlot("address", evm, REGISTRY_SLOTS.primaryName));
  return !/^(0x)?0*$/.test(w);
}

/** The card hash an account recorded on the registry (W7.3), at a snapshot's block: null when it recorded none. */
export async function cardHashAt(snap: Snapshot, address: string): Promise<string | null> {
  const evm = parseAddress(address).hex as `0x${string}`;
  const w = await snap.storage(CONTRACTS.registry, mapSlot("address", evm, REGISTRY_SLOTS.cardHashOf));
  const h = w.replace(/^0x/, "").padStart(64, "0").toLowerCase();
  return /^0+$/.test(h) ? null : h;
}

/**
 * An account as a sealing recipient, and how its keys were checked (for the sender's receipt). The card must verify
 * against the account's ML-DSA-87 and ML-KEM-1024 keys and, when the account recorded a card hash on the registry,
 * be that card: an older card, still validly signed, is refused rather than sealed to (W7.3).
 */
export async function resolveOwnerChecked(
  address: string,
  card: RecipientCard,
  opts: ReadOpts = {},
): Promise<{ recipient: SealRecipient; check: NodeCheck }> {
  const snap = await snapshot(opts);
  const [pq, kem, onRegistry] = await Promise.all([
    pqKeyAt(snap, address),
    kemKeyAt(snap, address),
    cardHashAt(snap, address),
  ]);
  if (!pq.registered || !pq.publicKey || !pq.possessionProven) {
    throw new ChainError("REFUSED", "This page's owner has not finished setting up their keys. Nothing was sent.");
  }
  if (!kem.registered || !kem.publicKey)
    throw new ChainError("REFUSED", "This page's owner has no sealing key on QoreChain yet. Nothing was sent.");
  if (onRegistry && onRegistry !== cardHash(card).toLowerCase())
    throw new ChainError(
      "REFUSED",
      "The sealing card Mizuhiki's server gave is not the one this account recorded on QoreChain. Nothing was sent.",
    );
  try {
    const recipient = verifyRecipientCard({
      card,
      chainId: NETWORK.chainId,
      address,
      pqPublicKey: pq.publicKey,
      mlkemPublicKey: kem.publicKey,
    });
    return { recipient, check: snap.check };
  } catch {
    throw new ChainError("REFUSED", "This page's sealing key does not match the key on QoreChain. Nothing was sent.");
  }
}

export async function resolveOwner(address: string, card: RecipientCard, opts: ReadOpts = {}): Promise<SealRecipient> {
  return (await resolveOwnerChecked(address, card, opts)).recipient;
}

/**
 * Any QoreChain address as a sealing recipient (W7.3, W8.2), read at one block on both nodes. With a card that is the
 * account's current one (above): hybrid, as for every Mizuhiki account. With no Mizuhiki card but a reader card the
 * address signed with its wallet (W8.2): hybrid, to the keys it names, which its holder opens at /open. Otherwise
 * ML-KEM-1024 alone, to the key the address registered on QoreChain, which QoreSeal opens in any app holding that key.
 * Refused without a proven ML-DSA-87 key (and, with no reader card, an ML-KEM-1024 key), and refused when the address
 * recorded a card on the registry that our server does not give (never a silent step down from hybrid).
 */
export async function addressRecipient(
  address: string,
  card: RecipientCard | null,
  opts: ReadOpts = {},
  reader: { card: ReaderCard; sites: readonly string[] } | null = null,
): Promise<{ recipient: SealRecipient; mode: "hybrid" | "mlkem" | "reader"; check: NodeCheck }> {
  if (card) {
    const r = await resolveOwnerChecked(address, card, opts);
    return { ...r, mode: "hybrid" };
  }
  const snap = await snapshot(opts);
  const [pq, kem, onRegistry, named] = await Promise.all([
    pqKeyAt(snap, address),
    kemKeyAt(snap, address),
    cardHashAt(snap, address),
    hasMizuhikiName(snap, address),
  ]);
  if (!pq.registered || !pq.publicKey)
    throw new ChainError(
      "REFUSED",
      "This address has no post-quantum key on QoreChain yet: it registers one with its first transaction from a QoreChain wallet. Nothing was sent.",
    );
  if (!pq.possessionProven)
    throw new ChainError(
      "REFUSED",
      "This address has not proven it holds its post-quantum key on QoreChain. Nothing was sent.",
    );
  // A Mizuhiki account always has a card; without one from our server, sealing to anything else would be a step down
  // the server chose for the sender. Refused instead.
  if (onRegistry || named)
    throw new ChainError(
      "REFUSED",
      "This is a Mizuhiki account, but Mizuhiki's server did not give its sealing card. Nothing was sent; try again later.",
    );
  if (reader) {
    const recipient = verifyReaderCard({ card: reader.card, address, pqPublicKey: pq.publicKey, sites: reader.sites });
    return { recipient, mode: "reader", check: snap.check };
  }
  if (!kem.registered || !kem.publicKey)
    throw new ChainError(
      "REFUSED",
      "This address has no sealing key (ML-KEM-1024) on QoreChain, so nothing can be sealed to it. Its owner can register one with the QoreChain SDK or a wallet that offers it. Nothing was sent.",
    );
  return { recipient: { mlkemPublicKey: kem.publicKey }, mode: "mlkem", check: snap.check };
}
