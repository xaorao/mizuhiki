/**
 * What /judge shows of the copy our server stored for a message: facts computed here from the bytes our API returned,
 * never from a claim. The copy is a QoreSeal envelope; only the recipient's keys open it.
 */
import { Purpose, envelopeFacts, openItem, passReaders, sha256Hex, utf8, type Manifest } from "@mizuhiki/core";
import { generateSealKeys } from "@qorechain/qoreseal";
import { entropyBitsPerByte, plaintextTrace } from "./bytes";

export interface StoredAnalysis {
  size: number;
  /** SHA-256 of the stored bytes, computed here. */
  sha256: string;
  /** It is the id on the receipt. */
  hashMatches: boolean;
  /** Where the message (or a run of it) appears in the stored bytes: null when nowhere. */
  trace: ReturnType<typeof plaintextTrace>;
  entropy: { stored: number; plain: number };
  /** The envelope's own header, which anyone can read; null when the bytes are not an envelope at all. */
  header: { readers: number; anonymous: boolean } | null;
  /** Opening it with a key that is not the recipient's. */
  stranger: { opened: boolean; message: string };
}

/** The envelope's own header, or null when the bytes are not an envelope. */
function headerOf(stored: Uint8Array): StoredAnalysis["header"] {
  try {
    const f = envelopeFacts(stored);
    return { readers: f.readers, anonymous: f.anonymous };
  } catch {
    return null;
  }
}

/** Analyse `stored` (fetched from the API) against the text that was sealed and the id on the receipt. */
export function analyseStored(stored: Uint8Array, plainText: string, receiptHash: string): StoredAnalysis {
  const plain = utf8(plainText);
  const sha256 = sha256Hex(stored);
  const header = headerOf(stored);
  let stranger: StoredAnalysis["stranger"];
  try {
    openItem({ purpose: Purpose.message, envelope: stored, keys: generateSealKeys() });
    stranger = { opened: true, message: "A key made a moment ago opened it." };
  } catch (e) {
    stranger = { opened: false, message: e instanceof Error ? e.message : "It did not open." };
  }
  return {
    size: stored.length,
    sha256,
    hashMatches: sha256 === receiptHash,
    trace: plaintextTrace(stored, plain),
    entropy: { stored: entropyBitsPerByte(stored), plain: entropyBitsPerByte(plain) },
    header,
    stranger,
  };
}

/**
 * The readers a message to this page must be sealed to besides its owner, from the owner's own signed page: the
 * labels of the pass keys that cover messages at `at`. The sender seals to exactly these (lib/passKeys.ts), so the
 * envelope's reader count must be one more than this list.
 */
export function passLabelsFor(m: Pick<Manifest, "periodKeys">, at: Date): string[] {
  return m.periodKeys.filter((k) => passReaders({ periodKeys: [k] }, "messages", at).length > 0).map((k) => k.label);
}
