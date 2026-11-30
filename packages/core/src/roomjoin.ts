/**
 * Who may be let into a room, proved so that Mizuhiki's server cannot add anyone (ARCHITECTURE 8k).
 *
 * A join request reaches an admin's device in one of two ways, and each carries signatures the device checks before
 * it seals the room key to anyone:
 *
 * - Through an invite link. The link's 32-byte seed (in the URL fragment, never sent to a server) also derives an
 *   ML-DSA-87 key. The admin who made the link signs an invite record naming that key's public half. The person
 *   joining signs their request with their own account key, and the request's bytes again with the link key. So a
 *   request proves both who is asking and that they hold the link; the server, which sees neither the seed nor the
 *   person's key, can forge neither.
 * - Suggested by a member with the "add" right, who signs the suggestion with their own account key.
 */
import { z } from "zod";
import { sha256 } from "@noble/hashes/sha2.js";
import { pqKeyFromSeed, pqSign, pqVerify, type PqKeyPair } from "@qorechain/qoresign";
import { canonicalJson } from "./canonical";
import { fromHex, toHex, utf8 } from "./bytes";
import type { Signed } from "./signed";
import { ROOM_ID_RE } from "./rooms";

const addr = z.string().regex(/^qor1[02-9ac-hj-np-z]{38}$/);
const roomId = z.string().regex(ROOM_ID_RE);
const inviteId = z.string().regex(/^[a-z0-9]{12,32}$/);
const hex = (bytes: number) => z.string().regex(new RegExp(`^[0-9a-f]{${String(bytes * 2)}}$`));

/** Signed by the admin who made the link (kind "room"). */
export const InviteRecordSchema = z.object({
  type: z.literal("invite-link"),
  roomId,
  invite: inviteId,
  /** The link key's ML-DSA-87 public key. */
  linkKey: hex(2592),
  createdBy: addr,
  expiresAt: z.iso.datetime().nullable(),
});
export type InviteRecord = z.infer<typeof InviteRecordSchema>;

/** Signed by the person asking to join (kind "room"), and its bytes signed again with the link key. */
export const JoinRequestSchema = z.object({
  type: z.literal("join-request"),
  roomId,
  invite: inviteId,
  address: addr,
  at: z.iso.datetime(),
});
export type JoinRequest = z.infer<typeof JoinRequestSchema>;

/** Signed by a member with the "add" right (kind "room"). */
export const SuggestionSchema = z.object({
  type: z.literal("suggest"),
  roomId,
  address: addr,
  by: addr,
  at: z.iso.datetime(),
});
export type Suggestion = z.infer<typeof SuggestionSchema>;

/** What a join request carries to the admin's device. */
export type JoinProof =
  | { kind: "link"; invite: Signed<InviteRecord>; request: Signed<JoinRequest>; linkSignature: string }
  | { kind: "suggested"; suggestion: Signed<Suggestion> };

/** The link's own ML-DSA-87 key, domain-separated from the link's sealing keys (which come from the same seed). */
export function linkSigner(seed: Uint8Array): PqKeyPair {
  if (seed.length !== 32) throw new Error("This link's key is damaged.");
  return pqKeyFromSeed(sha256(new Uint8Array([...utf8("mzk:invite-signer:v1\n"), ...seed])));
}

const linkBytes = (request: JoinRequest): Uint8Array =>
  utf8(`mizuhiki:room-join-link:v1\n${canonicalJson(JoinRequestSchema.parse(request))}`);

/** The link key's signature over a join request, hex. */
export function signWithLink(seed: Uint8Array, request: JoinRequest): string {
  return toHex(pqSign(linkSigner(seed).secretKey, linkBytes(request)));
}

/** Whether `signature` is the link key's over `request`. Never throws. */
export function verifyLinkSignature(linkKeyHex: string, request: JoinRequest, signature: string): boolean {
  try {
    return pqVerify(fromHex(linkKeyHex), linkBytes(request), fromHex(signature));
  } catch {
    return false;
  }
}
