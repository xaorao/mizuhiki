/**
 * Opening inbox items on this device, and the encrypted local cache of what
 * has been opened (so search runs locally and reopening is instant). The cache
 * key is derived from the owner's own sealing seed with HKDF, so the cached
 * plaintext is unreadable without the unlocked account.
 */
import {
  Purpose,
  ab,
  fromUtf8,
  openItem,
  randomBytes,
  recipientOfAddress,
  utf8,
  type AnswerValue,
  type FileFacts,
} from "@mizuhiki/core";
import type { SealKeyPair } from "@qorechain/qoreseal";
import type { Account } from "@/account/AccountProvider";
import { api } from "@/lib/api";
import { idb } from "@/lib/idb";

export interface InboxRow {
  id: string;
  type: "envelope" | "payment" | "request";
  kind: string;
  envelope: string | null;
  size: number;
  readers: number;
  at: string;
  read: boolean;
  archived: boolean;
  ref: string | null;
  /** A file request upload that arrived after its deadline (late uploads allowed). */
  late?: boolean;
  /** An anonymous message whose sender left a status link: the owner can answer it (ARCHITECTURE 8n). */
  reply?: { count: number };
  sender: { address: string; name: string | null; how: "signed" | "payment" | "request" } | null;
  /** The sender's signature record; checked again on this device against QoreChain. */
  senderSig: unknown;
  /** For sent items: who it went to. */
  to: { address: string; name: string | null } | null;
  /** Sent box, kind "anonreply": the kind and ref of the message it answers, whose private link opens it. */
  original?: { kind: string; ref: string | null } | null;
  payment: { txHash: string; denom: string; amount: string; memo: string } | null;
  expiresAt: string | null;
}

export interface OpenedMessage {
  kind: "message";
  text: string;
  contact: string;
  files: FileFacts[];
  sentAt: string;
  from?: string;
  inReplyTo?: string;
  quote?: string;
  forwardedBy?: string;
  originalFrom?: string;
  forwardNote?: string;
  link?: string;
  /** An upload to one of your file requests: which one, and its title as the uploader saw it. */
  request?: { id: string; title: string };
  /** An anonymous sender's reply address (validated before any reply is sealed to it). */
  replyTo?: unknown;
}

export interface OpenedNote {
  kind: "paynote";
  note: string;
  from?: string;
}

export interface OpenedForm {
  kind: "form";
  formId: string;
  formVersion: number;
  answers: Record<string, AnswerValue>;
  files: Record<string, FileFacts[]>;
  ending: string;
  submittedAt: string;
  /** A respondent's reply address, when they kept a private status link (validated before any reply is sealed). */
  replyTo?: unknown;
}

export type Opened = OpenedMessage | OpenedNote | OpenedForm;

const PURPOSE_BY_KIND: Record<string, string> = {
  message: Purpose.message,
  reply: Purpose.message,
  invoice: Purpose.message,
  filedrop: Purpose.message,
  paynote: Purpose.payNote,
  payment: Purpose.payNote,
};

