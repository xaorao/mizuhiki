/**
 * CapsuleVault (spec 5.14, ARCHITECTURE 8e): reads and the owner's and
 * guardians' actions, each authorised by that account's ML-DSA-87 signature
 * inside the contract. `finalize` needs no authority and is called by whoever
 * opens a capsule whose time has come.
 */
import { encodeFunctionData, getAddress, keccak256, parseAbi, toHex, type Address, type Hex } from "viem";
import { capsuleVaultAbi } from "./abi";
import { CONTRACTS } from "./deployment";
import { NETWORK } from "./config";
import { Action, publicClient, type CapsulePlan as ChainPlan } from "./evm";
import { sendSigned, submitCall, type Owner } from "./submit";
import { ChainError } from "./errors";
import { addressOf, bitsOf, mapSlot, plusSlot, snapshot, writeSerial, type ReadOpts, type Snapshot } from "./nodes";

const vault = { address: CONTRACTS.vault, abi: capsuleVaultAbi } as const;

export const CAPSULE_STATUS = ["none", "armed", "requested", "released", "cancelled"] as const;
export type CapsuleStatus = (typeof CAPSULE_STATUS)[number];

export interface CapsuleOnChain {
  owner: Address | null;
  mode: 0 | 1 | 2;
  status: CapsuleStatus;
  threshold: number;
  releaseAt: bigint;
  waitSeconds: bigint;
  quietSeconds: bigint;
  accessSeconds: bigint;
  createdAt: bigint;
  requestedAt: bigint;
  releasedAt: bigint;
  requestedBy: Address | null;
  planHash: Hex;
  guardians: Address[];
  /** When it opens if nothing changes (0: no time running). */
  opensAt: bigint;
  /** The owner's last signed check-in (0: never), read while the capsule is armed or requested; 0 once it is finished. */
  lastCheckIn: bigint;
  /**
   * When QoreChain's post-quantum precompiles were last found silent, the capsule cannot open before this (a day after
   * the outage); set only while that is what decides `opensAt`, else 0. The owner has until then to check in or cancel.
   */
  outageGraceUntil: bigint;
}

const zero = (a: Address) => (/^0x0{40}$/i.test(a) ? null : getAddress(a));

/** CapsuleVault storage slots (`forge inspect CapsuleVault storageLayout`; pinned by test/layout.test.ts). */
export const VAULT_SLOTS = { capsules: 1n, guardians: 2n, lastCheckIn: 4n, pqcOutageAt: 5n } as const;
/** CapsuleVault.OUTAGE_GRACE: releases wait this long after QoreChain's post-quantum precompiles were last silent. */
export const OUTAGE_GRACE_SECONDS = 86_400n;
/** A vault returns at most this many guardians per capsule (MAX_GUARDIANS in CapsuleVault.sol). */
const MAX_GUARDIANS = 16n;

/**
 * A capsule as CapsuleVault stores it, read from storage on both QoreChain nodes at one block (ARCHITECTURE 8k): its
 * stored status is what a guardian releases pieces on. Capsule layout: owner (bytes 0-19), mode (20), status (21),
 * threshold (22), releaseAt (23-30) in word 0; waitSeconds, quietSeconds, accessSeconds, createdAt (8 bytes each) in
 * word 1; requestedAt, releasedAt in word 2; requestedBy in word 3; planHash in word 4. `opensAt` is computed here
 * exactly as the contract's view computes it.
 */
/**
 * Released and cancelled are final: CapsuleVault changes a capsule only while it is armed or requested (`_live`), and
 * `create` refuses an id already used. So a capsule both nodes agreed is released or cancelled is not read again in
 * this program; an account with many finished capsules then costs the public nodes nothing for them.
 */
const finished = new Map<string, CapsuleOnChain>();
const MAX_FINISHED = 5000;

/**
 * Where finished capsules are also kept between page loads (a browser's own storage; the web app sets it). Only
 * two-node reads of a released or cancelled capsule are kept, and a kept entry that does not parse as one is ignored.
 */
