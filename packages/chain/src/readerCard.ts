/**
 * Reader cards (ARCHITECTURE 8s, W8.2). A QoreChain address with no Mizuhiki account can read what is sealed to it on
 * Mizuhiki only if it holds a decryption key a page can use. QoreX keeps its own keys to itself and will not register a
 * sealing key for a site, so the holder makes one in their browser (from 12 words they keep) and vouches for it with
 * their wallet: a plain-text card, signed with QoreX `signArbitrary` (QoreSign message signing: secp256k1 and
 * ML-DSA-87), that names the address, this site, both public sealing keys and when it was made.
 *
 * QoreSeal's own recipient card binds an X25519 key to the ML-KEM-1024 key the address registered on chain; a reader
 * card has no key on chain to bind to, so it carries its ML-KEM-1024 key and the signature binds it. Whoever checks a
 * card (our server when storing it, every sender's browser before sealing) verifies the signature against the
 * address's ML-DSA-87 key read from QoreChain, the key the account proved it holds: the same proof the chain's own key
 * registration rests on. The newest valid card for an address is the one in force.
 */
import { sha3_256 } from "@noble/hashes/sha3.js";
import { parseAddress, verifyMessage, type MessageSignature } from "@qorechain/qoresign";
import type { SealKeyPair, SealRecipient } from "@qorechain/qoreseal";
import { NETWORK } from "./config";
import { ChainError } from "./errors";
import { snapshot, type NodeCheck, type ReadOpts } from "./nodes";
import { pqKeyAt } from "./recipients";

export const READER_CARD_VERSION = 1;
export const READER_CARD_TITLE = "Mizuhiki reader card v1";

const MLKEM_PUBLIC_BYTES = 1568;
const ISSUED_AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const HEX32_RE = /^[0-9a-f]{64}$/;
const HOST_RE = /^[a-z0-9.-]{1,253}(:\d{1,5})?$/;

/** The parts of a card that are signed, as text, plus the ML-KEM-1024 key the text names by hash. */
export interface ReaderCardFields {
  chainId: string;
  /** The `qor1` address the card is for. */
  address: string;
  /** The site the holder made it on (a host, such as `mizuhiki-app.vercel.app`). */
  site: string;
  /** Hex SHA3-256 of `mlkemPublicKey`. */
  mlkemKeySha3: string;
  /** Hex X25519 public key. */
  x25519PublicKey: string;
  /** `YYYY-MM-DDTHH:MM:SSZ`. */
  issuedAt: string;
}

export interface ReaderCard extends ReaderCardFields {
  version: 1;
  /** Hex ML-KEM-1024 public key (1568 bytes). */
  mlkemPublicKey: string;
  /** The wallet's message signature over {@link readerCardText}. */
  signature: MessageSignature;
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const unhex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], (x) => parseInt(x, 16));
const refused = (why: string) => new ChainError("REFUSED", `This reader card is not valid: ${why}.`);

function checkFields(f: ReaderCardFields): void {
  if (f.chainId !== NETWORK.chainId) throw refused(`it is for chain ${f.chainId}`);
  let bech: string;
  try {
    bech = parseAddress(f.address).bech32;
  } catch {
    throw refused("the address is not a QoreChain address");
  }
  if (bech !== f.address) throw refused("the address must be in its qor1 form");
  if (typeof f.site !== "string" || !HOST_RE.test(f.site)) throw refused("the site is not a host name");
  if (typeof f.mlkemKeySha3 !== "string" || !HEX32_RE.test(f.mlkemKeySha3)) throw refused("the key hash is malformed");
  if (typeof f.x25519PublicKey !== "string" || !HEX32_RE.test(f.x25519PublicKey))
    throw refused("the X25519 key is malformed");
  if (typeof f.issuedAt !== "string" || !ISSUED_AT_RE.test(f.issuedAt)) throw refused("the time is malformed");
}

/**
 * The exact text the holder signs. Plain sentences first, so the wallet's approval screen says what signing it does;
 * then the facts, one per line, as QoreSeal's cards set them out.
 */
export function readerCardText(f: ReaderCardFields): string {
  checkFields(f);
  return [
    READER_CARD_TITLE,
    `Messages sealed to ${f.address} on ${f.site} may be sealed to the two keys below. Only the browser that made them holds the secret halves, kept with the 12 words it showed. Sign this only on ${f.site}.`,
    `Site: ${f.site}`,
    `Chain ID: ${f.chainId}`,
    `Address: ${f.address}`,
    `ML-KEM-1024 key SHA3-256: ${f.mlkemKeySha3}`,
    `X25519 key: ${f.x25519PublicKey}`,
    `Issued at: ${f.issuedAt}`,
  ].join("\n");
}

