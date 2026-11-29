/**
 * Who holds pieces, as the owner last decided it (ARCHITECTURE 8k).
 *
 * Capsule guardians and recovery contacts are invited and accepted with signed records, but confirming someone (after
 * the safety words matched) and removing them are the owner's own decisions. Each one is recorded as a new version of
 * a set the owner signs: every person in it, with the hashes of their invite and their acceptance. The owner's device
 * seals pieces only to the people in the newest set it has seen, so Mizuhiki's server can neither add someone nor bring
 * back someone the owner removed.
 */
import { z } from "zod";
import { sha256 } from "@noble/hashes/sha2.js";
import { canonicalJson } from "./canonical";
import { toHex, utf8 } from "./bytes";
import type { Signed } from "./signed";

const addr = z.string().regex(/^qor1[02-9ac-hj-np-z]{38}$/);
const hash = z.string().regex(/^[0-9a-f]{64}$/);

const Member = z.object({ address: addr, invite: hash, accept: hash });
export type SetMember = z.infer<typeof Member>;

/** Signed by the capsule's owner (kind "capsule"). */
export const GuardianSetSchema = z.object({
  v: z.literal(1),
  type: z.literal("guardian-set"),
  capsule: z.string().regex(/^[0-9a-f]{64}$/),
  owner: addr,
  version: z.number().int().min(1),
  guardians: z.array(Member).max(16),
  at: z.iso.datetime(),
});
export type GuardianSet = z.infer<typeof GuardianSetSchema>;

/** Signed by the account owner (kind "recovery"). */
export const ContactSetSchema = z.object({
  v: z.literal(1),
  type: z.literal("contact-set"),
  owner: addr,
  version: z.number().int().min(1),
  contacts: z.array(Member).max(16),
  at: z.iso.datetime(),
});
export type ContactSet = z.infer<typeof ContactSetSchema>;

/** The hash a set uses to name one signed record (an invite or an acceptance): SHA-256 of its canonical JSON. */
export const recordHash = (rec: Signed<unknown>): string => toHex(sha256(utf8(canonicalJson(rec))));