export interface FinishedStore {
  get(key: string): string | null;
  set(key: string, value: string): void;
}
let store: FinishedStore | null = null;
export function configureFinishedCapsules(s: FinishedStore | null): void {
  store = s;
}
/** Forget what this program remembers about capsules (tests: a new page load). */
export function resetCapsuleMemory(): void {
  finished.clear();
  stored.clear();
  recent.clear();
  recentStatus.clear();
  inflight.clear();
}
/** The network, the vault and the entry format are in the key: a change to any of them never reuses an old entry. */
const storeKey = (key: string) => `${NETWORK.chainId}:${CONTRACTS.vault.toLowerCase()}:v1:${key}`;
/**
 * Entries kept in the browser's storage are not authenticated: anyone who can write this site's storage could plant
 * one. So they only ever spare a screen or a scan a read (`stored`, apart from `finished`): a read that acts on a
 * capsule (handing pieces over, opening it) uses only what both nodes said in this program, never a kept entry.
 */
const stored = new Map<string, CapsuleOnChain>();
const BIG = [
  "releaseAt",
  "waitSeconds",
  "quietSeconds",
  "accessSeconds",
  "createdAt",
  "requestedAt",
  "releasedAt",
  "opensAt",
  "lastCheckIn",
  "outageGraceUntil",
] as const;
function fromStore(key: string): CapsuleOnChain | undefined {
  const hit = stored.get(key);
  if (hit) return hit;
  try {
    const raw = store?.get(storeKey(key));
    if (!raw) return undefined;
    const c = JSON.parse(raw, (_, v: unknown) =>
      typeof v === "string" && /^\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v,
    ) as Record<string, unknown>;
    // The whole shape, or nothing: a damaged or older entry is read from QoreChain instead.
    const ok =
      (c["status"] === "released" || c["status"] === "cancelled") &&
      (c["mode"] === 0 || c["mode"] === 1 || c["mode"] === 2) &&
      typeof c["threshold"] === "number" &&
      BIG.every((f) => typeof c[f] === "bigint") &&
      (c["owner"] === null || (typeof c["owner"] === "string" && /^0x[0-9a-fA-F]{40}$/.test(c["owner"]))) &&
      (c["requestedBy"] === null ||
        (typeof c["requestedBy"] === "string" && /^0x[0-9a-fA-F]{40}$/.test(c["requestedBy"]))) &&
      typeof c["planHash"] === "string" &&
      /^0x[0-9a-f]{64}$/.test(c["planHash"]) &&
      Array.isArray(c["guardians"]) &&
      c["guardians"].every((g: unknown) => typeof g === "string" && /^0x[0-9a-fA-F]{40}$/.test(g));
    if (!ok) return undefined;
    stored.set(key, c as unknown as CapsuleOnChain);
    return c as unknown as CapsuleOnChain;
  } catch {
    return undefined; // storage refused or the entry is damaged: read it from QoreChain instead
  }
}
function keepFinished(key: string, c: CapsuleOnChain): void {
  if (finished.size >= MAX_FINISHED) finished.clear();
  finished.set(key, c);
  try {
    store?.set(
      storeKey(key),
      JSON.stringify(c, (_, v: unknown) => (typeof v === "bigint" ? `${v.toString()}n` : v)),
    );
  } catch {
    // Storage refused (private window, full): memory only.
  }
}

/**
 * Live capsules, for screens and passes that read the same capsules again and again: a read both nodes agreed on is
 * reused for up to `maxAgeMs` (the caller chooses; 0, the default, always reads), and never after this program has
 * written anything. Acting on a capsule (opening it, a server-side check) always reads afresh.
 */
const recent = new Map<string, { at: number; serial: number; value: CapsuleOnChain }>();
export type CapsuleReadOpts = ReadOpts & { maxAgeMs?: number };

/** Reads of the same capsule asked for at the same time share one trip to the nodes. */
const inflight = new Map<string, { serial: number; p: Promise<CapsuleOnChain> }>();

export async function readCapsule(id: Hex, opts: CapsuleReadOpts = {}): Promise<CapsuleOnChain> {
  const key = id.toLowerCase();
  // A kept entry spares a screen (maxAgeMs) a read; a read that acts never takes one.
  const known = finished.get(key) ?? (opts.maxAgeMs ? fromStore(key) : undefined);
  if (known) return known;
  // A screen's read may share one already on its way with the same one-node setting; an action's read makes its own.
  const flight = `${key}|${opts.oneNode ?? "ask"}`;
  const going = inflight.get(flight);
  if (opts.maxAgeMs && going && going.serial === writeSerial()) return going.p;
  const p = readCapsuleOnce(id, opts);
  if (opts.maxAgeMs) {
    const mine = { serial: writeSerial(), p };
    inflight.set(flight, mine);
    void p
      .finally(() => {
        if (inflight.get(flight) === mine) inflight.delete(flight);
      })
      .catch(() => undefined);
  }
  return p;
}

