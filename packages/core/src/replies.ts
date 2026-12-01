/**
 * Replies to anonymous senders (ARCHITECTURE 8n).
 *
 * A visitor with no account makes one random 32-byte seed in their browser. Everything they need derives from it:
 * a QoreSeal key pair the owner seals the reply to, and an unguessable status id. The seed lives only in the private
 * status link's fragment (after `#`), which browsers never send to a server. The key pair's public half travels
 * inside the sealed message, so only the owner reads it. The server learns the status id (it has to look the status up)
 * and the hash of it; it never sees the seed, the key pair or any reply in the clear.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import {
  ML_KEM_1024_PUBLIC_KEY_LENGTH,
  X25519_KEY_LENGTH,
  recipientOf,
  sealKeysFromSeed,
  validateMlkemPublicKey,
  validateX25519PublicKey,
  type SealKeyPair,
  type SealRecipient,
} from "@qorechain/qoreseal";
import { z } from "zod";
import { concatBytes, fromBase64Url, randomBytes, sha256Hex, toBase64Url, toHex, utf8 } from "./bytes";
import { MizuhikiError } from "./errors";

/** A status id: 128 bits as 32 lowercase hex characters. */
export const STATUS_ID_RE = /^[0-9a-f]{32}$/;

/**
 * The drops an anonymous sender may keep a status link for: a message, files uploaded to a file request, and the
 * answers to a form (ARCHITECTURE 8n). Every other kind of drop is something an account sends, or the owner files
 * for themselves, and takes none.
 */
export const STATUS_KINDS = ["message", "filedrop", "form"] as const;
export type StatusKind = (typeof STATUS_KINDS)[number];
export const isStatusKind = (kind: string): kind is StatusKind => (STATUS_KINDS as readonly string[]).includes(kind);
const SEED_B64_RE = /^[A-Za-z0-9_-]{43}$/;
const ADDRESS_RE = /^qor1[02-9ac-hj-np-z]{38}$/;

const KEY_DOMAIN = "mzk:reply-key:v1\n";
const ID_DOMAIN = "mzk:reply-id:v1\n";

/** A fresh status seed: 32 random bytes, made in the visitor's browser. */
export function newReplySeed(): Uint8Array {
  return randomBytes(32);
}

function requireSeed(seed: Uint8Array): void {
  if (seed.length !== 32) throw new MizuhikiError("INVALID_INPUT", "This link's key is damaged.");
}

/** The key pair replies are sealed to. Domain-separated from the status id, so neither reveals the other. */
export function replyKeys(seed: Uint8Array): SealKeyPair {
  requireSeed(seed);
  return sealKeysFromSeed(sha256(concatBytes(utf8(KEY_DOMAIN), seed)));
}

/** The status id: what the server is told, and what the link's path carries. */
export function replyStatusId(seed: Uint8Array): string {
  requireSeed(seed);
  return toHex(sha256(concatBytes(utf8(ID_DOMAIN), seed)).subarray(0, 16));
}

/** What the server stores in place of the id, so a copy of its database holds no usable link. */
export function statusIdHash(id: string): string {
  return sha256Hex(utf8(id));
}

/**
 * What the sealed message carries so the owner can answer: the status id and the reply key's public half. The owner's
 * device reads it after opening the message; the server never sees it.
 */
export const ReplyAddressSchema = z.object({
  v: z.literal(1),
  id: z.string().regex(STATUS_ID_RE),
  mlkem: z.string().max(2400),
  x25519: z.string().max(64),
});
export type ReplyAddress = z.infer<typeof ReplyAddressSchema>;

export function replyAddress(seed: Uint8Array): ReplyAddress {
  const k = replyKeys(seed);
  return {
    v: 1,
    id: replyStatusId(seed),
    mlkem: toBase64Url(k.mlkemPublicKey),
    x25519: toBase64Url(k.x25519PublicKey),
  };
}

/**
 * The recipient to seal a reply to, read from a message's reply address. Both keys are validated (length and, for
 * ML-KEM-1024, the FIPS 203 encapsulation-key check), so a malformed address is refused before anything is sealed.
 */
export function recipientOfAddress(raw: unknown): { recipient: SealRecipient; id: string } {
  const a = ReplyAddressSchema.safeParse(raw);
  if (!a.success) throw new MizuhikiError("INVALID_INPUT", "This reply address is damaged. Nothing was sealed.");
  try {
    const mlkem = fromBase64Url(a.data.mlkem);
    const x25519 = fromBase64Url(a.data.x25519);
    if (mlkem.length !== ML_KEM_1024_PUBLIC_KEY_LENGTH || x25519.length !== X25519_KEY_LENGTH)
      throw new Error("length");
    validateMlkemPublicKey(mlkem);
    validateX25519PublicKey(x25519);
    return { recipient: { mlkemPublicKey: mlkem, x25519PublicKey: x25519 }, id: a.data.id };
  } catch (e) {
    throw new MizuhikiError("INVALID_INPUT", "This reply address is damaged. Nothing was sealed.", { cause: e });
  }
}

/** The recipient for a seed, for tests and for the visitor's own checks. */
export function replyRecipient(seed: Uint8Array): SealRecipient {
  return recipientOf(replyKeys(seed));
}

/** What the owner signs over a reply: this reply, for this status, answering that message. */
export interface ReplySignature {
  /** `statusIdHash(id)`. */
  status: string;
  /** The reply envelope's hash. */
  envelope: string;
  /** The hash of the message it answers. */
  inReplyTo: string;
  at: string;
}

/** The status link's path and fragment. The fragment is the only part that holds the seed. */
export function statusLink(origin: string, seed: Uint8Array, owner: string): string {
  requireSeed(seed);
  return `${origin.replace(/\/+$/, "")}/status/${replyStatusId(seed)}#k=${toBase64Url(seed)}&o=${owner}`;
}

/**
 * Read a status link's fragment ("#k=<seed>&o=<owner>"): the seed, and the account the visitor wrote to (so a reply
 * signed by anyone else is refused). Null when it is incomplete or damaged.
 */
export function parseStatusFragment(fragment: string): { seed: Uint8Array; owner: string } | null {
  const p = new URLSearchParams(fragment.replace(/^#/, ""));
  const k = p.get("k");
  const o = p.get("o");
  if (!k || !SEED_B64_RE.test(k) || !o || !ADDRESS_RE.test(o)) return null;
  try {
    const seed = fromBase64Url(k);
    return seed.length === 32 ? { seed, owner: o } : null;
  } catch {
    return null;
  }
}