/** The card fields for a key pair, ready for the wallet to sign (`readerCardText`). */
export function readerCardFields(args: {
  address: string;
  site: string;
  keys: Pick<SealKeyPair, "mlkemPublicKey" | "x25519PublicKey">;
  issuedAt?: Date;
}): ReaderCardFields & { mlkemPublicKey: string } {
  if (args.keys.mlkemPublicKey.length !== MLKEM_PUBLIC_BYTES) throw refused("the ML-KEM-1024 key has the wrong size");
  if (args.keys.x25519PublicKey.length !== 32) throw refused("the X25519 key has the wrong size");
  const fields = {
    chainId: NETWORK.chainId,
    address: parseAddress(args.address).bech32,
    site: args.site,
    mlkemKeySha3: hex(sha3_256(args.keys.mlkemPublicKey)),
    x25519PublicKey: hex(args.keys.x25519PublicKey),
    issuedAt: (args.issuedAt ?? new Date()).toISOString().replace(/\.\d{3}Z$/, "Z"),
  };
  checkFields(fields);
  return { ...fields, mlkemPublicKey: hex(args.keys.mlkemPublicKey) };
}

/** A card from its fields and the signature the wallet returned. */
export function assembleReaderCard(
  fields: ReaderCardFields & { mlkemPublicKey: string },
  signature: MessageSignature,
): ReaderCard {
  return {
    version: READER_CARD_VERSION,
    chainId: fields.chainId,
    address: fields.address,
    site: fields.site,
    mlkemKeySha3: fields.mlkemKeySha3,
    x25519PublicKey: fields.x25519PublicKey,
    issuedAt: fields.issuedAt,
    mlkemPublicKey: fields.mlkemPublicKey,
    signature,
  };
}

/**
 * Check a card against the ML-DSA-87 key the address holds on chain, and return the recipient it names. `sites` are
 * the hosts a card may name (this deployment's own). Throws REFUSED with the reason.
 */
export function verifyReaderCard(args: {
  card: ReaderCard;
  address: string;
  pqPublicKey: Uint8Array;
  sites: readonly string[];
}): SealRecipient {
  const c = args.card;
  if ((c as { version?: unknown } | null)?.version !== READER_CARD_VERSION) throw refused("unknown version");
  checkFields(c);
  if (c.address !== parseAddress(args.address).bech32) throw refused("it is for another address");
  if (!args.sites.includes(c.site)) throw refused(`it was made on ${c.site}, not here`);
  if (typeof c.mlkemPublicKey !== "string" || !/^[0-9a-f]+$/.test(c.mlkemPublicKey))
    throw refused("the ML-KEM-1024 key is malformed");
  const mlkem = unhex(c.mlkemPublicKey);
  if (mlkem.length !== MLKEM_PUBLIC_BYTES) throw refused("the ML-KEM-1024 key has the wrong size");
  if (hex(sha3_256(mlkem)) !== c.mlkemKeySha3) throw refused("the ML-KEM-1024 key is not the one it names");
  if (!c.signature.pq) throw refused("it is signed with the classical key only");
  try {
    verifyMessage({
      chainId: c.chainId,
      signer: c.address,
      data: readerCardText(c),
      signature: c.signature,
      pqPublicKey: args.pqPublicKey,
      requirePq: true,
    });
  } catch {
    throw refused("the signature does not match this address's keys on QoreChain");
  }
  return { mlkemPublicKey: mlkem, x25519PublicKey: unhex(c.x25519PublicKey) };
}

/**
 * A card checked against the address's ML-DSA-87 key read on both nodes at one block (the key must be proven), as a
 * sender's browser and our server check it. Returns the recipient and how the key was read.
 */
export async function readerCardRecipient(
  card: ReaderCard,
  address: string,
  sites: readonly string[],
  opts: ReadOpts = {},
): Promise<{ recipient: SealRecipient; check: NodeCheck }> {
  const snap = await snapshot(opts);
  const pq = await pqKeyAt(snap, address);
  if (!pq.registered || !pq.publicKey || !pq.possessionProven)
    throw new ChainError(
      "REFUSED",
      "This address has not proven a post-quantum key on QoreChain, so its reader card cannot be checked. Nothing was sent.",
    );
  return { recipient: verifyReaderCard({ card, address, pqPublicKey: pq.publicKey, sites }), check: snap.check };
}

/** Whether a card's keys are these keys (the holder's 12 words give the card in force). */
export function readerCardHolds(card: ReaderCard, keys: Pick<SealKeyPair, "mlkemPublicKey" | "x25519PublicKey">) {
  return card.mlkemPublicKey === hex(keys.mlkemPublicKey) && card.x25519PublicKey === hex(keys.x25519PublicKey);
}