/**
 * What a list or a background pass needs to place a capsule (status, timings, when it opens), without its guardian
 * list or plan hash: the record's first three words, and the owner's check-in for a live "if I go quiet" capsule, on
 * both nodes at one block. A released or cancelled capsule is read in full once (it is final and then remembered).
 * Anything that acts on a capsule reads it in full with readCapsule.
 */
export type CapsuleStatusOnChain = Omit<CapsuleOnChain, "guardians" | "requestedBy" | "planHash">;
const recentStatus = new Map<string, { at: number; serial: number; value: CapsuleStatusOnChain }>();

export async function readCapsuleStatus(id: Hex, opts: CapsuleReadOpts = {}): Promise<CapsuleStatusOnChain> {
  const key = id.toLowerCase();
  // A status read only places a capsule on a screen or in a scan, so a kept entry may stand in for it.
  const known = finished.get(key) ?? fromStore(key);
  if (known) return known;
  const serial = writeSerial();
  if (opts.maxAgeMs) {
    const r = recent.get(key) ?? recentStatus.get(key);
    if (r && r.serial === serial && Date.now() - r.at <= opts.maxAgeMs) return r.value;
  }
  const snap = await snapshot(opts);
  const base = mapSlot("bytes32", id, VAULT_SLOTS.capsules);
  const [w0, w1, w2] = await Promise.all([0n, 1n, 2n].map((i) => snap.storage(CONTRACTS.vault, plusSlot(base, i))));
  const statusId = Number(bitsOf(w0 ?? "0x", 21, 1));
  if (statusId === 3 || statusId === 4) return readCapsule(id, { ...opts, maxAgeMs: opts.maxAgeMs ?? 1 }); // final: read in full once, then remembered
  const out = await fields(snap, w0 ?? "0x", w1 ?? "0x", w2 ?? "0x");
  if (snap.check.nodes === 2) {
    if (recentStatus.size >= MAX_FINISHED) recentStatus.clear();
    recentStatus.set(key, { at: Date.now(), serial, value: out });
  }
  return out;
}

/** The status fields from a record's first three words, as CapsuleVault keeps and computes them. */
async function fields(snap: Snapshot, w0: Hex, w1: Hex, w2: Hex): Promise<CapsuleStatusOnChain> {
  const owner = zero(addressOf(w0));
  const mode = Number(bitsOf(w0, 20, 1)) as 0 | 1 | 2;
  const statusId = Number(bitsOf(w0, 21, 1));
  const live = statusId === 1 || statusId === 2;
  const checkedIn =
    owner && mode === 2 && live
      ? bitsOf(await snap.storage(CONTRACTS.vault, mapSlot("address", owner, VAULT_SLOTS.lastCheckIn)), 0, 8)
      : 0n;
  const c = {
    threshold: Number(bitsOf(w0, 22, 1)),
    releaseAt: bitsOf(w0, 23, 8),
    waitSeconds: bitsOf(w1, 0, 8),
    quietSeconds: bitsOf(w1, 8, 8),
    accessSeconds: bitsOf(w1, 16, 8),
    createdAt: bitsOf(w1, 24, 8),
    requestedAt: bitsOf(w2, 0, 8),
    releasedAt: bitsOf(w2, 8, 8),
  };
  // opensAt, as CapsuleVault.opensAt computes it: never earlier than a day after the last recorded outage.
  const raw = !live
    ? 0n
    : mode === 0
      ? c.releaseAt
      : mode === 1
        ? statusId === 2
          ? c.requestedAt + c.waitSeconds
          : 0n
        : (checkedIn > c.createdAt ? checkedIn : c.createdAt) + c.quietSeconds;
  const outage = live
    ? bitsOf(await snap.storage(CONTRACTS.vault, toHex(VAULT_SLOTS.pqcOutageAt, { size: 32 })), 0, 8)
    : 0n;
  const graceUntil = outage === 0n ? 0n : outage + OUTAGE_GRACE_SECONDS;
  const opensAt = raw !== 0n && raw < graceUntil ? graceUntil : raw;
  return {
    owner,
    mode,
    status: CAPSULE_STATUS[statusId] ?? "none",
    ...c,
    opensAt,
    lastCheckIn: checkedIn,
    outageGraceUntil: opensAt === graceUntil && graceUntil !== 0n ? graceUntil : 0n,
  };
}

