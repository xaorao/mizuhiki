/**
 * Capsules on this device (spec 5.14, ARCHITECTURE 8e).
 *
 * Owner: a working copy sealed to the owner (files, recipients, timing);
 * guardians invited per capsule and confirmed with safety words; arming makes
 * a fresh seed per recipient, seals that recipient's content to it, splits the
 * seed into pieces sealed to each guardian, signs the plan and records its
 * hash on CapsuleVault. Guardian: accept, request (after a wait), and on
 * release re-seal pieces to recipients after checking the plan against the
 * chain. Recipient: gather pieces, rebuild the seed, open only their content.
 */
import {
  CapsuleAcceptSchema,
  CapsuleInviteSchema,
  GuardianSetSchema,
  recordHash,
  CapsulePlanSchema,
  MODE_INDEX,
  Purpose,
  combineShares,
  encryptFile,
  fromHex,
  fromUtf8,
  openItem,
  planHash,
  planProblems,
  publicRecipient,
  randomBytes,
  sealItem,
  signRecord,
  splitSecret,
  toHex,
  utf8,
  verifyRecord,
  type CapsuleInvite,
  type CapsuleMode,
  type CapsulePlan,
  type FileFacts,
  type GuardianSet,
  type SetMember,
  type Signed,
} from "@mizuhiki/core";
import {
  cancelCapsuleOnChain,
  chainNow,
  checkInOnChain,
  lastCheckInOf,
  createCapsuleOnChain,
  newCapsuleId,
  capsuleIdOf,
  noteOutageOnChain,
  pqcOutageAtOnChain,
  pqcSilent,
  finalizeCapsule,
  isNodesDisagree,
  isUnreachable,
  addNote,
  pqKeyOnChain,
  readNotes,
  readCapsule,
  readCapsuleStatus,
  rejectCapsuleRequest,
  releaseCapsuleNow,
  requestCapsuleRelease,
  resolveOwner,
  setCapsuleGuardiansOnChain,
  type CapsuleOnChain,
  type CapsuleStatusOnChain,
  type ReadOpts,
} from "@mizuhiki/chain";
import { parseAddress } from "@qorechain/qoresign";
import { sealKeysFromSeed } from "@qorechain/qoreseal";
import { hexToBigInt, toHex as hexOfNumber, type Address, type Hex } from "viem";
import type { Account } from "@/account/AccountProvider";
import { noteVersion, seenVersion } from "@/lib/setmarks";
import { api } from "@/lib/api";
import { cardOf } from "@/lib/send";
import { failureText } from "@/lib/failure";

export type Tokened = Account & { token: string };
const T = (a: Tokened) => ({ token: a.token });
const evmOf = (a: string) => parseAddress(a).hex as Address;
const hexId = (id: string): Hex => `0x${id}`;

// ---- the owner's working copy ----------------------------------------------------------------------

export interface DraftRecipient {
  address: string;
  name: string | null;
  message: string;
  /** fileIds from the capsule's files this recipient gets. */
  files: string[];
}
export interface CapsuleDraft {
  v: 1;
  id: string;
  label: string;
  mode: CapsuleMode;
  /** at-time: ISO date-time. */
  releaseAt: string | null;
  waitSeconds: number;
  quietSeconds: number;
  accessSeconds: number;
  deleteAfter: boolean;
  threshold: number;
  files: FileFacts[];
  recipients: DraftRecipient[];
}

/** A new draft for `owner` (EVM address): its id starts with that address, as CapsuleVault requires. */
export function newDraft(owner: Address): CapsuleDraft {
  return {
    v: 1,
    id: newCapsuleId(owner).slice(2),
    label: "",
    mode: "after-wait",
    releaseAt: null,
    waitSeconds: 14 * 86400,
    quietSeconds: Math.round(12 * 30.4375 * 86400),
    accessSeconds: 90 * 86400,
    deleteAfter: false,
    threshold: 1,
    files: [],
    recipients: [],
  };
}

