/**
 * The spare key's wait and veto on QoreChain (ARCHITECTURE 8s, W7.5; contracts/src/RecoveryVault.sol). The owner
 * records who holds pieces and how many rebuild the phrase; a new device opens an attempt bound to its one-time key;
 * each contact approves it with their own key; when enough have, a fixed 48-hour wait starts that the owner can stop
 * with one signed veto; after it, anyone records the release, and only then do contacts' devices hand their pieces
 * over. Every read here is made on both public nodes at one block.
 */
import { concatHex, encodeAbiParameters, encodeFunctionData, keccak256, type Address, type Hex } from "viem";
import { recoveryVaultAbi } from "./abi";
import { CONTRACTS } from "./deployment";
import { Action } from "./evm";
import { addressOf, bitsOf, mapSlot, plusSlot, snapshot, type ReadOpts } from "./nodes";
import { relaySubmit } from "./relay";
import { sendSigned, submitCall, type Owner, type Submitted } from "./submit";

/** RecoveryVault's storage (forge inspect RecoveryVault storageLayout; pinned by test/layout.test.ts). */
export const RECOVERY_SLOTS = { setups: 1n, isContact: 2n, attempts: 3n, approved: 4n, pqcOutageAt: 5n } as const;
/** The contract's own constants (RecoveryVault.WAIT, ATTEMPT_LIFE, OUTAGE_GRACE). */
export const RECOVERY_WAIT_SECONDS = 48n * 3600n;
export const RECOVERY_ATTEMPT_LIFE_SECONDS = 7n * 86_400n;
export const RECOVERY_OUTAGE_GRACE_SECONDS = 86_400n;

export type AttemptStatus = "none" | "open" | "waiting" | "released" | "vetoed";
const STATUS: AttemptStatus[] = ["none", "open", "waiting", "released", "vetoed"];

/** The one-time key of a recovering device, as the attempt binds it: keccak256 of its ML-KEM and X25519 public keys. */
export const recoveryKeyHash = (recipient: { mlkem: string; x25519: string }): Hex =>
  keccak256(concatHex([`0x${recipient.mlkem}`, `0x${recipient.x25519}`]));

/** An attempt's id: RecoveryVault.idOf(owner, keyHash). */
export const recoveryAttemptId = (owner: Address, keyHash: Hex): Hex =>
  keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [owner, keyHash]));

export interface AttemptOnChain {
  status: AttemptStatus;
  owner: Address;
  version: number;
  approvals: number;
  openedAt: bigint;
  waitFrom: bigint;
  releasedAt: bigint;
  keyHash: Hex;
  /** The owner's contacts as the contract holds them now: their version and how many pieces rebuild the phrase. */
  current: { version: number; threshold: number };
  /** When it may be released if nothing changes (0n: no wait running, or the contacts changed since it opened). */
  releasesAt: bigint;
  block: bigint;
  time: bigint;
}

/** An attempt and the owner's current contact set, on both nodes at one block. */
export async function readAttempt(id: Hex, opts: ReadOpts = {}): Promise<AttemptOnChain> {
  const snap = await snapshot(opts);
  const base = mapSlot("bytes32", id, RECOVERY_SLOTS.attempts);
  const v = CONTRACTS.recoveryVault;
  const [w0, w1, w2, outage] = await Promise.all([
    snap.storage(v, base),
    snap.storage(v, plusSlot(base, 1n)),
    snap.storage(v, plusSlot(base, 2n)),
    snap.storage(v, `0x${RECOVERY_SLOTS.pqcOutageAt.toString(16).padStart(64, "0")}`),
  ]);
  const owner = addressOf(w0);
  const setup = await snap.storage(v, mapSlot("address", owner, RECOVERY_SLOTS.setups));
  const status = STATUS[Number(bitsOf(w0, 20, 1))] ?? "none";
  const version = Number(bitsOf(w0, 21, 4));
  const current = { version: Number(bitsOf(setup, 0, 4)), threshold: Number(bitsOf(setup, 4, 1)) };
  const waitFrom = bitsOf(w1, 8, 8);
  const outageAt = bitsOf(outage, 0, 8);
  let releasesAt = 0n;
  if (status === "waiting" && version === current.version) {
    const at = waitFrom + RECOVERY_WAIT_SECONDS;
    const graceEnd = outageAt === 0n ? 0n : outageAt + RECOVERY_OUTAGE_GRACE_SECONDS;
    releasesAt = at < graceEnd ? graceEnd : at;
  }
  return {
    status,
    owner,
    version,
    approvals: Number(bitsOf(w0, 25, 1)),
    openedAt: bitsOf(w1, 0, 8),
    waitFrom,
    releasedAt: bitsOf(w1, 16, 8),
    keyHash: w2 !== "0x" ? w2 : `0x${"0".repeat(64)}`,
    current,
    releasesAt,
    block: snap.height,
    time: snap.time,
  };
}

/** Whether `contact` has approved attempt `id`, on both nodes. */
export async function hasApproved(id: Hex, contact: Address, opts: ReadOpts = {}): Promise<boolean> {
  const snap = await snapshot(opts);
  const inner = mapSlot("bytes32", id, RECOVERY_SLOTS.approved);
  const w = await snap.storage(CONTRACTS.recoveryVault, mapSlot("address", contact, inner));
  return bitsOf(w, 0, 1) === 1n;
}

