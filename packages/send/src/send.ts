/**
 * Sealing a message and files to a checked recipient, and dropping them in the recipient's inbox. The steps of the
 * app's `sendSealed` (apps/web/src/lib/send.ts) for an anonymous sender, in the same order:
 *  1. the recipient is checked again if it was checked a while ago (an owner may have rotated a key or removed a reader
 *     while the sender was typing);
 *  2. each file is encrypted in 4 MiB pieces on this device and the ciphertext uploaded;
 *  3. one envelope holding the text, the contact line and each file's key and facts is sealed to the owner and to
 *     the readers the owner's page adds, with no recipient hints;
 *  4. the anti-spam stamp is solved for that exact envelope;
 *  5. the envelope is dropped, and the server's answer must name the hash that was sealed.
 * Nothing unsealed leaves the device at any step.
 */
import {
  Purpose,
  encryptFile,
  sealItem,
  solvePowAsync,
  toBase64Url,
  utf8,
  type FileFacts,
  type ReplyAddress,
} from "@mizuhiki/core";
import type { SendApi } from "./api";
import { SendError, asSendError } from "./errors";
import {
  CHAIN,
  parseRecipientAddress,
  resolveAddress,
  resolveRecipient,
  type ChainReads,
  type Recipient,
} from "./resolve";

const MB = 1024 * 1024;
/** The longest text one message may hold (the app's message box). */
export const MAX_TEXT_CHARS = 20_000;
/** The longest contact line (the app's "name or how to reach you"). */
export const MAX_CONTACT_CHARS = 200;
/** A recipient checked longer ago than this is checked again before sealing. */
export const FRESH_MS = 30_000;

/** What the owner's inbox reads from a message (the app's MessagePayload, for an anonymous sender). */
export interface MessagePayload {
  v: 1;
  kind: "message";
  text: string;
  contact: string;
  files: FileFacts[];
  sentAt: string;
  replyTo?: ReplyAddress;
}

export type SendStep = "keys" | "files" | "seal" | "stamp" | "send";
export const SEND_STEP_LABEL: Record<SendStep, string> = {
  keys: "Reading the sealing key from QoreChain",
  files: "Sealing your files in pieces",
  seal: "Sealing it so only they can open it",
  stamp: "Passing the anti-spam check",
  send: "Uploading the sealed copy",
};

export interface SendFile {
  name: string;
  /** A media type; "application/octet-stream" when unknown. */
  type?: string;
  source: Blob | Uint8Array;
}

export interface SendArgs {
  api: SendApi;
  to: Recipient;
  /** Reads of QoreChain, for the second check and the one before it; the real ones by default. */
  chain?: ChainReads;
  text?: string;
  contact?: string;
  files?: SendFile[];
  onStep?: (step: SendStep, progress: number) => void;
  signal?: AbortSignal;
  /** See ResolveOptions.onOneNode. */
  onOneNode?: (q: { missing: string }) => Promise<boolean>;
}

/** What a sender holds afterwards. Plain data: it can be printed, stored or sent as JSON. */
export interface Receipt {
  /** SHA-256 of the sealed envelope, hex: the item's id everywhere. */
  hash: string;
  to: { name: string; address: string; displayName: string };
  /** How many keys can open it: the owner, plus any reader the owner's page adds. */
  readers: number;
  files: number;
  /** Sealed bytes: the envelope and every file piece. */
  bytes: number;
  /** When the server deletes its sealed copy. */
  expiresAt: string;
  /** How the owner's keys were read: how many QoreChain nodes agreed, at which block. */
  keysChecked: { nodes: 1 | 2; block: number };
  /** The version of the owner's signed page the readers came from (0 for an address given directly). */
  pageVersion: number;
  /**
   * "hybrid": ML-KEM-1024 and X25519; "reader": the same, to the reader card an address signed (W8.2); "mlkem":
   * ML-KEM-1024 alone, to an address's registered key (W7.3).
   */
  mode: "hybrid" | "mlkem" | "reader";
}