export async function saveDraft(a: Tokened, d: CapsuleDraft): Promise<void> {
  const s = sealItem({
    purpose: Purpose.capsule(d.id),
    readers: [publicRecipient(a.keys.seal)],
    plaintext: utf8(JSON.stringify(d)),
    context: "draft",
    anonymous: true,
  });
  await api.put("/blobs", s.envelope);
  await api.put(
    "/owner/capsules",
    {
      id: d.id,
      label: d.label.trim() || "Untitled capsule",
      draftEnvelope: s.hash,
      files: d.files.flatMap((f) => f.chunks),
    },
    T(a),
  );
}
export async function openDraft(a: Account, id: string, envelope: string): Promise<CapsuleDraft> {
  return JSON.parse(
    fromUtf8(
      openItem({
        purpose: Purpose.capsule(id),
        envelope: await api.blob(envelope),
        keys: a.keys.seal,
        context: "draft",
      }),
    ),
  ) as CapsuleDraft;
}

/** Encrypt a file here; only its key and facts go into the (sealed) working copy. */
export async function addFile(file: File, onProgress: (p: number) => void): Promise<FileFacts> {
  return encryptFile({
    source: file,
    name: file.name,
    type: file.type,
    maxBytes: 500 * 1024 * 1024,
    onChunk: async (c) => {
      await api.put("/blobs", c.bytes);
    },
    onProgress: (d, t) => onProgress(d / Math.max(1, t)),
  });
}

const NOT_SIGNED =
  "The guardian list from Mizuhiki's server does not match what you and your guardians signed, so nothing was sealed.";

/**
 * One guardian's two signatures, checked here: the owner's own invite naming them for this capsule, and their
 * acceptance against their ML-DSA-87 key on QoreChain. Returns the two records' hashes, as a guardian set names them.
 */
async function guardianRecords(
  a: Tokened,
  capsuleId: string,
  row: OwnedCapsule["guardians"][number] | undefined,
): Promise<{ invite: string; accept: string }> {
  const fail = new Error(NOT_SIGNED);
  if (!row?.accept) throw fail;
  const g = row.guardian;
  try {
    const invite = CapsuleInviteSchema.parse(
      verifyRecord(row.invite, { kind: "capsule", signer: a.owner.address, pqPublicKey: a.keys.pq.publicKey }),
    );
    if (invite.capsule !== capsuleId || invite.owner !== a.owner.address || invite.guardian !== g) throw fail;
    const pq = await pqKeyOnChain(g);
    if (!pq.registered || !pq.publicKey || !pq.possessionProven) throw fail;
    const accept = CapsuleAcceptSchema.parse(
      verifyRecord(row.accept as Signed<unknown>, { kind: "capsule", signer: g, pqPublicKey: pq.publicKey }),
    );
    if (accept.capsule !== capsuleId || accept.owner !== a.owner.address || accept.guardian !== g) throw fail;
    return { invite: recordHash(row.invite), accept: recordHash(row.accept as Signed<unknown>) };
  } catch (e) {
    // QoreChain not answering is not a forgery: let that error through as it is.
    if (isUnreachable(e) || isNodesDisagree(e)) throw e;
    throw fail;
  }
}

/**
 * The owner's own newest guardian set for a capsule (core peoplesets.ts): signed with this account's key, for this
 * capsule, and not older than the newest this device has seen or the newest removal the owner recorded on QoreChain
 * (a note, notes.ts). A set older than either, or none at all, counts as empty at that version: nobody is confirmed
 * until the owner checks their words again, so a server that rolls back to a list from before a removal gains nothing.
 */
export async function trustedGuardianSet(
  a: Tokened,
  c: OwnedCapsule,
): Promise<{ version: number; guardians: SetMember[] }> {
  const scope = `capsule:${c.id}`;
  const floor = (await readNotes(a.owner.address, `capsule-set:${c.id}`, { oneNode: "never" })).reduce(
    (m, x) => Math.max(m, Number(hexToBigInt(x.value))),
    0,
  );
  const least = Math.max(seenVersion(a.owner.address, scope), floor);
  if (!c.guardianSet) return { version: least, guardians: [] };
  let set: GuardianSet;
  try {
    set = GuardianSetSchema.parse(
      verifyRecord(c.guardianSet, { kind: "capsule", signer: a.owner.address, pqPublicKey: a.keys.pq.publicKey }),
    );
  } catch {
    throw new Error(NOT_SIGNED);
  }
  if (set.capsule !== c.id || set.owner !== a.owner.address) throw new Error(NOT_SIGNED);
  if (set.version < least) return { version: least, guardians: [] };
  noteVersion(a.owner.address, scope, set.version);
  return set;
}

