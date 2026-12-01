/**
 * "Change one byte, use the wrong key, replay it" (/judge, section 4). A sealed item is made here with `sealItem`, the
 * function every send in the product calls, for two readers whose keys this browser holds. Then it is opened the way
 * `openItem` opens everything in the product, after one byte was changed, with a key that is not a reader, and with
 * a purpose, chain or context it was not sealed for. Every refusal is reported twice: what the product's `openItem`
 * says, and the code and words QoreSeal itself raised underneath.
 *
 * Why not Aria's copy from section 1: only her key opens it, so a refusal there would prove nothing about the byte.
 * Here something does open it first, which is what makes a refusal mean something.
 */
import {
  CHAIN_ID,
  Purpose,
  fromUtf8,
  isMizuhikiError,
  openItem,
  sealItem,
  sha256Hex,
  utf8,
  type Sealed,
} from "@mizuhiki/core";
import {
  ENTRY_LENGTH,
  ML_KEM_1024_CIPHERTEXT_LENGTH,
  generateSealKeys,
  isQoreSealError,
  parseEnvelope,
  recipientOf,
  type SealKeyPair,
} from "@qorechain/qoreseal";

/** What is sealed: a message as the public page seals it, or an invoice note bound to its number as invoices are. */
export type SampleKind = "message" | "invoice";

export const KINDS: Record<SampleKind, { label: string; purpose: string; context: string | undefined; blurb: string }> =
  {
    message: {
      label: "A private message, as the public page seals it",
      purpose: Purpose.message,
      context: undefined,
      blurb: "Purpose mzk:msg, no context: the same call `sendSealed` makes.",
    },
    invoice: {
      label: "An invoice note, bound to its number as invoices are",
      purpose: Purpose.invoice("0007"),
      context: "INV-0007",
      blurb: "Purpose mzk:inv:0007 and context INV-0007: the same call the invoice code makes.",
    },
  };

export interface Sample {
  kind: SampleKind;
  purpose: string;
  context: string | undefined;
  text: string;
  sealed: Sealed;
  /** Two readers whose keys this browser holds, as Aria and a pass key are two readers of a real message. */
  readers: [SealKeyPair, SealKeyPair];
}

export function makeSample(kind: SampleKind, text: string): Sample {
  const readers: [SealKeyPair, SealKeyPair] = [generateSealKeys(), generateSealKeys()];
  const k = KINDS[kind];
  const sealed = sealItem({
    purpose: k.purpose,
    readers: readers.map(recipientOf),
    plaintext: utf8(text),
    anonymous: true,
    ...(k.context === undefined ? {} : { context: k.context }),
  });
  return { kind, purpose: k.purpose, context: k.context, text, sealed, readers };
}

// ---- where the bytes are -----------------------------------------------------------------------------------------

export interface Region {
  id: string;
  label: string;
  from: number;
  /** One past the last byte. */
  to: number;
  /** What the bytes are, in a few words. */
  what: string;
}

/** The parts of an envelope, from its own header (QoreSeal spec section 5), so a byte number can be named. */
export function regionsOf(envelope: Uint8Array): Region[] {
  const p = parseEnvelope(envelope);
  const width = ENTRY_LENGTH[p.mode];
  const n = p.entries.length;
  const nonce = p.nonce.length;
  const fixed = p.header.length - nonce - n * width;
  const out: Region[] = [
    { id: "magic", label: "Format marker", from: 0, to: 10, what: "magic bytes, version, algorithms, flags" },
    { id: "salt", label: "Salt", from: 10, to: 26, what: "mixed into every reader's key" },
    { id: "count", label: "Reader count", from: 26, to: fixed, what: "how many entries follow" },
  ];
  for (let i = 0; i < n; i++) {
    const at = fixed + i * width;
    const hint = p.entries[i]?.hint.length ?? 16;
    const who = `reader ${i + 1}`;
    out.push(
      {
        id: `hint${i}`,
        label: `Hint of ${who}`,
        from: at,
        to: at + hint,
        what: "blank: the envelope names no readers",
      },
      {
        id: `kem${i}`,
        label: `Key capsule of ${who}`,
        from: at + hint,
        to: at + hint + ML_KEM_1024_CIPHERTEXT_LENGTH,
        what: "ML-KEM-1024 ciphertext",
      },
      {
        id: `wrap${i}`,
        label: `Wrapped data key of ${who}`,
        from: at + hint + ML_KEM_1024_CIPHERTEXT_LENGTH,
        to: at + width,
        what: p.mode === "hybrid" ? "X25519 share and the wrapped data key" : "the wrapped data key",
      },
    );
  }
  out.push(
    {
      id: "nonce",
      label: "Nonce",
      from: p.header.length - nonce,
      to: p.header.length,
      what: "for the message's cipher",
    },
    {
      id: "cipher",
      label: "Sealed message",
      from: p.header.length,
      to: envelope.length - 16,
      what: "AES-256-GCM ciphertext",
    },
    { id: "tag", label: "Authentication tag", from: envelope.length - 16, to: envelope.length, what: "16-byte check" },
  );
  return out.filter((r) => r.to > r.from);
}

export const regionAt = (regions: Region[], at: number): Region | undefined =>
  regions.find((r) => at >= r.from && at < r.to);

/** A copy with one bit of one byte flipped: the smallest change there is. */
export function flipByte(bytes: Uint8Array, at: number): Uint8Array {
  if (!Number.isInteger(at) || at < 0 || at >= bytes.length) throw new RangeError("there is no such byte");
  const out = Uint8Array.from(bytes);
  out[at] = (out[at] ?? 0) ^ 1;
  return out;
}

// ---- opening ----------------------------------------------------------------------------------------------------