/** The receipt's line for how the keys were checked (the app's wording). */
export function keysCheckedLine(c: Receipt["keysChecked"]): string {
  const at = c.block.toLocaleString("en-US");
  return c.nodes === 2
    ? `On both QoreChain nodes at block ${at}`
    : `On one QoreChain node at block ${at}: the other did not answer and you chose to go on`;
}

/** The problems with what is about to be sent, found before anything leaves the device. Empty when it can go. */
export function checkInput(
  to: Pick<Recipient, "name" | "limits" | "via">,
  input: Pick<SendArgs, "text" | "contact" | "files">,
): string[] {
  const problems: string[] = [];
  const text = input.text ?? "";
  const files = input.files ?? [];
  if (!text.trim() && files.length === 0) problems.push("Write a note or add a file.");
  if (text.length > MAX_TEXT_CHARS)
    problems.push(`The message is longer than ${MAX_TEXT_CHARS.toLocaleString("en-US")} characters.`);
  if ((input.contact ?? "").length > MAX_CONTACT_CHARS)
    problems.push(`The contact line is longer than ${String(MAX_CONTACT_CHARS)} characters.`);
  const who = to.name ? `@${to.name}` : "this address";
  if (files.length > 0 && !to.limits.allowFiles)
    problems.push(
      to.via === "address"
        ? "An address given directly takes a message without files."
        : `${who} does not take files on their page.`,
    );
  const max = to.limits.maxFileMB * MB;
  for (const f of files) {
    const size = f.source instanceof Uint8Array ? f.source.length : f.source.size;
    if (size > max) problems.push(`“${f.name}” is larger than the ${String(to.limits.maxFileMB)} MB ${who} accepts.`);
  }
  return problems;
}