/** Sign and send the next guardian set, with `g` confirmed (their records checked here) or removed. */
async function changeGuardianSet(a: Tokened, id: string, g: string, confirm: boolean): Promise<void> {
  const c = (await ownedCapsules(a)).find((x) => x.id === id);
  if (!c) throw new Error("This capsule could not be found. Nothing changed.");
  const base = await trustedGuardianSet(a, c);
  const others = base.guardians.filter((x) => x.address !== g);
  const guardians = confirm
    ? [
        ...others,
        {
          address: g,
          ...(await guardianRecords(
            a,
            id,
            c.guardians.find((r) => r.guardian === g),
          )),
        },
      ]
    : others;
  const set = signRecord({
    kind: "capsule",
    body: GuardianSetSchema.parse({
      v: 1,
      type: "guardian-set",
      capsule: id,
      owner: a.owner.address,
      version: base.version + 1,
      guardians,
      at: new Date().toISOString(),
    }),
    signer: a.owner.address,
    classical: a.keys.classical,
    pq: a.keys.pq,
  });
  // A removal is written on QoreChain first: from then on no device, not even a new one, accepts an older list that
  // still names them. Should the server then fail to keep the new set, the guardians are only confirmed again (safe).
  if (!confirm) await addNote(a.owner, `capsule-set:${id}`, hexOfNumber(BigInt(set.body.version), { size: 32 }));
  if (confirm) await api.post(`/owner/capsules/${id}/guardians/${g}/confirm`, { set }, T(a));
  else await api.del(`/owner/capsules/${id}/guardians/${g}`, T(a), { set });
  noteVersion(a.owner.address, `capsule:${id}`, set.body.version);
}

/**
 * Every guardian a capsule's shares are about to be sealed to must be in the owner's own newest signed set, and must
 * still show the invite and acceptance that set names, both signatures checked here. So the server can neither add
 * anyone nor bring back someone the owner removed. Throws, with nothing sealed, otherwise.
 */
async function proveGuardians(a: Tokened, capsuleId: string, guardians: string[]): Promise<void> {
  const c = (await ownedCapsules(a)).find((x) => x.id === capsuleId);
  if (!c) throw new Error(NOT_SIGNED);
  const set = await trustedGuardianSet(a, c);
  const listed = set.guardians.map((x) => x.address).sort();
  if (listed.length !== guardians.length || [...guardians].sort().some((g, i) => g !== listed[i]))
    throw new Error(NOT_SIGNED);
  for (const m of set.guardians) {
    const got = await guardianRecords(
      a,
      capsuleId,
      c.guardians.find((r) => r.guardian === m.address && r.status === "confirmed"),
    );
    if (got.invite !== m.invite || got.accept !== m.accept) throw new Error(NOT_SIGNED);
  }
}

/**
 * Reads for work nobody is watching (the guardian's hand-over pass): never on one node, and never a question; if a
 * node is down the pass waits for the next run (ARCHITECTURE 8k).
 */
const UNWATCHED = { oneNode: "never" } as const;

// ---- lists ----------------------------------------------------------------------------------------

export type GuardianStatus = "invited" | "accepted" | "confirmed" | "declined" | "removed";
export interface OwnedCapsule {
  id: string;
  label: string;
  state: "draft" | "armed" | "cancelled";
  draftEnvelope: string;
  plan: Signed<CapsulePlan> | null;
  /** The owner's signed guardian set, newest version (core peoplesets.ts), or null before the first confirm. */
  guardianSet: Signed<GuardianSet> | null;
  armedTx: string | null;
  createdAt: string;
  updatedAt: string;
  guardians: { guardian: string; status: GuardianStatus; invite: Signed<CapsuleInvite>; accept: unknown }[];
  releases: { guardian: string; recipient: string; at: string }[];
}
export const ownedCapsules = async (a: Tokened) =>
  (await api.get<{ capsules: OwnedCapsule[] }>("/owner/capsules", T(a))).capsules;

