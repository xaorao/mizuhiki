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
  const version = Math.max(m.settings.version, (await recoverySetupOf(a.owner.evm)).version) + 1;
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
export async function recordContactsOnChain(a: Tokened, m: Mine): Promise<boolean> {
  if (m.settings.version === 0) return false;
  const holders = m.contacts
    .filter((c) => c.status === "confirmed" && c.piece && c.pieceVersion === m.settings.version)
    .map((c) => evmAddressOf(c.contact));
  if (holders.length < m.settings.threshold) return false;
  const chain = await recoverySetupMatches(a.owner.evm, holders, m.settings.threshold);
  if (chain.matches) return false;
  // Not recorded yet, or the contract holds a set whose pieces were never saved: record the people who hold pieces now.
  await setRecoveryContacts(a.owner, Math.max(m.settings.version, chain.version) + 1, holders, m.settings.threshold);
  return true;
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
  const { id } = await api.post<{ id: string }>(
    "/owner/recovery/test",
    { recipient: one.recipient, secretHash: one.secretHash },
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
  if (!r.attemptId) {
    await answerRequest(a, h, r);
    return "handed-over";
  }
  const id = r.attemptId as Hex;
  const at = await readAttempt(id);
  if (at.status === "released") {
    await answerRequest(a, h, r);
    return "handed-over";
  }
  if (at.status === "vetoed" || at.version !== at.current.version)
    throw new RecoveryError("This recovery was stopped. Nothing was sent.");
  if (at.keyHash.toLowerCase() !== recoveryKeyHash(r.recipient).toLowerCase())
    throw new RecoveryError("QoreChain holds another key for this recovery than the one shown here. Nothing was sent.");
  if (at.status === "open" && !(await hasApproved(id, a.owner.evm))) {
    await approveRecovery(a.owner, id, at.keyHash);
    return "approved";
  }
  return "waiting";
}

export async function answerRequest(a: Tokened, h: Helping, r: RequestRow): Promise<void> {
  const mine = h.owners.find((o) => o.owner === r.owner && o.pieceVersion === r.version && o.piece);
  if (!mine?.piece) throw new RecoveryError("You do not hold a current piece for this person.");
  // Held by RecoveryVault: the piece leaves this device only after both nodes show the attempt released.
  if (r.attemptId && (await readAttempt(r.attemptId as Hex)).status !== "released")
    throw new RecoveryError("QoreChain has not released this recovery yet. Your piece stays with you.");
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