export async function sendSealed(args: SendArgs): Promise<Receipt> {
  const { api, signal } = args;
  // An object, not a boolean: the flag is set inside upload callbacks.
  const uploaded = { pieces: false };
  const step = (s: SendStep, p: number) => args.onStep?.(s, p);
  try {
    const problems = checkInput(args.to, args);
    if (problems.length > 0) throw new SendError("usage", `${problems.join(" ")} Nothing left this device.`);
    if (!(globalThis.crypto as Crypto | undefined)?.subtle)
      throw new SendError(
        "usage",
        "This environment has no Web Crypto, so nothing can be sealed. Nothing left this device.",
      );

    step("keys", 0.05);
    let to = args.to;
    if (Date.now() - to.checkedAt > FRESH_MS) {
      const again = await (to.via === "address" ? resolveAddress : resolveRecipient)(
        api,
        to.via === "address" ? to.address : to.name,
        {
          chain: args.chain ?? CHAIN,
          ...(signal ? { signal } : {}),
          ...(args.onOneNode ? { onOneNode: args.onOneNode } : {}),
        },
      );
      if (again.address !== to.address)
        throw new SendError(
          "refused",
          `@${to.name} now belongs to a different account than the one this was started for. Nothing left this device.`,
        );
      // The limits the owner has now apply to what is about to be sent.
      const now = checkInput(again, args);
      if (now.length > 0) throw new SendError("usage", `${now.join(" ")} Nothing left this device.`);
      to = again;
    }
    signal?.throwIfAborted();

    const cfg = await api.get<{ powBits: number; chunkBytes: number; maxChunks: number }>(
      "/drop/config",
      signal ? { signal } : {},
    );
    const files = args.files ?? [];
    const total = files.reduce((n, f) => n + (f.source instanceof Uint8Array ? f.source.length : f.source.size), 0);
    const facts: FileFacts[] = [];
    const chunks: string[] = [];
    let pieceBytes = 0;
    if (files.length > 0) {
      step("files", 0.1);
      let done = 0;
      for (const file of files) {
        const f = await encryptFile({
          source: file.source,
          name: file.name,
          type: file.type ?? "",
          maxBytes: to.limits.maxFileMB * MB,
          ...(signal ? { signal } : {}),
          onChunk: async (c) => {
            await api.put("/blobs", c.bytes, signal ? { signal } : {});
            uploaded.pieces = true;
            pieceBytes += c.bytes.length;
            chunks.push(c.hash);
          },
          onProgress: (d) => step("files", 0.1 + 0.55 * ((done + d) / Math.max(1, total))),
        });
        done += f.size;
        facts.push(f);
      }
    }
    if (chunks.length > cfg.maxChunks)
      throw new SendError(
        "usage",
        "These files are too large to send at once. Send fewer at a time.",
        uploaded.pieces ? "pieces" : "nothing",
      );

    step("seal", 0.7);
    const payload: MessagePayload = {
      v: 1,
      kind: "message",
      text: args.text ?? "",
      contact: (args.contact ?? "").trim(),
      files: facts,
      sentAt: new Date().toISOString(),
    };
    // The owner's page is checked again for removed readers right now: a pass revoked a moment ago must not be sealed to.
    // An address given directly has no page and no page readers.
    const floorNow = to.via === "address" ? { version: 0 } : await (args.chain ?? CHAIN).pageFloor(to.address);
    if (to.pageVersion < floorNow.version)
      throw new SendError(
        "retry",
        "The page this was checked against is older than the one its owner last recorded on QoreChain, so nothing was sealed. Try again in a minute.",
        uploaded.pieces ? "pieces" : "nothing",
      );
    const sealed = sealItem({
      purpose: Purpose.message,
      readers: [to.owner, ...to.extraReaders],
      plaintext: utf8(JSON.stringify(payload)),
      anonymous: true,
      // A reader card names both keys, so it is sealed hybrid like a Mizuhiki card.
      mode: to.mode === "mlkem" ? "mlkem" : "hybrid",
    });

    step("stamp", 0.84);
    const pow = await solvePowAsync(to.address, sealed.hash, cfg.powBits, signal);
    step("send", 0.92);
    const r = await api.post<{ hash: string; expiresAt: string; readers: number }>(
      `/drop/${to.address}`,
      { envelope: toBase64Url(sealed.envelope), kind: "message", chunks, pow },
      signal ? { signal } : {},
    );
    if (r.hash !== sealed.hash)
      throw new SendError(
        "rejected",
        "The server stored something other than what was sealed. Do not trust a receipt for it.",
        "pieces",
      );
    return {
      hash: r.hash,
      to: { name: to.name, address: to.address, displayName: to.displayName },
      readers: sealed.readers,
      files: facts.length,
      bytes: sealed.envelope.length + pieceBytes,
      expiresAt: r.expiresAt,
      keysChecked: { nodes: to.keyCheck.nodes, block: Number(to.keyCheck.height) },
      pageVersion: to.pageVersion,
      mode: to.mode ?? "hybrid",
    };
  } catch (e) {
    throw asSendError(
      e,
      "This could not be sealed and sent. Nothing was sent.",
      uploaded.pieces ? "pieces" : "nothing",
    );
  }
}

/** Check @name and send in one call: the library's front door. */
export async function sendTo(
  api: SendApi,
  name: string,
  input: Pick<SendArgs, "text" | "contact" | "files" | "onStep" | "signal" | "chain" | "onOneNode">,
): Promise<Receipt> {
  input.onStep?.("keys", 0.02);
  const o = {
    ...(input.chain ? { chain: input.chain } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.onOneNode ? { onOneNode: input.onOneNode } : {}),
  };
  // An @name goes through its signed page; a qor1… or 0x… address straight to its keys on QoreChain (W7.3).
  const to = parseRecipientAddress(name) ? await resolveAddress(api, name, o) : await resolveRecipient(api, name, o);
  return sendSealed({ api, to, ...input });
}