export interface GuardedCapsule {
  id: string;
  owner: string;
  label: string;
  state: "draft" | "armed" | "cancelled";
  status: GuardianStatus;
  invite: Signed<CapsuleInvite>;
  plan: Signed<CapsulePlan> | null;
  released: { recipient: string; version: number }[];
}
export const guardedCapsules = async (a: Tokened) =>
  (await api.get<{ capsules: GuardedCapsule[] }>("/capsules/guarding", T(a))).capsules;

export interface CapsuleForMe {
  id: string;
  owner: string;
  label: string;
  state: "armed" | "cancelled";
  plan: Signed<CapsulePlan>;
  pieces: { guardian: string; envelope: string; version: number }[];
}
export const capsulesForMe = async (a: Tokened) =>
  (await api.get<{ capsules: CapsuleForMe[] }>("/capsules/for-me", T(a))).capsules;

// ---- guardians ------------------------------------------------------------------------------------

export async function inviteGuardian(
  a: Tokened,
  d: Pick<CapsuleDraft, "id" | "label">,
  guardian: string,
): Promise<void> {
  const body = CapsuleInviteSchema.parse({
    v: 1,
    type: "guardian-invite",
    capsule: d.id,
    owner: a.owner.address,
    guardian,
    label: d.label.trim() || "Untitled capsule",
    at: new Date().toISOString(),
  });
  const invite = signRecord({
    kind: "capsule",
    body,
    signer: a.owner.address,
    classical: a.keys.classical,
    pq: a.keys.pq,
  });
  await api.post(`/owner/capsules/${d.id}/guardians`, { invite }, T(a));
}
/** Confirm a guardian after their safety words matched: a new version of the owner's signed guardian set. */
export const confirmGuardian = (a: Tokened, id: string, g: string) => changeGuardianSet(a, id, g, true);
/** Remove a guardian: a new version of the owner's signed guardian set without them. */
export const removeGuardian = (a: Tokened, id: string, g: string) => changeGuardianSet(a, id, g, false);
export const deleteDraft = (a: Tokened, id: string) => api.del(`/owner/capsules/${id}`, T(a));

export async function acceptGuarding(a: Tokened, c: GuardedCapsule): Promise<void> {
  const body = CapsuleAcceptSchema.parse({
    v: 1,
    type: "guardian-accept",
    capsule: c.id,
    owner: c.owner,
    guardian: a.owner.address,
    at: new Date().toISOString(),
  });
  const accept = signRecord({
    kind: "capsule",
    body,
    signer: a.owner.address,
    classical: a.keys.classical,
    pq: a.keys.pq,
  });
  await api.post(`/capsules/${c.id}/accept`, { accept }, T(a));
}
export const declineGuarding = (a: Tokened, id: string) => api.post(`/capsules/${id}/decline`, {}, T(a));

// ---- arming ---------------------------------------------------------------------------------------

/** What blocks arming, in plain words. */
/**
 * Why an opening time cannot be used, or null when it can: it must be at least five minutes ahead, so it is still in
 * the future when the plan reaches QoreChain. Said in the When step as the time is picked, and again at Confirm.
 */
export function releaseTimeProblem(releaseAt: string | null, now = Date.now()): string | null {
  const at = releaseAt ? Date.parse(releaseAt) : NaN;
  if (Number.isNaN(at)) return "Choose a time at least five minutes from now.";
  if (at <= now) return "That time has passed. Choose a time at least five minutes from now.";
  if (at < now + 5 * 60_000) return "Choose a time at least five minutes from now.";
  return null;
}

export function armProblems(d: CapsuleDraft, confirmed: string[], armed: boolean): string[] {
  const out: string[] = [];
  if (!d.label.trim()) out.push("Give the capsule a name its guardians and recipients will see.");
  if (d.recipients.length === 0) out.push("Choose at least one recipient.");
  for (const r of d.recipients)
    if (!r.message.trim() && r.files.length === 0)
      out.push(`Give ${r.name ? `@${r.name}` : "each recipient"} a message or a file.`);
  if (confirmed.length === 0) out.push("Add at least one guardian, and confirm them after they accept.");
  if (d.threshold < 1 || d.threshold > Math.max(1, confirmed.length))
    out.push("Choose how many guardians must hand over their pieces.");
  const time = !armed && d.mode === "at-time" ? releaseTimeProblem(d.releaseAt) : null;
  if (time) out.push(time);
  return [...new Set(out)];
}