/** One attempt to open, with what the product said and what QoreSeal said underneath. */
export type Attempt =
  | { opened: true; text: string }
  | {
      opened: false;
      /** The product's own error code, from `openItem`. */
      code: string;
      /** Its words for a person. */
      message: string;
      /** QoreSeal's code and its own message; absent when the failure was not QoreSeal's. */
      qoreseal: { code: string; message: string } | null;
    };

export interface OpenAs {
  keys: SealKeyPair;
  purpose?: string;
  context?: string | undefined;
  /** Leave the context out even if the sample has one. */
  noContext?: boolean;
  chainId?: string;
}

/** Open `envelope` as `sample` is meant to be opened, with the changes in `how`. Never throws. */
export function tryOpen(sample: Sample, envelope: Uint8Array, how: OpenAs): Attempt {
  const context = how.noContext ? undefined : "context" in how ? how.context : sample.context;
  try {
    const plain = openItem({
      purpose: how.purpose ?? sample.purpose,
      envelope,
      keys: how.keys,
      ...(context === undefined ? {} : { context }),
      ...(how.chainId ? { chainId: how.chainId } : {}),
    });
    return { opened: true, text: fromUtf8(plain) };
  } catch (e) {
    if (!isMizuhikiError(e)) return { opened: false, code: "ERROR", message: (e as Error).message, qoreseal: null };
    const c = e.cause;
    return {
      opened: false,
      code: e.code,
      message: e.message,
      qoreseal: isQoreSealError(c) ? { code: c.code, message: c.message } : null,
    };
  }
}

// ---- the three tests ---------------------------------------------------------------------------------------------

export interface Replay {
  id: string;
  title: string;
  /** What is different from how it was sealed, in a line. */
  asIf: string;
  how: OpenAs;
}

/** The replays: reader 1's own, correct key, with one thing about the use changed. */
export function replaysFor(sample: Sample): Replay[] {
  const key = sample.readers[0];
  const out: Replay[] = [];
  if (sample.kind === "message") {
    out.push(
      {
        id: "file",
        title: "As a file",
        asIf: `purpose ${Purpose.file} instead of ${sample.purpose}`,
        how: { keys: key, purpose: Purpose.file },
      },
      {
        id: "paynote",
        title: "As a payment note",
        asIf: `purpose ${Purpose.payNote}`,
        how: { keys: key, purpose: Purpose.payNote },
      },
      {
        id: "room",
        title: "As a message in a room",
        asIf: `purpose ${Purpose.room("deal-room-42")}`,
        how: { keys: key, purpose: Purpose.room("deal-room-42") },
      },
      {
        id: "context",
        title: "With a context nobody sealed in",
        asIf: "context INV-0007 attached; the message was sealed with none",
        how: { keys: key, context: "INV-0007" },
      },
    );
  } else {
    out.push(
      {
        id: "number",
        title: "As another invoice number",
        asIf: "context INV-0008 instead of INV-0007",
        how: { keys: key, context: "INV-0008" },
      },
      {
        id: "nonumber",
        title: "With no invoice number",
        asIf: "no context at all",
        how: { keys: key, noContext: true },
      },
      {
        id: "otherInvoice",
        title: "As another invoice",
        asIf: `purpose ${Purpose.invoice("0008")} instead of ${sample.purpose}`,
        how: { keys: key, purpose: Purpose.invoice("0008") },
      },
      {
        id: "message",
        title: "As a message",
        asIf: `purpose ${Purpose.message}`,
        how: { keys: key, purpose: Purpose.message },
      },
    );
  }
  out.push({
    id: "chain",
    title: "On another network",
    asIf: "chain id qorechain-vladi (mainnet) instead of qorechain-diana",
    how: { keys: key, chainId: "qorechain-vladi" },
  });
  return out;
}

/** The chain id everything here is sealed under. */
export const SEALED_UNDER = CHAIN_ID;

export interface Sweep {
  total: number;
  opened: number;
  /** Refusals by the product's code. */
  byCode: Record<string, number>;
  /** Per region: how many of its bytes were tried, and how many were refused. */
  byRegion: { region: Region; tried: number; refused: number }[];
}

/**
 * Flip every byte of the envelope, one at a time, and try to open each with reader 1's key. Yields to the browser
 * between slices so the page stays usable, reports progress, and stops when `cancelled()` says so (it returns null).
 */
export async function sweepEveryByte(
  sample: Sample,
  onProgress: (done: number, total: number) => void,
  cancelled: () => boolean,
): Promise<Sweep | null> {
  const env = sample.sealed.envelope;
  const regions = regionsOf(env);
  const byRegion = regions.map((region) => ({ region, tried: 0, refused: 0 }));
  const byCode: Record<string, number> = {};
  let opened = 0;
  const SLICE_MS = 40;
  let sliceStart = performance.now();
  for (let i = 0; i < env.length; i++) {
    const r = tryOpen(sample, flipByte(env, i), { keys: sample.readers[0] });
    const row = byRegion.find((x) => i >= x.region.from && i < x.region.to);
    if (row) row.tried++;
    if (r.opened) opened++;
    else {
      byCode[r.code] = (byCode[r.code] ?? 0) + 1;
      if (row) row.refused++;
    }
    if (performance.now() - sliceStart > SLICE_MS) {
      onProgress(i + 1, env.length);
      await new Promise((res) => setTimeout(res, 0));
      if (cancelled()) return null;
      sliceStart = performance.now();
    }
  }
  onProgress(env.length, env.length);
  return { total: env.length, opened, byCode, byRegion };
}

/** The envelope's id (its SHA-256), which is what the receipt shows and the knot is drawn from. */
export const idOf = (envelope: Uint8Array): string => sha256Hex(envelope);
