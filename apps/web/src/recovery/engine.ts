/**
 * Spare key and recovery on this device (spec 5.13, ARCHITECTURE 8d).
 *
 * Owner: contacts (signed invite; confirmed after six safety words), pieces of
 * the phrase made here and sealed to each contact, a test run, the offline
 * reader key, cancel. Contact: accept or decline, answer a request by opening
 * their piece and re-sealing it to the new device's one-time key. New device:
 * a one-time key kept in this browser, the request, and rebuilding the phrase.
 */
import {
  Purpose,
  ContactSetSchema,
  RecoveryAcceptSchema,
  recordHash,
  RecoveryInviteSchema,
  combinePhrase,
  deriveAccount,
  fromBase64Url,
  fromHex,
  fromUtf8,
  keyWords,
  openItem,
  randomBytes,
  sealItem,
  seedToWords,
  sha256Hex,
  signRecord,
  splitPhrase,
  toBase64Url,
  toHex,
  utf8,
  wordsToSeed,
  verifyRecord,
  type ContactSet,
  type RecoveryInvite,
  type SetMember,
  type Signed,
  solvePowAsync,
} from "@mizuhiki/core";
import {
  addNote,
  approveRecovery,
  evmAddressOf,
  hasApproved,
  isNodesDisagree,
  isUnreachable,
  openRecoveryAttempt,
  ownerOfName,
  pqKeyOnChain,
  readAttempt,
  readNotes,
  recoveryAttemptId,
  recoveryKeyHash,
  recoverySetupMatches,
  recoverySetupOf,
  resolveOwner,
  setRecoveryContacts,
  vetoRecovery,
} from "@mizuhiki/chain";
import { hexToBigInt, toHex as toHexNumber, type Hex } from "viem";
import { noteVersion, seenVersion } from "@/lib/setmarks";
import { generateSealKeys, sealKeysFromSeed, type SealKeyPair } from "@qorechain/qoreseal";
import type { Account } from "@/account/AccountProvider";
import { api } from "@/lib/api";
import { idb } from "@/lib/idb";
import { cardOf } from "@/lib/send";
import { purposeFor, type InboxRow } from "@/inbox/model";

export type Tokened = Account & { token: string };
const T = (a: Tokened) => ({ token: a.token });

export { pieceState, strangerRequests } from "./model";
export type { ContactRow, ContactStatus, Mine, OfflineKeyRow, RequestRow, RequestStatus } from "./model";
import type { ContactRow, ContactStatus, Mine, OfflineKeyRow, RequestRow } from "./model";

export class RecoveryError extends Error {}

// ---- owner ----------------------------------------------------------------------------------------

export const loadMine = (a: Tokened) => api.get<Mine>("/owner/recovery", T(a));

export async function inviteContact(a: Tokened, contact: string, note: string): Promise<void> {
  const body = RecoveryInviteSchema.parse({
    v: 1,
    type: "contact-invite",
    owner: a.owner.address,
    contact,
    note: note.trim(),
    at: new Date().toISOString(),
  });
  const invite = signRecord({
    kind: "recovery",
    body,
    signer: a.owner.address,
    classical: a.keys.classical,
    pq: a.keys.pq,
  });
  await api.post("/owner/recovery/contacts", { invite }, T(a));
}
const NOT_SIGNED =
  "The contact list from Mizuhiki's server does not match what you and your contacts signed, so nothing was sealed.";

/**
 * One contact's two signatures, checked here: the owner's own invite naming them, and their acceptance against their
 * ML-DSA-87 key on QoreChain. Returns the two records' hashes, as a contact set names them.
 */