/** One recipient's piece from one guardian: the seed itself (one guardian, or any one is enough) or a Shamir share. */
interface Piece {
  v: 1;
  recipient: string;
  kind: "seed" | "share";
  value: string;
}

export type ArmStep = "check" | "content" | "pieces" | "chain" | "sign";

/**
 * Seal everything for the plan and record it on chain: a new capsule is created;
 * an armed one gets a new plan (new seeds, so removed guardians' pieces stop fitting).
 */
export async function arm(
  a: Tokened,
  d: CapsuleDraft,
  confirmed: string[],
  prior: Signed<CapsulePlan> | null,
  onStep: (s: ArmStep) => void,
): Promise<string> {
  const problems = armProblems(d, confirmed, prior !== null);
  if (problems.length) throw new Error(problems[0]);
  // A new capsule's id must start with its owner's address (CapsuleVault BadId); a draft made before that rule
  // would be refused on chain after everything was sealed, so it is caught here first.
  if (!prior && !capsuleIdOf(hexId(d.id), a.owner.evm))
    throw new Error(
      "This draft was started before Mizuhiki's contracts changed, and QoreChain would refuse it. Start a new capsule. Nothing was sent.",
    );
  onStep("check");
  await proveGuardians(a, d.id, confirmed);
  onStep("content");
  const guardianKeys = await Promise.all(
    confirmed.map(async (g) => ({ g, key: await resolveOwner(g, await cardOf(g)) })),
  );
  const recipients: CapsulePlan["recipients"] = [];
  const pieces: CapsulePlan["pieces"] = [];
  for (const r of d.recipients) {
    const seed = randomBytes(32);
    const files = d.files.filter((f) => r.files.includes(f.fileId));
    const content = sealItem({
      purpose: Purpose.capsule(d.id),
      readers: [publicRecipient(sealKeysFromSeed(seed))],
      plaintext: utf8(JSON.stringify({ v: 1, label: d.label, message: r.message, files, from: a.owner.address })),
      anonymous: true,
    });
    await api.put("/blobs", content.envelope);
    recipients.push({ address: r.address, content: content.hash, files: files.length });
    onStep("pieces");
    const values: Piece[] =
      d.threshold === 1 || confirmed.length === 1
        ? confirmed.map(() => ({ v: 1, recipient: r.address, kind: "seed", value: toHex(seed) }))
        : (await splitSecret(seed, confirmed.length, d.threshold)).shares.map((s) => ({
            v: 1,
            recipient: r.address,
            kind: "share",
            value: toHex(s),
          }));
    for (const [i, { g, key }] of guardianKeys.entries()) {
      const s = sealItem({
        purpose: Purpose.capsuleShare(d.id),
        readers: [key],
        plaintext: utf8(JSON.stringify(values[i])),
        context: r.address,
        anonymous: true,
      });
      await api.put("/blobs", s.envelope);
      pieces.push({ guardian: g, recipient: r.address, envelope: s.hash });
    }
  }
  const releaseAt = d.mode === "at-time" && d.releaseAt ? Math.floor(Date.parse(d.releaseAt) / 1000) : 0;
  const plan = CapsulePlanSchema.parse({
    v: 1,
    id: d.id,
    owner: a.owner.address,
    label: d.label.trim(),
    mode: prior?.body.mode ?? d.mode,
    releaseAt: prior?.body.releaseAt ?? releaseAt,
    waitSeconds: prior?.body.waitSeconds ?? (d.mode === "after-wait" ? d.waitSeconds : 0),
    quietSeconds: prior?.body.quietSeconds ?? (d.mode === "if-quiet" ? d.quietSeconds : 0),
    accessSeconds: prior?.body.accessSeconds ?? d.accessSeconds,
    guardians: confirmed,
    threshold: Math.min(d.threshold, confirmed.length),
    recipients,
    pieces,
    deleteAfter: d.deleteAfter,
    version: (prior?.body.version ?? 0) + 1,
    at: new Date().toISOString(),
  });
  const bad = planProblems(plan);
  if (bad.length) throw new Error(bad[0]);
  onStep("chain");
  const hash = planHash(plan);
  const txHash = prior
    ? await setCapsuleGuardiansOnChain(a.owner, hexId(d.id), confirmed.map(evmOf), plan.threshold, hash)
    : await createCapsuleOnChain(a.owner, {
        id: hexId(d.id),
        mode: MODE_INDEX[plan.mode],
        guardians: confirmed.map(evmOf),
        threshold: plan.threshold,
        releaseAt: BigInt(plan.releaseAt),
        waitSeconds: BigInt(plan.waitSeconds),
        quietSeconds: BigInt(plan.quietSeconds),
        accessSeconds: BigInt(plan.accessSeconds),
        planHash: hash,
      });
  onStep("sign");
  const record = signRecord({
    kind: "capsule",
    body: plan,
    signer: a.owner.address,
    classical: a.keys.classical,
    pq: a.keys.pq,
  });
  await api.put(
    `/owner/capsules/${d.id}/plan`,
    { plan: record, txHash, files: d.files.flatMap((f) => f.chunks) },
    T(a),
  );
  return txHash;
}