export function purposeFor(row: Pick<InboxRow, "kind" | "ref">): string | undefined {
  if (row.kind === "form") {
    const id = /^form:([A-Za-z0-9_-]{1,40})$/.exec(row.ref ?? "")?.[1];
    return id ? Purpose.form(id) : undefined;
  }
  return PURPOSE_BY_KIND[row.kind];
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const isRequestRef = (v: unknown): v is { id: string; title: string } =>
  typeof v === "object" &&
  v !== null &&
  typeof (v as { id?: unknown }).id === "string" &&
  typeof (v as { title?: unknown }).title === "string";

/** Fetch an envelope and open it here. Throws MizuhikiError with a plain message on failure. */
export async function openRow(account: Account, row: InboxRow): Promise<Opened> {
  return openRowWith(account.keys.seal, row);
}

/** Open with any key the item was sealed to (the owner's, or a pass key). */
export async function openRowWith(
  keys: SealKeyPair,
  row: Pick<InboxRow, "kind" | "ref" | "envelope" | "at" | "original">,
): Promise<Opened> {
  if (!row.envelope) throw new Error("This item has no sealed part.");
  if (row.kind === "anonreply") return openAnonReply(keys, { ...row, envelope: row.envelope });
  const purpose = purposeFor(row);
  if (!purpose) throw new Error("This kind of item opens in its own section.");
  const bytes = await api.blob(row.envelope);
  return parseOpened(row, purpose, openItem({ purpose, envelope: bytes, keys }));
}

/**
 * A reply you sealed to an anonymous sender's private link (ARCHITECTURE 8n). It is sealed to you too, under the
 * status id that only the message it answers holds, so that message is opened first to read the id.
 */
async function openAnonReply(
  keys: SealKeyPair,
  row: Pick<InboxRow, "kind" | "ref" | "at" | "original"> & { envelope: string },
): Promise<Opened> {
  const answered = /^re:([0-9a-f]{64})$/.exec(row.ref ?? "")?.[1];
  const gone = "The message this reply answers is no longer stored, so the reply cannot be opened here.";
  if (!answered || !row.original) throw new Error(gone);
  const first = await openRowWith(keys, {
    kind: row.original.kind,
    ref: row.original.ref,
    envelope: answered,
    at: row.at,
  }).catch(() => {
    throw new Error(gone);
  });
  const address = first.kind === "message" || first.kind === "form" ? first.replyTo : undefined;
  if (address === undefined) throw new Error("The message this reply answers has no private link to open it with.");
  const purpose = Purpose.reply(recipientOfAddress(address).id);
  return parseOpened(row, purpose, openItem({ purpose, envelope: await api.blob(row.envelope), keys }));
}

/** Read an opened item's plaintext into its shape. */
export function parseOpened(row: Pick<InboxRow, "kind" | "ref" | "at">, purpose: string, plain: Uint8Array): Opened {
  const json = JSON.parse(fromUtf8(plain)) as Record<string, unknown>;
  if (row.kind === "form") {
    const formId = /^form:([A-Za-z0-9_-]{1,40})$/.exec(row.ref ?? "")?.[1] ?? "";
    return {
      kind: "form",
      formId,
      formVersion: typeof json.formVersion === "number" ? json.formVersion : 0,
      answers: (json.answers ?? {}) as Record<string, AnswerValue>,
      files: (json.files ?? {}) as Record<string, FileFacts[]>,
      ending: str(json.ending),
      submittedAt: str(json.submittedAt) || row.at,
      ...(typeof json.replyTo === "object" && json.replyTo !== null ? { replyTo: json.replyTo } : {}),
    };
  }
  if (purpose === Purpose.payNote)
    return {
      kind: "paynote",
      note: str(json.note),
      ...(typeof json.from === "string" ? { from: json.from } : {}),
    };
  return {
    kind: "message",
    text: str(json.text),
    contact: str(json.contact),
    files: Array.isArray(json.files) ? (json.files as FileFacts[]) : [],
    sentAt: str(json.sentAt) || row.at,
    ...(typeof json.from === "string" ? { from: json.from } : {}),
    ...(typeof json.inReplyTo === "string" ? { inReplyTo: json.inReplyTo } : {}),
    ...(typeof json.quote === "string" ? { quote: json.quote } : {}),
    ...(typeof json.forwardedBy === "string" ? { forwardedBy: json.forwardedBy } : {}),
    ...(typeof json.originalFrom === "string" ? { originalFrom: json.originalFrom } : {}),
    ...(typeof json.forwardNote === "string" ? { forwardNote: json.forwardNote } : {}),
    ...(typeof json.link === "string" ? { link: json.link } : {}),
    ...(isRequestRef(json.request) ? { request: { id: json.request.id, title: json.request.title } } : {}),
    ...(typeof json.replyTo === "object" && json.replyTo !== null ? { replyTo: json.replyTo } : {}),
  };
}

// ---- encrypted local cache --------------------------------------------------

async function cacheKey(account: Account): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", ab(account.keys.seal.seed), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: ab(utf8("mzk:inbox-cache:v1")), info: ab(utf8(account.owner.address)) },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

const storeKey = (a: Account) => `inbox-cache:${a.owner.address}`;

export async function readCache(account: Account): Promise<Record<string, Opened>> {
  const blob = await idb.get<{ iv: Uint8Array; ct: Uint8Array }>(storeKey(account)).catch(() => undefined);
  if (!blob) return {};
  try {
    const key = await cacheKey(account);
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: ab(blob.iv) }, key, ab(blob.ct));
    return JSON.parse(new TextDecoder().decode(pt)) as Record<string, Opened>;
  } catch {
    return {};
  }
}

export async function writeCache(account: Account, data: Record<string, Opened>): Promise<void> {
  const key = await cacheKey(account);
  const iv = randomBytes(12);
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: ab(iv) }, key, ab(utf8(JSON.stringify(data)))),
  );
  await idb.set(storeKey(account), { iv, ct });
}

export function searchText(o: Opened): string {
  if (o.kind === "form") return Object.values(o.answers).flat().join(" ");
  return o.kind === "message" ? `${o.text} ${o.contact} ${o.files.map((f) => f.name).join(" ")}` : o.note;
}

export const TYPE_LABEL: Record<string, string> = {
  message: "Message",
  reply: "Reply",
  file: "File",
  payment: "Payment",
  "invoice-payment": "Invoice",
  invoice: "Invoice",
  form: "Form answer",
  anonreply: "Reply",
  order: "Order",
  request: "Room request",
  filedrop: "File request",
  paynote: "Payment",
};