async function contactRecords(a: Tokened, c: ContactRow | undefined): Promise<{ invite: string; accept: string }> {
  const fail = new RecoveryError(NOT_SIGNED);
  if (!c?.accept) throw fail;
  try {
    const invite = RecoveryInviteSchema.parse(
      verifyRecord(c.invite, { kind: "recovery", signer: a.owner.address, pqPublicKey: a.keys.pq.publicKey }),
    );
    if (invite.owner !== a.owner.address || invite.contact !== c.contact) throw fail;
    const pq = await pqKeyOnChain(c.contact);
    if (!pq.registered || !pq.publicKey || !pq.possessionProven) throw fail;
    const accept = RecoveryAcceptSchema.parse(
      verifyRecord(c.accept, { kind: "recovery", signer: c.contact, pqPublicKey: pq.publicKey }),
    );
    if (accept.owner !== a.owner.address || accept.contact !== c.contact) throw fail;
    return { invite: recordHash(c.invite), accept: recordHash(c.accept) };
  } catch (e) {
    // QoreChain not answering is not a forgery: let that error through as it is.
    if (isUnreachable(e) || isNodesDisagree(e)) throw e;
    throw fail;
  }
}

/**
 * The owner's own newest contact set (core peoplesets.ts): signed with this account's key and not older than the
 * newest this device has seen or the newest removal the owner recorded on QoreChain (a note, notes.ts). A set older
 * than either, or none at all, counts as empty at that version: nobody is confirmed until the owner checks their words
 * again, so a server that rolls back to a list from before a removal gains nothing.
 */
export async function trustedContactSet(a: Tokened, m: Mine): Promise<{ version: number; contacts: SetMember[] }> {
  const floor = (await readNotes(a.owner.address, "contact-set", { oneNode: "never" })).reduce(
    (x, n) => Math.max(x, Number(hexToBigInt(n.value))),
    0,
  );
  const least = Math.max(seenVersion(a.owner.address, "recovery"), floor);
  const rec = m.settings.contactSet;
  if (!rec) return { version: least, contacts: [] };
  let set: ContactSet;
  try {
    set = ContactSetSchema.parse(
      verifyRecord(rec, { kind: "recovery", signer: a.owner.address, pqPublicKey: a.keys.pq.publicKey }),
    );
  } catch {
    throw new RecoveryError(NOT_SIGNED);
  }
  if (set.owner !== a.owner.address) throw new RecoveryError(NOT_SIGNED);
  if (set.version < least) return { version: least, contacts: [] };
  noteVersion(a.owner.address, "recovery", set.version);
  return set;
}

/** Sign and send the next contact set, with `contact` confirmed (their records checked here) or removed. */
async function changeContactSet(a: Tokened, contact: string, confirm: boolean): Promise<void> {
  const m = await api.get<Mine>("/owner/recovery", T(a));
  const base = await trustedContactSet(a, m);
  const others = base.contacts.filter((x) => x.address !== contact);
  const contacts = confirm
    ? [
        ...others,
        {
          address: contact,
          ...(await contactRecords(
            a,
            m.contacts.find((c) => c.contact === contact),
          )),
        },
      ]
    : others;
  const set = signRecord({
    kind: "recovery",
    body: ContactSetSchema.parse({
      v: 1,
      type: "contact-set",
      owner: a.owner.address,
      version: base.version + 1,
      contacts,
      at: new Date().toISOString(),
    }),
    signer: a.owner.address,
    classical: a.keys.classical,
    pq: a.keys.pq,
  });
  // A removal is written on QoreChain first: from then on no device, not even a new one (after a recovery), accepts an
  // older list that still names them. Should the server then fail to keep the new set, contacts are only confirmed again.
  if (!confirm) await addNote(a.owner, "contact-set", toHexNumber(BigInt(set.body.version), { size: 32 }));
  if (confirm) await api.post(`/owner/recovery/contacts/${contact}/confirm`, { set }, T(a));
  else await api.del(`/owner/recovery/contacts/${contact}`, T(a), { set });
  noteVersion(a.owner.address, "recovery", set.body.version);
}

/** Confirm a contact after their safety words matched: a new version of the owner's signed contact set. */
export const confirmContact = (a: Tokened, contact: string) => changeContactSet(a, contact, true);
/** Remove a contact: a new version of the owner's signed contact set without them. */
export const removeContact = (a: Tokened, contact: string) => changeContactSet(a, contact, false);

/**
 * The contacts pieces are about to be sealed to must be exactly the owner's own newest signed set, each still showing
 * the invite and acceptance that set names, both signatures checked here. So the server can neither add anyone nor
 * bring back someone the owner removed. Throws, with nothing sealed, otherwise.
 */