// ---- owner actions on chain -----------------------------------------------------------------------

/**
 * Check in ("I'm here"). The relay sends a check-in at most once an hour (ARCHITECTURE 8j; the vault's shortest quiet
 * time is a day, so an hour never matters), so one within the last hour is answered here, from QoreChain's own record,
 * with nothing sent.
 */
/**
 * An owner's safety action (check in, refuse a request, release now, cancel). When QoreChain refuses it because its
 * post-quantum service is silent, the outage is recorded on CapsuleVault (which checks for itself), so no capsule can
 * open until a day after the service answers again, and the owner is told so.
 */
async function safetyAction(a: Pick<Account, "owner">, act: () => Promise<string>): Promise<string> {
  try {
    return await act();
  } catch (e) {
    if (!(await pqcSilent())) throw e;
    await noteOutageOnChain(a.owner);
    throw new Error(
      "QoreChain's post-quantum service is not answering, so this step cannot be signed right now. The outage is now recorded on QoreChain: none of your capsules can open until a day after the service answers again, so you can try again then.",
      { cause: e },
    );
  }
}

export async function checkIn(a: Account): Promise<string> {
  const [last, now] = await Promise.all([lastCheckInOf(a.owner.evm), chainNow()]);
  if (last > 0n && now - last < 3600n)
    throw new Error(
      `You checked in ${String(Math.max(1, Math.round(Number(now - last) / 60)))} minutes ago, so your quiet clock has already restarted. Nothing was sent.`,
    );
  return safetyAction(a, () => checkInOnChain(a.owner));
}
export const reject = (a: Account, id: string) => safetyAction(a, () => rejectCapsuleRequest(a.owner, hexId(id)));
export const approveNow = (a: Account, id: string) => safetyAction(a, () => releaseCapsuleNow(a.owner, hexId(id)));
export async function cancel(a: Tokened, id: string): Promise<string> {
  const tx = await safetyAction(a, () => cancelCapsuleOnChain(a.owner, hexId(id)));
  await api.post(`/owner/capsules/${id}/cancelled`, {}, T(a));
  return tx;
}

/**
 * While QoreChain's post-quantum service is silent, an owner with a live capsule keeps the outage recorded: once on
 * opening their capsules, and again whenever the last record is more than half a day old, so a long outage never runs
 * past its grace day unseen. Returns whether the service is silent now.
 */
export async function keepOutageRecorded(a: Pick<Account, "owner">): Promise<boolean> {
  if (!(await pqcSilent())) return false;
  const [last, now] = await Promise.all([pqcOutageAtOnChain(), chainNow()]);
  if (last === 0n || now - last > 12n * 3600n) await noteOutageOnChain(a.owner);
  return true;
}
export const requestRelease = (a: Account, id: string) => requestCapsuleRelease(a.owner, hexId(id));
/**
 * How long a screen or a background pass may reuse a capsule's two-node read (packages/chain readCapsule). Bursts of
 * events then cost the public nodes one read per capsule, not one per event. Opening a capsule always reads afresh.
 */