/** The owner's contact set on chain (version 0: none recorded): its version, threshold and how many contacts. */
export async function recoverySetupOf(
  owner: Address,
  opts: ReadOpts = {},
): Promise<{ version: number; threshold: number; count: number }> {
  const snap = await snapshot(opts);
  const base = mapSlot("address", owner, RECOVERY_SLOTS.setups);
  // Setup { uint32 version; uint8 threshold; address[] contacts }: the array's length is the struct's second word.
  const [w, len] = await Promise.all([
    snap.storage(CONTRACTS.recoveryVault, base),
    snap.storage(CONTRACTS.recoveryVault, plusSlot(base, 1n)),
  ]);
  return {
    version: Number(bitsOf(w, 0, 4)),
    threshold: Number(bitsOf(w, 4, 1)),
    count: Number(bitsOf(len, 0, 32)),
  };
}

/**
 * Whether the contract holds exactly this contact set for `owner` now: same threshold, same number of contacts, and
 * every one of `contacts` listed under the current version.
 */
export async function recoverySetupMatches(
  owner: Address,
  contacts: readonly Address[],
  threshold: number,
  opts: ReadOpts = {},
): Promise<{ matches: boolean; version: number }> {
  const s = await recoverySetupOf(owner, opts);
  if (s.version === 0 || s.threshold !== threshold || s.count !== contacts.length)
    return { matches: false, version: s.version };
  for (const c of contacts)
    if (!(await isRecoveryContact(owner, s.version, c, opts))) return { matches: false, version: s.version };
  return { matches: true, version: s.version };
}

/** Whether `contact` is one of `owner`'s contacts under contact-set `version`, on both nodes. */
export async function isRecoveryContact(
  owner: Address,
  version: number,
  contact: Address,
  opts: ReadOpts = {},
): Promise<boolean> {
  const snap = await snapshot(opts);
  // isContact is slot 2: mapping(address owner => mapping(uint32 version => mapping(address contact => bool))). A
  // uint32 key is hashed as its 32-byte big-endian word, the same bytes as that number in bytes32 form.
  const byOwner = mapSlot("address", owner, RECOVERY_SLOTS.isContact);
  const byVersion = mapSlot("bytes32", `0x${version.toString(16).padStart(64, "0")}`, byOwner);
  const w = await snap.storage(CONTRACTS.recoveryVault, mapSlot("address", contact, byVersion));
  return bitsOf(w, 0, 1) === 1n;
}

const vault = { address: CONTRACTS.recoveryVault, abi: recoveryVaultAbi } as const;

/** Record the owner's contacts and threshold, as version `version` (each re-split of the pieces is one). */
export function setRecoveryContacts(
  owner: Owner,
  version: number,
  contacts: readonly Address[],
  threshold: number,
): Promise<Submitted> {
  return sendSigned(
    owner,
    { ...vault, functionName: "setContacts", args: [owner.evm, version, contacts, threshold] },
    Action.recoverySetContacts(version, contacts, threshold),
  );
}

/**
 * Open an attempt for `owner` bound to a new device's one-time key. Anyone may: it gives nobody anything by itself. A
 * new device has no account and no session, so by default it goes through the relay without one (relay.ts
 * ANONYMOUS_CALLS); a `sender` with funds of its own sends it instead.
 */
export async function openRecoveryAttempt(
  owner: Address,
  keyHash: Hex,
  sender?: Owner,
): Promise<{ id: Hex; txHash: string }> {
  const id = recoveryAttemptId(owner, keyHash);
  if (sender)
    return {
      id,
      txHash: (await submitCall(sender, { ...vault, functionName: "open", args: [owner, keyHash] })).txHash,
    };
  const data = encodeFunctionData({ ...vault, functionName: "open", args: [owner, keyHash] });
  return { id, txHash: (await relaySubmit(null, { to: CONTRACTS.recoveryVault, data })).txHash };
}

/** A contact approves an attempt, signed with their own key, after comparing the device's six words with the owner. */
export function approveRecovery(contact: Owner, id: Hex, keyHash: Hex): Promise<Submitted> {
  return sendSigned(
    contact,
    { ...vault, functionName: "approve", args: [id, contact.evm] },
    Action.recoveryApprove(id, keyHash),
  );
}

/** "It wasn't me": the owner stops an attempt before it is released. */
export function vetoRecovery(owner: Owner, id: Hex): Promise<Submitted> {
  return sendSigned(owner, { ...vault, functionName: "veto", args: [id, owner.evm] }, Action.recoveryVeto(id));
}

/** Record a release whose wait has passed without a veto. Needs no key; goes through the relay without a session. */
export async function finalizeRecovery(id: Hex, sender?: Owner): Promise<string> {
  if (sender) return (await submitCall(sender, { ...vault, functionName: "finalize", args: [id] })).txHash;
  const data = encodeFunctionData({ ...vault, functionName: "finalize", args: [id] });
  return (await relaySubmit(null, { to: CONTRACTS.recoveryVault, data })).txHash;
}