async function proveContacts(a: Tokened, m: Mine, confirmed: ContactRow[]): Promise<void> {
  const set = await trustedContactSet(a, m);
  const listed = set.contacts.map((x) => x.address).sort();
  const given = confirmed.map((c) => c.contact).sort();
  if (listed.length !== given.length || given.some((g, i) => g !== listed[i])) throw new RecoveryError(NOT_SIGNED);
  for (const s of set.contacts) {
    const got = await contactRecords(
      a,
      confirmed.find((c) => c.contact === s.address),
    );
    if (got.invite !== s.invite || got.accept !== s.accept) throw new RecoveryError(NOT_SIGNED);
  }
}

/**
 * Split the phrase here into one piece per confirmed contact and seal each to
 * that contact's key on chain. The phrase never leaves this device.
 */
export async function sealPieces(
  a: Tokened,
  m: Mine,
  threshold: number,
  onStep: (done: number, total: number) => void = () => undefined,
): Promise<number> {
  const confirmed = m.contacts.filter((c) => c.status === "confirmed");
  if (confirmed.length < 2) throw new RecoveryError("Confirm at least two contacts first.");
  if (threshold < 2 || threshold > confirmed.length)
    throw new RecoveryError("Choose how many pieces are needed: at least 2, and no more than your contacts.");
  // Before the phrase is split: exactly the people in the owner's own signed set, nobody the server added or put back.
  await proveContacts(a, m, confirmed);
  // Past both the server's and RecoveryVault's numbers: a re-split whose save failed after its contacts reached the
  // chain leaves the contract one ahead, and the contract only takes a higher version.
  const version = nextVersion(m.settings.version, (await recoverySetupOf(a.owner.evm, BOTH)).version);
  const set = await splitPhrase(a.keys.phrase, confirmed.length, threshold);
  const pieces: { contact: string; envelope: string }[] = [];
  for (const [i, c] of confirmed.entries()) {
    onStep(i, confirmed.length);
    const to = await resolveOwner(c.contact, await cardOf(c.contact));
    const share = set.shares[i];
    if (!share) throw new RecoveryError("A piece is missing. Nothing was changed.");
    const s = sealItem({
      purpose: Purpose.recoveryShare(String(version)),
      readers: [to],
      plaintext: share,
      context: c.contact,
      anonymous: true,
    });
    await api.put("/blobs", s.envelope);
    pieces.push({ contact: c.contact, envelope: s.hash });
  }
  onStep(confirmed.length, confirmed.length);
  // The contacts and the threshold go on RecoveryVault under this version, signed with the owner's key (ARCHITECTURE
  // 8s, W7.5): a recovery's approvals then count exactly these people, and its wait and veto are the contract's.
  await setRecoveryContacts(
    a.owner,
    version,
    confirmed.map((c) => evmAddressOf(c.contact)),
    threshold,
  );
  await api.put("/owner/recovery/pieces", { version, threshold, pieces }, T(a));
  return version;
}

/**
 * An owner whose pieces were made before RecoveryVault existed: record the same contacts and threshold on it, so a
 * recovery of this account is held to the contract's wait and veto too. Nothing is re-split; returns whether it wrote.
 */
/**
 * The next contact-set version: one past RecoveryVault's. The server's number is used only before the vault holds any
 * (pieces made before it), bounded; once the vault holds a set, the server can never be ahead of it (pieces are saved
 * only under the vault's own version), so a server that claims so is refused rather than followed.
 */
export function nextVersion(server: number, chain: number): number {
  if (!Number.isSafeInteger(server) || server < 0)
    throw new RecoveryError("Mizuhiki's server gave a version that is not a number. Nothing was changed.");
  if (chain > 0 && server > chain)
    throw new RecoveryError("Mizuhiki's server reports newer pieces than QoreChain holds. Nothing was changed.");
  const base = Math.max(server, chain);
  if (base >= MAX_VERSION) throw new RecoveryError("This contact-set version is out of range. Nothing was changed.");
  return base + 1;
}
/** Far below the vault's uint32 limit, so no server number can use the range up. */
const MAX_VERSION = 1_000_000;