export const SCREEN_READ_MAX_AGE_MS = 15_000;
export const chainState = (id: string, maxAgeMs = 0) => readCapsule(hexId(id), { maxAgeMs });
/** What a list shows: status and timings only (readCapsuleStatus), a few reads per capsule instead of the whole record. */
export const chainStatus = (id: string, maxAgeMs = 0) => readCapsuleStatus(hexId(id), { maxAgeMs });
export { chainNow };

// ---- release ---------------------------------------------------------------------------------------

export type Phase = "armed" | "requested" | "due" | "released" | "expired" | "cancelled" | "none";

/** One word for where a capsule stands, from the chain and the chain's clock. */
export function phaseOf(c: CapsuleStatusOnChain, now: bigint): Phase {
  if (c.status === "none") return "none";
  if (c.status === "cancelled") return "cancelled";
  if (c.status === "released") return now >= c.releasedAt + c.accessSeconds ? "expired" : "released";
  if (c.opensAt !== 0n && now >= c.opensAt) return "due";
  return c.status === "requested" ? "requested" : "armed";
}

/** Check a plan against the owner's key on chain and the hash CapsuleVault keeps. */
async function trustedPlan(
  plan: Signed<CapsulePlan>,
  chain: CapsuleOnChain,
  reads: ReadOpts = {},
): Promise<CapsulePlan> {
  const pq = await pqKeyOnChain(plan.signer, reads);
  if (!pq.registered || !pq.publicKey || !pq.possessionProven) throw new Error("The owner's key is not on QoreChain.");
  const body = verifyRecord(plan, { kind: "capsule", signer: plan.body.owner, pqPublicKey: pq.publicKey });
  if (planHash(body).toLowerCase() !== chain.planHash.toLowerCase())
    throw new Error("This plan is not the one recorded on QoreChain. Nothing was handed over.");
  if (!chain.owner || chain.owner.toLowerCase() !== evmOf(body.owner).toLowerCase())
    throw new Error("QoreChain names a different owner. Nothing was handed over.");
  return body;
}

/** Capsules this tab has seen finished (cancelled, expired, or every piece handed over): never read again. */
const finished = new Set<string>();

/** Chain reads in flight at once during a guardian pass. */
export const READ_CONCURRENCY = 8;