async function readCapsuleOnce(id: Hex, opts: CapsuleReadOpts): Promise<CapsuleOnChain> {
  const key = id.toLowerCase();
  // Taken before reading: a write that lands while this read is in flight leaves it marked out of date.
  const serial = writeSerial();
  if (opts.maxAgeMs) {
    const r = recent.get(key);
    if (r && r.serial === serial && Date.now() - r.at <= opts.maxAgeMs) return r.value;
  }
  const snap = await snapshot(opts);
  const base = mapSlot("bytes32", id, VAULT_SLOTS.capsules);
  const arr = mapSlot("bytes32", id, VAULT_SLOTS.guardians);
  // The record's five words and the guardian count do not depend on each other: one round trip.
  const [w0, w1, w2, w3, w4, len] = await Promise.all([
    snap.storage(CONTRACTS.vault, base),
    snap.storage(CONTRACTS.vault, plusSlot(base, 1n)),
    snap.storage(CONTRACTS.vault, plusSlot(base, 2n)),
    snap.storage(CONTRACTS.vault, plusSlot(base, 3n)),
    snap.storage(CONTRACTS.vault, plusSlot(base, 4n)),
    snap.storage(CONTRACTS.vault, arr),
  ]);
  const count = bitsOf(len, 0, 32);
  if (count > MAX_GUARDIANS) throw new ChainError("REFUSED", "This capsule's record on QoreChain is not readable.");
  const first = keccak256(arr);
  // The status fields (with the owner's check-in) and the guardians go out together: the second and last round trip.
  const [st, ...guardians] = await Promise.all([
    fields(snap, w0, w1, w2),
    ...Array.from({ length: Number(count) }, (_, i) =>
      snap.storage(CONTRACTS.vault, plusSlot(first, BigInt(i))).then((w) => getAddress(addressOf(w))),
    ),
  ]);
  const out: CapsuleOnChain = {
    ...st,
    requestedBy: zero(addressOf(w3)),
    planHash: w4,
    guardians: guardians,
  };
  // Remembered only when both nodes agreed on it, never from one node's word.
  if (snap.check.nodes === 2) {
    if (out.status === "released" || out.status === "cancelled") {
      keepFinished(key, out);
      recent.delete(key);
    } else {
      if (recent.size >= MAX_FINISHED) recent.clear();
      recent.set(key, { at: Date.now(), serial, value: out });
    }
  }
  return out;
}

/** An account's last signed check-in (0: never), read the same way. */
export async function lastCheckInOf(owner: Address): Promise<bigint> {
  const snap = await snapshot();
  return bitsOf(await snap.storage(CONTRACTS.vault, mapSlot("address", owner, VAULT_SLOTS.lastCheckIn)), 0, 8);
}

/**
 * The chain's own clock, which decides every release: the time of the block both nodes agree on (same height, hash
 * and time), never one node's word for it (ARCHITECTURE 8k).
 */
export async function chainNow(opts: ReadOpts = {}): Promise<bigint> {
  return (await snapshot(opts)).time;
}

/**
 * A new capsule's id: the owner's address, then 12 random bytes. CapsuleVault refuses an id that does not start with
 * its owner's address (BadId), so nobody who learns the id before the capsule is on chain (the relay sending it, the
 * server holding its guardian invites) can create a capsule under it first.
 */
export function newCapsuleId(owner: Address): Hex {
  const rest = new Uint8Array(12);
  globalThis.crypto.getRandomValues(rest);
  return `${owner.toLowerCase()}${Array.from(rest, (b) => b.toString(16).padStart(2, "0")).join("")}` as Hex;
}

/** Whether a capsule id starts with this owner's address, as CapsuleVault requires. */
export const capsuleIdOf = (id: Hex, owner: Address): boolean => id.slice(0, 42).toLowerCase() === owner.toLowerCase();