/** What recording the contacts on RecoveryVault would write, for the owner to see and approve first; null if done. */
export async function contactsToRecord(
  a: Tokened,
  m: Mine,
): Promise<{ contacts: string[]; threshold: number; version: number } | null> {
  if (m.settings.version === 0) return null;
  const holders = m.contacts.filter(
    (c) => c.status === "confirmed" && c.piece && c.pieceVersion === m.settings.version,
  );
  const threshold = m.settings.threshold;
  if (threshold < 2 || holders.length < threshold) return null;
  const chain = await recoverySetupMatches(
    a.owner.evm,
    holders.map((c) => evmAddressOf(c.contact)),
    threshold,
    BOTH,
  );
  if (chain.matches) return null;
  return {
    contacts: holders.map((c) => c.contact),
    threshold,
    version: nextVersion(m.settings.version, chain.version),
  };
}

/**
 * Record on RecoveryVault the people who hold pieces now (pieces made before the vault, or a set the vault holds
 * whose pieces were never saved). Only after the owner has seen `contactsToRecord`'s list and threshold and said yes:
 * those come from our server, and the owner's own signed contact set is what keeps the list honest.
 */
export async function recordContactsOnChain(
  a: Tokened,
  plan: { contacts: string[]; threshold: number; version: number },
): Promise<void> {
  await setRecoveryContacts(
    a.owner,
    plan.version,
    plan.contacts.map((c) => evmAddressOf(c)),
    plan.threshold,
  );
}

/** "It wasn't me": stop a recovery on QoreChain (when it has an attempt there), then on Mizuhiki's server. */
export async function stopRecovery(a: Tokened, r: RequestRow): Promise<void> {
  if (r.attemptId) {
    const at = await readAttempt(r.attemptId as Hex);
    if (at.status === "open" || at.status === "waiting") await vetoRecovery(a.owner, r.attemptId as Hex);
  }
  await cancelRequest(a, r.id);
}

export const markSheet = (a: Tokened, which: "sheet" | "offlineSheet") =>
  api.post("/owner/recovery/marks", { [which]: true }, T(a));
export const cancelRequest = (a: Tokened, id: string) => api.post(`/owner/recovery/requests/${id}/cancel`, {}, T(a));

// ---- one-time keys (test runs and new devices) -----------------------------------------------------

interface OneTime {
  keys: SealKeyPair;
  secret: string;
  recipient: { mlkem: string; x25519: string };
  secretHash: string;
}
function oneTime(seed?: Uint8Array): OneTime {
  const keys = seed ? sealKeysFromSeed(seed) : generateSealKeys();
  const secret = toBase64Url(randomBytes(32));
  return {
    keys,
    secret,
    recipient: { mlkem: toHex(keys.mlkemPublicKey), x25519: toHex(keys.x25519PublicKey) },
    secretHash: sha256Hex(utf8(secret)),
  };
}

/** The words a contact compares before answering: from the one-time key of the request. */
export const requestWords = (r: { recipient: { mlkem: string; x25519: string } }) =>
  keyWords({ mlkemPublicKey: fromHex(r.recipient.mlkem), x25519PublicKey: fromHex(r.recipient.x25519) });

export interface PublicRequest extends RequestRow {
  name: string | null;
  pieces: string[];
}
const getRequest = (id: string, secret: string) =>
  api.get<PublicRequest>(`/recovery/requests/${id}`, { headers: { "x-recovery-secret": secret } });

/** Open the released pieces with the one-time key and rebuild the phrase. */
async function rebuild(r: PublicRequest, keys: SealKeyPair): Promise<string> {
  const parts: Uint8Array[] = [];
  for (const h of r.pieces)
    parts.push(openItem({ purpose: Purpose.recoveryAnswer(r.id), envelope: await api.blob(h), keys }));
  return combinePhrase(parts, r.threshold);
}

