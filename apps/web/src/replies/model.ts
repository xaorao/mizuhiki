/**
 * Replies to anonymous senders (ARCHITECTURE 8n), the device side of both parties.
 *
 * Visitor: `newStatusLink` makes the seed and the link; `readStatus` and `openServedReply` fetch the status and open each
 * reply with the key derived from the seed, checking the owner's signature against QoreChain.
 * Owner: `sendAnonymousReply` seals a reply to the reply address inside the message, signs it, and posts it.
 */
import {
  Purpose,
  fromUtf8,
  newReplySeed,
  openItem,
  parseStatusFragment,
  isStatusKind,
  publicRecipient,
  recipientOfAddress,
  replyAddress,
  replyKeys,
  replyStatusId,
  sealItem,
  sha256Hex,
  signRecord,
  statusIdHash,
  statusLink,
  toBase64Url,
  utf8,
  verifyRecord,
  type ReplyAddress,
  type ReplySignature,
  type Signed,
  type StatusKind,
} from "@mizuhiki/core";
import { isNodesDisagree, isUnreachable, pqKeyOnChain } from "@mizuhiki/chain";
import type { Account } from "@/account/AccountProvider";
import { api } from "@/lib/api";
import { clipAtWord } from "@/lib/clipText";
import { SITE_URL } from "@/lib/site";

/** What a status link is for, in the words the visitor reads on their receipt and on the status page. */
export type StatusWhat = "message" | "files" | "answers";

const WHAT_OF_KIND: Record<StatusKind, StatusWhat> = { message: "message", filedrop: "files", form: "answers" };

/** What the visitor sent, from the kind the server reports (anything it does not know is a message). */
export function statusWhat(kind: string | undefined): StatusWhat {
  return kind !== undefined && isStatusKind(kind) ? WHAT_OF_KIND[kind] : "message";
}

/** A status link for something sent to `owner` (a message, uploaded files, form answers): the seed (kept only in the link), the address to seal in, the link itself. */
export function newStatusLink(owner: string): { seed: Uint8Array; address: ReplyAddress; url: string } {
  const seed = newReplySeed();
  return { seed, address: replyAddress(seed), url: statusLink(SITE_URL, seed, owner) };
}

/** Where this link's key and owner come from, and whether the link's path matches its key. */
export function readLink(
  pathId: string,
  fragment: string,
): { seed: Uint8Array; owner: string; id: string } | "no-key" | "mismatch" {
  const f = parseStatusFragment(fragment);
  if (!f) return "no-key";
  const id = replyStatusId(f.seed);
  return id === pathId ? { ...f, id } : "mismatch";
}

export interface ServedStatus {
  /** What was sent: "message", "filedrop" (files for a file request) or "form" (answers). Older servers omit it. */
  kind?: string;
  deliveredAt: string;
  expiresAt: string;
  owner: string;
  openedShared: boolean;
  opened?: boolean;
  openedAt?: string | null;
  replies: { hash: string; at: string; sig: Signed<ReplySignature> }[];
}

/** The status, by its id only: the key never goes with this request. */
export const fetchStatus = (id: string): Promise<ServedStatus> => api.get<ServedStatus>(`/status/${id}`);

export interface OpenedReply {
  hash: string;
  at: string;
  text: string;
  quote: string;
  /** "verified": signed by the account the visitor wrote to, checked on QoreChain just now. */
  check: "verified" | "unknown" | "failed";
}

interface ReplyPayload {
  text?: unknown;
  quote?: unknown;
  from?: unknown;
}

/**
 * Open one served reply with the link's key. Throws if the bytes are not what the server named or do not open; the
 * signature check never throws (it reports "unknown" when QoreChain could not be asked, "failed" when it does not match).
 */
export async function openServedReply(
  link: { seed: Uint8Array; owner: string; id: string },
  r: ServedStatus["replies"][number],
): Promise<OpenedReply> {
  const bytes = await api.blob(r.hash);
  if (sha256Hex(bytes) !== r.hash) throw new Error("The server sent something other than the sealed reply.");
  const plain = JSON.parse(
    fromUtf8(openItem({ purpose: Purpose.reply(link.id), envelope: bytes, keys: replyKeys(link.seed) })),
  ) as ReplyPayload;
  return {
    hash: r.hash,
    at: r.at,
    text: typeof plain.text === "string" ? plain.text : "",
    quote: typeof plain.quote === "string" ? plain.quote : "",
    check: await checkReplySignature(link, r),
  };
}