export async function createCapsuleOnChain(owner: Owner, plan: ChainPlan): Promise<Hex> {
  return (
    await sendSigned(
      owner,
      {
        ...vault,
        functionName: "create",
        args: [
          owner.evm,
          plan.id,
          plan.mode,
          plan.guardians,
          plan.threshold,
          plan.releaseAt,
          plan.waitSeconds,
          plan.quietSeconds,
          plan.accessSeconds,
          plan.planHash,
        ],
      },
      Action.capsuleCreate(plan),
    )
  ).txHash;
}

export async function setCapsuleGuardiansOnChain(
  owner: Owner,
  id: Hex,
  guardians: Address[],
  threshold: number,
  planHash: Hex,
): Promise<Hex> {
  return (
    await sendSigned(
      owner,
      {
        ...vault,
        functionName: "setGuardians",
        args: [owner.evm, id, guardians, threshold, planHash],
      },
      Action.setGuardians(id, guardians, threshold, planHash),
    )
  ).txHash;
}

export async function checkInOnChain(owner: Owner): Promise<Hex> {
  return (await sendSigned(owner, { ...vault, functionName: "checkIn", args: [owner.evm] }, Action.checkIn())).txHash;
}

export async function rejectCapsuleRequest(owner: Owner, id: Hex): Promise<Hex> {
  return (await sendSigned(owner, { ...vault, functionName: "reject", args: [owner.evm, id] }, Action.reject(id)))
    .txHash;
}

export async function releaseCapsuleNow(owner: Owner, id: Hex): Promise<Hex> {
  return (
    await sendSigned(owner, { ...vault, functionName: "releaseNow", args: [owner.evm, id] }, Action.releaseNow(id))
  ).txHash;
}

export async function cancelCapsuleOnChain(owner: Owner, id: Hex): Promise<Hex> {
  return (await sendSigned(owner, { ...vault, functionName: "cancel", args: [owner.evm, id] }, Action.cancel(id)))
    .txHash;
}

export async function requestCapsuleRelease(guardian: Owner, id: Hex): Promise<Hex> {
  return (
    await sendSigned(guardian, { ...vault, functionName: "request", args: [guardian.evm, id] }, Action.request(id))
  ).txHash;
}

/** Record a release whose time has come; anyone may send it. */
export async function finalizeCapsule(sender: Owner, id: Hex): Promise<Hex> {
  return (await submitCall(sender, { ...vault, functionName: "finalize", args: [id] })).txHash;
}

const PQC_PROBE = parseAbi([
  "function pqcKeyStatus(address account) view returns (bool, uint8, bytes, bool)",
  "function pqcVerify(bytes publicKey, bytes signature, bytes message) view returns (bool)",
]);
/**
 * Whether QoreChain's post-quantum precompiles look silent from here (an inactive precompile answers success with
 * nothing). Read from one EVM node: it only decides whether to offer recording an outage, and the vault probes again
 * itself before it records one.
 */
export async function pqcSilent(): Promise<boolean> {
  const pub = publicClient();
  const answers = async (to: Address, data: Hex) => {
    try {
      const r = await pub.call({ to, data });
      return (r.data ?? "0x").length > 2;
    } catch {
      return false;
    }
  };
  const [status, verify] = await Promise.all([
    answers(
      "0x0000000000000000000000000000000000000a02",
      encodeFunctionData({ abi: PQC_PROBE, functionName: "pqcKeyStatus", args: [CONTRACTS.vault] }),
    ),
    answers(
      "0x0000000000000000000000000000000000000a01",
      encodeFunctionData({ abi: PQC_PROBE, functionName: "pqcVerify", args: ["0x", "0x", "0x"] }),
    ),
  ]);
  return !status || !verify;
}

/** When CapsuleVault last recorded an outage of the precompiles (0: never), read on both nodes at one block. */
export async function pqcOutageAtOnChain(): Promise<bigint> {
  const snap = await snapshot();
  return bitsOf(await snap.storage(CONTRACTS.vault, toHex(VAULT_SLOTS.pqcOutageAt, { size: 32 })), 0, 8);
}

/** Record on CapsuleVault that the precompiles are silent now, so releases wait a day after they answer again. */
export async function noteOutageOnChain(sender: Owner): Promise<Hex> {
  return (await submitCall(sender, { ...vault, functionName: "noteOutage", args: [] })).txHash;
}