export interface TestRun {
  id: string;
  words: string;
  one: OneTime;
}
export async function startTest(a: Tokened): Promise<TestRun> {
  const one = oneTime();
  // Signed here, so contacts answer a no-wait test only for a one-time key the owner named (checkHandOver).
  const record = signRecord({
    kind: "recovery",
    body: {
      v: 1,
      type: "recovery-test",
      owner: a.owner.address,
      recipient: one.recipient,
      at: new Date().toISOString(),
    },
    signer: a.owner.address,
    classical: a.keys.classical,
    pq: a.keys.pq,
  });
  const { id } = await api.post<{ id: string }>(
    "/owner/recovery/test",
    { recipient: one.recipient, secretHash: one.secretHash, record },
    T(a),
  );
  return { id, words: requestWords(one), one };
}
/** Poll a test run; when enough contacts answered, rebuild and compare with this device's phrase (never shown). */
export async function checkTest(
  a: Tokened,
  run: TestRun,
): Promise<{ request: PublicRequest; result: "waiting" | "passed" | "failed" }> {
  const r = await getRequest(run.id, run.one.secret);
  if (r.status !== "ready") return { request: r, result: "waiting" };
  const ok = await rebuild(r, run.one.keys).then(
    (phrase) => phrase === a.keys.phrase,
    () => false,
  );
  if (ok) await api.post("/owner/recovery/marks", { tested: run.id }, T(a));
  return { request: r, result: ok ? "passed" : "failed" };
}

// ---- contact --------------------------------------------------------------------------------------

export interface Helping {
  owners: {
    owner: string;
    status: ContactStatus;
    invite: Signed<RecoveryInvite>;
    piece: string | null;
    pieceVersion: number | null;
    updatedAt: string;
  }[];
  requests: (RequestRow & { answeredByMe: boolean; approvedByMe: boolean })[];
}
export const loadHelping = (a: Tokened) => api.get<Helping>("/recovery/helping", T(a));

export async function acceptHelp(a: Tokened, owner: string): Promise<void> {
  const body = RecoveryAcceptSchema.parse({
    v: 1,
    type: "contact-accept",
    owner,
    contact: a.owner.address,
    at: new Date().toISOString(),
  });
  const accept = signRecord({
    kind: "recovery",
    body,
    signer: a.owner.address,
    classical: a.keys.classical,
    pq: a.keys.pq,
  });
  await api.post(`/recovery/helping/${owner}/accept`, { accept }, T(a));
}
export const declineHelp = (a: Tokened, owner: string) => api.post(`/recovery/helping/${owner}/decline`, {}, T(a));

/** Open this contact's piece and re-seal it to the request's one-time key. The piece is never shown. */
/** "The words differ": this contact will not answer, and a request too few contacts are left for is cancelled. */
export const dismissRequest = (a: Tokened, r: RequestRow) =>
  api.post<{ ok: true; status: string }>(`/recovery/requests/${r.id}/dismiss`, {}, T(a));

/**
 * A contact's part in a recovery held by RecoveryVault (ARCHITECTURE 8s, W7.5): approve it on QoreChain with their own
 * key, after comparing the six words; and, once the contract has released it, hand their piece over. Returns what
 * happened: "approved" (the piece stays with them for now), "waiting" (already approved, not released yet), or
 * "handed-over". A request without an attempt is answered at once, as before.
 */
export async function helpWith(a: Tokened, h: Helping, r: RequestRow): Promise<"approved" | "waiting" | "handed-over"> {
  if (r.test || !r.attemptId) {
    await answerRequest(a, h, r);
    return "handed-over";
  }
  // The attempt is the one the chain binds to this owner and this one-time key: recomputed here, never taken from the
  // server's word, and read on both nodes.
  const owner = evmAddressOf(r.owner);
  const keyHash = recoveryKeyHash(r.recipient);
  const id = recoveryAttemptId(owner, keyHash);
  if (id.toLowerCase() !== r.attemptId.toLowerCase())
    throw new RecoveryError("This recovery does not match its record on QoreChain. Nothing was sent.");
  const at = await readAttempt(id, BOTH);
  if (at.owner.toLowerCase() !== owner.toLowerCase())
    throw new RecoveryError("QoreChain holds this recovery for another account. Nothing was sent.");
  if (at.status === "released") {
    await answerRequest(a, h, r);
    return "handed-over";
  }
  if (at.status === "vetoed" || at.version !== at.current.version)
    throw new RecoveryError("This recovery was stopped. Nothing was sent.");
  if (at.version !== r.version)
    throw new RecoveryError("This recovery is for another set of pieces than the one you hold. Nothing was sent.");
  if (at.status === "open" && !(await hasApproved(id, a.owner.evm, BOTH))) {
    await approveRecovery(a.owner, id, keyHash);
    return "approved";
  }
  return "waiting";
}