export async function mapLimited<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const k = next++;
      out[k] = await fn(items[k] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * The guardian's part, run on its own whenever the dashboard is open: finalise a
 * release whose time has come, then re-seal this guardian's pieces to each
 * recipient. Capsule states are read from QoreChain in parallel; only the few that
 * are due or released are then handled one at a time (a finalise is a transaction
 * from this account, so those must not overlap). `onHanded` fires as soon as each
 * capsule's pieces are delivered, so the guardian hears about it at once, however
 * many other capsules they guard. Returns how many pieces each capsule got.
 */
export async function guardianPass(
  a: Tokened,
  list: GuardedCapsule[],
  o: { onHanded?: (id: string, pieces: number) => void } = {},
): Promise<{ id: string; handed: number; why?: string }[]> {
  const out: { id: string; handed: number; why?: string }[] = [];
  const todo = list.filter((c) => {
    if (c.state !== "armed" || !c.plan || c.status !== "confirmed" || finished.has(c.id)) return false;
    // Every piece of the current plan already handed over: nothing left to do, no chain read.
    const version = c.plan.body.version;
    const mine = c.plan.body.pieces.filter((x) => x.guardian === a.owner.address).length;
    if (mine > 0 && c.released.filter((r) => r.version === version).length >= mine) {
      finished.add(c.id);
      return false;
    }
    return true;
  });
  if (!todo.length) return out;
  const now = await chainNow(UNWATCHED);
  const read = await mapLimited(todo, READ_CONCURRENCY, async (c) => {
    try {
      // A reuse is safe here: pieces are handed over only on the stored status Released, which is final, and a
      // capsule that looks due is finalised on chain and read again before anything is handed over.
      return { c, chain: await readCapsuleStatus(hexId(c.id), { ...UNWATCHED, maxAgeMs: SCREEN_READ_MAX_AGE_MS }) };
    } catch (e) {
      out.push({ id: c.id, handed: 0, why: failureText(e, "Not handed over.") });
      return null;
    }
  });
  for (const r of read) {
    if (!r) continue;
    const ph0 = phaseOf(r.chain, now);
    // The scan may come from what this browser kept; the pass stops watching a capsule only on what both nodes say.
    if (ph0 === "cancelled" || ph0 === "expired") {
      const sure = await readCapsule(hexId(r.c.id), UNWATCHED).catch(() => null);
      if (sure && ["cancelled", "expired"].includes(phaseOf(sure, now))) finished.add(r.c.id);
      continue;
    }
    if (ph0 !== "due" && ph0 !== "released") continue;
    const c = r.c;
    try {
      // The full record (with its plan hash) for what is acted on: due ones after finalising, released ones from the
      // final-state memory (readCapsuleStatus already read them in full).
      if (ph0 === "due") await finalizeCapsule(a.owner, hexId(c.id));
      const chain = await readCapsule(hexId(c.id), UNWATCHED);
      const ph = phaseOf(chain, await chainNow(UNWATCHED));
      if (ph === "cancelled" || ph === "expired") finished.add(c.id);
      if (ph !== "released" || !c.plan) continue;
      const plan = await trustedPlan(c.plan, chain, UNWATCHED);
      const done = new Set(c.released.filter((x) => x.version === plan.version).map((x) => x.recipient));
      const items: { recipient: string; envelope: string }[] = [];
      for (const p of plan.pieces.filter((x) => x.guardian === a.owner.address && !done.has(x.recipient))) {
        const piece = openItem({
          purpose: Purpose.capsuleShare(c.id),
          envelope: await api.blob(p.envelope),
          keys: a.keys.seal,
          context: p.recipient,
        });
        const to = await resolveOwner(p.recipient, await cardOf(p.recipient), UNWATCHED);
        const sealed = sealItem({
          purpose: Purpose.capsuleShare(c.id),
          readers: [to],
          plaintext: piece,
          context: "release",
          anonymous: true,
        });
        await api.put("/blobs", sealed.envelope);
        items.push({ recipient: p.recipient, envelope: sealed.hash });
      }
      if (items.length) {
        await api.post(`/capsules/${c.id}/release`, { version: plan.version, items }, T(a));
        o.onHanded?.(c.id, items.length);
      }
      out.push({ id: c.id, handed: items.length });
    } catch (e) {
      out.push({ id: c.id, handed: 0, why: failureText(e, "Not handed over.") });
    }
  }
  return out;
}

export interface Opened {
  label: string;
  message: string;
  files: FileFacts[];
  from: string;
}

/** Gather this recipient's pieces, rebuild their seed, and open only their content. */
export async function openCapsule(a: Tokened, c: CapsuleForMe): Promise<Opened> {
  const chain = await readCapsule(hexId(c.id));
  if (chain.status !== "released") throw new Error("It has not opened yet.");
  const plan = await trustedPlan(c.plan, chain);
  const mine = plan.recipients.find((r) => r.address === a.owner.address);
  if (!mine) throw new Error("This capsule is not for you.");
  const pieces: Piece[] = [];
  for (const p of c.pieces.filter((x) => x.version === plan.version))
    pieces.push(
      JSON.parse(
        fromUtf8(
          openItem({
            purpose: Purpose.capsuleShare(c.id),
            envelope: await api.blob(p.envelope),
            keys: a.keys.seal,
            context: "release",
          }),
        ),
      ) as Piece,
    );
  const direct = pieces.find((p) => p.kind === "seed" && p.recipient === a.owner.address);
  let seed: Uint8Array;
  if (direct) seed = fromHex(direct.value);
  else {
    const shares = pieces.filter((p) => p.kind === "share" && p.recipient === a.owner.address);
    if (shares.length < plan.threshold)
      throw new Error(`Guardians who have handed over their pieces so far: ${shares.length} of ${plan.threshold}.`);
    seed = await combineShares(
      shares.map((p) => fromHex(p.value)),
      plan.threshold,
    );
  }
  const plain = openItem({
    purpose: Purpose.capsule(c.id),
    envelope: await api.blob(mine.content),
    keys: sealKeysFromSeed(seed),
  });
  return JSON.parse(fromUtf8(plain)) as Opened;
}

/** Finalise a capsule whose time has come (anyone may). */
export const finalize = (a: Account, id: string) => finalizeCapsule(a.owner, hexId(id));