/** The signature must be the account the visitor wrote to, over this reply for this status, and match that account's key. */
export async function checkReplySignature(
  link: { owner: string; id: string },
  r: { hash: string; sig: Signed<ReplySignature> },
): Promise<OpenedReply["check"]> {
  try {
    if (r.sig.signer !== link.owner || r.sig.body.envelope !== r.hash || r.sig.body.status !== statusIdHash(link.id))
      return "failed";
    const pq = await pqKeyOnChain(link.owner);
    if (!pq.registered || !pq.publicKey || !pq.possessionProven) return "failed";
    verifyRecord(r.sig, { kind: "reply", signer: link.owner, pqPublicKey: pq.publicKey });
    return "verified";
  } catch (e) {
    return isUnreachable(e) || isNodesDisagree(e) ? "unknown" : "failed";
  }
}

/** What an anonymous message needs from the owner's side to be answered: the address sealed inside it. */
export function replyAddressOf(opened: { replyTo?: unknown } | undefined): ReplyAddress | null {
  if (!opened || opened.replyTo === undefined) return null;
  try {
    recipientOfAddress(opened.replyTo);
    return opened.replyTo as ReplyAddress;
  } catch {
    return null;
  }
}

/**
 * The owner's sealed reply to an anonymous message. Sealed to the visitor's reply key and to the owner (so the sent copy
 * opens on any of the owner's devices), signed with the owner's keys, then posted. Returns the reply's hash.
 */
export async function sendAnonymousReply(args: {
  account: Account;
  token: string;
  original: { envelope: string; text: string; replyTo: unknown };
  text: string;
}): Promise<{ hash: string }> {
  const { recipient, id } = recipientOfAddress(args.original.replyTo);
  const sentAt = new Date().toISOString();
  const sealed = sealItem({
    purpose: Purpose.reply(id),
    readers: [recipient, publicRecipient(args.account.keys.seal)],
    plaintext: utf8(
      JSON.stringify({
        v: 1,
        kind: "reply",
        text: args.text,
        sentAt,
        from: args.account.owner.address,
        inReplyTo: args.original.envelope,
        ...(args.original.text ? { quote: clipAtWord(args.original.text, 280) } : {}),
      }),
    ),
    anonymous: true,
  });
  const body: ReplySignature = {
    status: statusIdHash(id),
    envelope: sealed.hash,
    inReplyTo: args.original.envelope,
    at: new Date().toISOString(),
  };
  const sig = signRecord({
    kind: "reply",
    body,
    signer: args.account.owner.address,
    classical: args.account.keys.classical,
    pq: args.account.keys.pq,
  });
  const r = await api.post<{ hash: string }>(
    `/owner/inbox/${args.original.envelope}/reply`,
    { envelope: toBase64Url(sealed.envelope), sig },
    { token: args.token },
  );
  if (r.hash !== sealed.hash)
    throw new Error("The server stored something other than what was sealed. Do not trust this reply.");
  return r;
}

/** The replies the owner already sent to one message, opened with the owner's own key (they are sealed to it too). */
export async function ownReplies(
  account: Account,
  token: string,
  original: { envelope: string; replyTo: unknown },
): Promise<{ hash: string; at: string; text: string }[]> {
  const { id } = recipientOfAddress(original.replyTo);
  const { replies } = await api.get<{ replies: { hash: string; at: string }[] }>(
    `/owner/inbox/${original.envelope}/replies`,
    { token },
  );
  return Promise.all(
    replies.map(async (r) => {
      const bytes = await api.blob(r.hash);
      const plain = JSON.parse(
        fromUtf8(openItem({ purpose: Purpose.reply(id), envelope: bytes, keys: account.keys.seal })),
      ) as ReplyPayload;
      return { hash: r.hash, at: r.at, text: typeof plain.text === "string" ? plain.text : "" };
    }),
  );
}

/** Whether anonymous senders may see when their message was opened, and changing it. */
export const getShowOpened = (token: string): Promise<{ showOpened: boolean }> =>
  api.get<{ showOpened: boolean }>("/owner/reply-settings", { token });
export const setShowOpened = (token: string, showOpened: boolean): Promise<{ showOpened: boolean }> =>
  api.put<{ showOpened: boolean }>("/owner/reply-settings", { showOpened }, { token });