/** Reads a contact's device acts on without asking: both nodes must agree, never one (THREAT_MODEL, recovery). */
const BOTH = { oneNode: "never" } as const;

/**
 * Whether this device may hand its piece to the request's one-time key now, checked on QoreChain and against the
 * owner's own signature, never on the server's word (security review of W7.5):
 *  - a test run: the owner signed a record naming this exact one-time key, recently;
 *  - a recovery held by RecoveryVault: the attempt recomputed from the owner and the one-time key is the one named,
 *    belongs to that owner, is released, is for the contact set this piece belongs to, and this contact approved it;
 *  - no attempt: allowed only for an owner whose contacts were never recorded on the vault (pieces made before it).
 */
async function checkHandOver(a: Tokened, r: RequestRow): Promise<void> {
  const owner = evmAddressOf(r.owner);
  if (r.test) {
    const rec = r.testRecord as Signed<{
      v: 1;
      type: string;
      owner: string;
      recipient: { mlkem: string; x25519: string };
      at: string;
    }> | null;
    const pq = await pqKeyOnChain(r.owner);
    let ok: boolean;
    try {
      ok =
        !!rec &&
        !!pq.publicKey &&
        rec.signer === r.owner &&
        rec.body.type === "recovery-test" &&
        rec.body.owner === r.owner &&
        rec.body.recipient.mlkem === r.recipient.mlkem &&
        rec.body.recipient.x25519 === r.recipient.x25519 &&
        Date.now() - Date.parse(rec.body.at) < 7 * 86_400_000 &&
        !!verifyRecord(rec, { kind: "recovery", signer: r.owner, pqPublicKey: pq.publicKey });
    } catch {
      ok = false;
    }
    if (!ok)
      throw new RecoveryError(
        "This test was not started by the account owner's own key, so your piece stays with you.",
      );
    return;
  }
  const setup = await recoverySetupOf(owner, BOTH);
  if (!r.attemptId) {
    if (setup.version > 0)
      throw new RecoveryError(
        "This recovery is not held on QoreChain, though this person's contacts are recorded there. Your piece stays with you.",
      );
    return;
  }
  const keyHash = recoveryKeyHash(r.recipient);
  const id = recoveryAttemptId(owner, keyHash);
  if (id.toLowerCase() !== r.attemptId.toLowerCase())
    throw new RecoveryError("This recovery does not match its record on QoreChain. Your piece stays with you.");
  const at = await readAttempt(id, BOTH);
  if (at.owner.toLowerCase() !== owner.toLowerCase() || at.keyHash.toLowerCase() !== keyHash.toLowerCase())
    throw new RecoveryError("QoreChain holds this recovery for another account or key. Your piece stays with you.");
  if (at.status !== "released")
    throw new RecoveryError("QoreChain has not released this recovery yet. Your piece stays with you.");
  if (at.version !== at.current.version || at.version !== r.version)
    throw new RecoveryError("This recovery is for another set of pieces. Your piece stays with you.");
  if (!(await hasApproved(id, a.owner.evm, BOTH)))
    throw new RecoveryError(
      "You did not approve this recovery on QoreChain, so your piece stays with you. Approve it only after checking the words with them.",
    );
}

