/**
 * Break the classical key (ARCHITECTURE 8s, W7.2). The demo on /judge and `tools/qday-check.mjs` share this file.
 *
 * A quantum computer that can run Shor's algorithm recovers an X25519 secret key from its public key. To show what that
 * does and does not open, the throwaway account on /judge publishes its X25519 secret on purpose (its ML-KEM-1024
 * secret is never published), and a line is sealed two ways:
 *  - classically, with the strongest pre-quantum design: X25519 key agreement, HKDF-SHA-256, AES-256-GCM. The stolen
 *    X25519 secret opens it;
 *  - as every Mizuhiki item is sealed: QoreSeal's hybrid envelope, whose key needs both the X25519 and the ML-KEM-1024
 *    shared secrets. With the stolen X25519 secret and anything in place of the ML-KEM-1024 secret, QoreSeal's own
 *    `open` refuses it.
 */
import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { generateSealKeys, isQoreSealError, open as qsOpen, type SealKeyPair } from "@qorechain/qoreseal";
import { CHAIN_ID } from "./seal";
import { fromUtf8, utf8 } from "./bytes";

const INFO = utf8("mzk:qday:classical-x25519-aes256gcm:v1");

/** A message sealed the classical way: the sender's one-time X25519 public key, the AES-GCM nonce and ciphertext. */
export interface ClassicalSealed {
  ephemeralPublicKey: Uint8Array;
  nonce: Uint8Array;
  ciphertext: Uint8Array;
}

const toBuf = (b: Uint8Array): ArrayBuffer => b.slice().buffer;

async function aesKey(shared: Uint8Array, ephemeralPublicKey: Uint8Array, recipient: Uint8Array): Promise<CryptoKey> {
  // The shared secret, bound to both public keys, as X25519 schemes do (salt = ephemeral || recipient).
  const salt = new Uint8Array([...ephemeralPublicKey, ...recipient]);
  const key = hkdf(sha256, shared, salt, INFO, 32);
  return crypto.subtle.importKey("raw", toBuf(key), "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** Seal `text` to an X25519 public key the classical way. */
export async function classicalSeal(text: string, recipientX25519: Uint8Array): Promise<ClassicalSealed> {
  const eph = x25519.utils.randomSecretKey();
  const ephemeralPublicKey = x25519.getPublicKey(eph);
  const shared = x25519.getSharedSecret(eph, recipientX25519);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const key = await aesKey(shared, ephemeralPublicKey, recipientX25519);
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv: toBuf(nonce) }, key, toBuf(utf8(text)));
  return { ephemeralPublicKey, nonce, ciphertext: new Uint8Array(ct) };
}

/** Open a classical seal with the X25519 secret key: what a thief holding the stolen half does. */
export async function classicalOpen(sealed: ClassicalSealed, x25519SecretKey: Uint8Array): Promise<string> {
  const recipient = x25519.getPublicKey(x25519SecretKey);
  const shared = x25519.getSharedSecret(x25519SecretKey, sealed.ephemeralPublicKey);
  const key = await aesKey(shared, sealed.ephemeralPublicKey, recipient);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: toBuf(sealed.nonce) }, key, toBuf(sealed.ciphertext));
  return fromUtf8(new Uint8Array(pt));
}

/** What QoreSeal answered when the thief tried a hybrid envelope with the stolen half. */
export interface BreakAttempt {
  opened: boolean;
  /** QoreSeal's own error code and message when it refused. */
  code: string | null;
  message: string | null;
  /** The plaintext, if it opened (it must not). */
  text: string | null;
}

/**
 * Try to open a Mizuhiki (QoreSeal hybrid) envelope as the thief can: with the stolen X25519 secret key and the
 * victim's real ML-KEM-1024 public key, and, since the ML-KEM-1024 secret is not theirs, a secret key of their own in
 * its place. With the real public key, QoreSeal finds the victim's entry (its recipient hint matches) and decapsulates;
 * the refusal is then the ML-KEM-1024 half itself, not a key that was never a reader. QoreSeal's `open` runs as is.
 */
export function breakWithClassicalHalf(args: {
  envelope: Uint8Array;
  purpose: string;
  x25519SecretKey: Uint8Array;
  /** The victim's ML-KEM-1024 public key (it is public: on chain). */
  mlkemPublicKey: Uint8Array;
  chainId?: string;
}): BreakAttempt {
  const own = generateSealKeys();
  const keys: SealKeyPair = {
    seed: own.seed,
    mlkemPublicKey: args.mlkemPublicKey,
    mlkemSecretKey: own.mlkemSecretKey,
    x25519PublicKey: x25519.getPublicKey(args.x25519SecretKey),
    x25519SecretKey: args.x25519SecretKey,
  };
  try {
    const pt = qsOpen({ chainId: args.chainId ?? CHAIN_ID, purpose: args.purpose, envelope: args.envelope, keys });
    return { opened: true, code: null, message: null, text: fromUtf8(pt) };
  } catch (e) {
    if (isQoreSealError(e))
      return { opened: false, code: (e as { code: string }).code, message: (e as Error).message, text: null };
    return { opened: false, code: "ERROR", message: (e as Error).message, text: null };
  }
}

export const hexOf = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
export const bytesOfHex = (h: string): Uint8Array =>
  Uint8Array.from(h.replace(/^0x/, "").match(/../g) ?? [], (x) => parseInt(x, 16));