export async function answerRequest(a: Tokened, h: Helping, r: RequestRow): Promise<void> {
  const mine = h.owners.find((o) => o.owner === r.owner && o.pieceVersion === r.version && o.piece);
  if (!mine?.piece) throw new RecoveryError("You do not hold a current piece for this person.");
  // The single gate every hand-over passes, the automatic one included.
  await checkHandOver(a, r);
  const piece = openItem({
    purpose: Purpose.recoveryShare(String(r.version)),
    envelope: await api.blob(mine.piece),
    keys: a.keys.seal,
    context: a.owner.address,
  });
  const s = sealItem({
    purpose: Purpose.recoveryAnswer(r.id),
    readers: [{ mlkemPublicKey: fromHex(r.recipient.mlkem), x25519PublicKey: fromHex(r.recipient.x25519) }],
    plaintext: piece,
    anonymous: true,
  });
  await api.put("/blobs", s.envelope);
  await api.post(`/recovery/requests/${r.id}/answer`, { envelope: s.hash }, T(a));
}

// ---- new device -----------------------------------------------------------------------------------

const PENDING = "recovery-pending";
export interface Pending {
  id: string;
  owner: string;
  who: string;
  secret: string;
  seed: string;
  threshold: number;
}

/** Start a recovery for an @name or address; the one-time key stays in this browser until it is done. */
export async function startRecovery(who: string): Promise<Pending> {
  const one = oneTime();
  // The anti-spam stamp the server asks for, bound to this name and this request's secret.
  const { powBits } = await api.get<{ powBits: number }>("/drop/config");
  const name = who.trim().replace(/^@/, "").toLowerCase();
  const pow = await solvePowAsync(`recovery:${name}`, one.secretHash, powBits);
  // An account whose contacts are on RecoveryVault (ARCHITECTURE 8s, W7.5): open the attempt there first, bound to this
  // browser's one-time key, so the wait and the veto are the contract's. The owner is read from QoreChain.
  let attemptId: string | undefined;
  const owner = /^qor1[0-9a-z]{38}$/.test(name) ? name : await ownerOfName(name).catch(() => null);
  if (owner) {
    const setup = await recoverySetupOf(evmAddressOf(owner)).catch(() => null);
    if (setup && setup.version > 0) {
      const keyHash = recoveryKeyHash(one.recipient);
      const id = recoveryAttemptId(evmAddressOf(owner), keyHash);
      if ((await readAttempt(id)).status === "none") await openRecoveryAttempt(evmAddressOf(owner), keyHash);
      attemptId = id;
    }
  }
  const r = await api.post<{ id: string; owner: string; threshold: number }>("/recovery/requests", {
    who: who.trim(),
    recipient: one.recipient,
    secretHash: one.secretHash,
    pow,
    ...(attemptId ? { attemptId } : {}),
  });
  const p: Pending = {
    id: r.id,
    owner: r.owner,
    who: who.trim().replace(/^@/, ""),
    secret: one.secret,
    seed: toBase64Url(one.keys.seed),
    threshold: r.threshold,
  };
  await idb.set(PENDING, JSON.stringify(p));
  return p;
}
export async function pendingRecovery(): Promise<Pending | null> {
  try {
    const raw = await idb.get<string>(PENDING);
    return raw ? (JSON.parse(raw) as Pending) : null;
  } catch {
    return null;
  }
}
export async function forgetRecovery(): Promise<void> {
  await idb.del(PENDING);
}
export const pendingWords = (p: Pending) => requestWords(oneTime(fromBase64Url(p.seed)));
export const pollRecovery = (p: Pending) => getRequest(p.id, p.secret);

/** Rebuild the phrase from the released pieces and check it belongs to the account being recovered. */
export async function finishRecovery(p: Pending, r: PublicRequest): Promise<string> {
  if (r.status !== "ready") throw new RecoveryError("The pieces are not released yet.");
  let phrase: string;
  try {
    phrase = await rebuild(r, sealKeysFromSeed(fromBase64Url(p.seed)));
  } catch {
    throw new RecoveryError(
      "The pieces did not fit together. Ask your contacts to answer again, or use your spare-key sheet.",
    );
  }
  if (deriveAccount(phrase).address.bech32 !== p.owner)
    throw new RecoveryError("The rebuilt phrase belongs to a different account. Nothing was restored.");
  return phrase;
}
export async function markDone(p: Pending): Promise<void> {
  await api.post(`/recovery/requests/${p.id}/done`, {}, { headers: { "x-recovery-secret": p.secret } });
  await forgetRecovery();
}

// ---- offline reader -------------------------------------------------------------------------------

/** Make a new offline reader key: its words are shown once, for the sheet. */
export async function enableOffline(a: Tokened): Promise<{ words: string }> {
  const seed = randomBytes(32);
  const keys = sealKeysFromSeed(seed);
  await api.put(
    "/owner/recovery/offline",
    {
      key: { mlkem: toHex(keys.mlkemPublicKey), x25519: toHex(keys.x25519PublicKey), since: new Date().toISOString() },
    },
    T(a),
  );
  return { words: seedToWords(seed) };
}
export const disableOffline = (a: Tokened) => api.put("/owner/recovery/offline", { key: null }, T(a));

/** Re-seal the owner's inbox items from before the offline key existed to it, from this device. */
export async function copyOlderToOffline(
  a: Tokened,
  key: OfflineKeyRow,
  onStep: (done: number, total: number) => void = () => undefined,
): Promise<number> {
  const rows: InboxRow[] = [];
  for (const box of ["inbox", "archived"] as const) {
    let before: string | undefined;
    for (;;) {
      const page = (
        await api.get<{ rows: InboxRow[] }>(
          `/owner/inbox?box=${box}&limit=200${before ? `&before=${encodeURIComponent(before)}` : ""}`,
          T(a),
        )
      ).rows;
      rows.push(...page);
      if (page.length < 200) break;
      before = page[page.length - 1]?.at;
    }
  }
  const { sources } = await api.get<{ sources: string[] }>("/owner/recovery/offline/items", T(a));
  const have = new Set(sources);
  const since = Date.parse(key.since);
  const todo = rows.filter(
    (r) => r.type === "envelope" && r.envelope && purposeFor(r) && Date.parse(r.at) < since && !have.has(r.envelope),
  );
  const reader = { mlkemPublicKey: fromHex(key.mlkem), x25519PublicKey: fromHex(key.x25519) };
  const out: { source: string; kind: string; ref: string | null; envelope: string; itemAt: string }[] = [];
  for (const [i, r] of todo.entries()) {
    onStep(i, todo.length);
    const purpose = purposeFor(r);
    if (!purpose || !r.envelope) continue;
    try {
      const plain = openItem({ purpose, envelope: await api.blob(r.envelope), keys: a.keys.seal });
      const s = sealItem({
        purpose: Purpose.offlineCopy,
        readers: [reader],
        plaintext: utf8(
          JSON.stringify({ v: 1, kind: r.kind, ref: r.ref, at: r.at, item: JSON.parse(fromUtf8(plain)) as unknown }),
        ),
        context: r.envelope,
        anonymous: true,
      });
      await api.put("/blobs", s.envelope);
      out.push({ source: r.envelope, kind: r.kind, ref: r.ref, envelope: s.hash, itemAt: r.at });
    } catch {
      // An item this device cannot open (not sealed to the owner) is left out.
    }
  }
  onStep(todo.length, todo.length);
  for (let i = 0; i < out.length; i += 200)
    await api.post("/owner/recovery/offline/items", { items: out.slice(i, i + 200) }, T(a));
  return out.length;
}

export interface OfflineList {
  owner: string;
  live: { source: string; kind: string; ref: string | null; envelope: string; at: string }[];
  copies: { source: string; kind: string; ref: string | null; envelope: string; at: string }[];
}
/** Prove the offline key by opening the server's challenge, then fetch what it may read. */
export async function offlineItems(who: string, words: string): Promise<{ keys: SealKeyPair; list: OfflineList }> {
  const keys = sealKeysFromSeed(wordsToSeed(words));
  const ch = await api.post<{ id: string; owner: string; challenge: string }>("/recovery/offline/challenge", {
    who: who.trim(),
  });
  let nonce: string;
  try {
    nonce = fromUtf8(
      openItem({ purpose: Purpose.offlineChallenge, envelope: fromBase64Url(ch.challenge), keys, context: ch.id }),
    );
  } catch {
    throw new RecoveryError("Those words do not open this account's offline reader. Check each word and its order.");
  }
  const list = await api.post<OfflineList>("/recovery/offline/items", { id: ch.id, nonce });
  return { keys, list };
}
