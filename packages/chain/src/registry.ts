/**
 * MizuhikiRegistry actions as the app performs them: each one signs the
 * action with the owner's ML-DSA-87 key, then hands it to `submitCall`, which
 * sends it through Mizuhiki's relay (or, in scripts, from the owner's window).
 */
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  keccak256,
  toHex,
  type Address,
  type Hex,
} from "viem";
import { Action, nameHash, publicClient } from "./evm";
import { addressOf, mapSlot, snapshot, type ReadOpts, type Snapshot } from "./nodes";
import { mizuhikiRegistryAbi } from "./abi";
import { CONTRACTS } from "./deployment";
import { ChainError } from "./errors";
import { sendSigned, submitCall, submitCommit, type Owner } from "./submit";
import { parseAddress } from "@qorechain/qoresign";

const reg = { address: CONTRACTS.registry, abi: mizuhikiRegistryAbi } as const;

export function commitmentFor(name: string, owner: Address, secret: Hex): Hex {
  return keccak256(
    encodeAbiParameters([{ type: "string" }, { type: "address" }, { type: "bytes32" }], [name, owner, secret]),
  );
}

export const cardHashHex = (hexNoPrefix: string): Hex => `0x${hexNoPrefix}`;

/**
 * A name reserved on QoreChain: the commitment hides the name, so nobody watching can claim it first. It becomes usable
 * MizuhikiRegistry.MIN_COMMIT_AGE seconds after it was recorded (chain time) and stays usable for a day. The wait is
 * what stops a relay that holds the claim back from claiming the name for itself first: it would have to reserve it
 * afresh and wait the same time, while this reservation is already usable (ARCHITECTURE 8l).
 */
export interface NameReservation {
  name: string;
  /** EVM form of the account the name is reserved for. */
  owner: Address;
  secret: Hex;
  commitTx: string;
  /** Chain time, in seconds, from which it can be used, and the last second it can. */
  usableAt: bigint;
  expiresAt: bigint;
}

let ages: Promise<{ min: bigint; max: bigint }> | undefined;
/** The contract's own minimum and maximum reservation age, read once. */
export function commitAges(): Promise<{ min: bigint; max: bigint }> {
  ages ??= Promise.all([
    publicClient().readContract({ ...reg, functionName: "MIN_COMMIT_AGE" }),
    publicClient().readContract({ ...reg, functionName: "MAX_COMMIT_AGE" }),
  ]).then(
    ([min, max]) => ({ min, max }),
    (e: unknown) => {
      ages = undefined;
      throw e;
    },
  );
  return ages;
}

/**
 * Reserve `name` for `owner` (an EVM address). Only the commitment is sent; it carries no signature and reveals
 * nothing, so it can go out before the account has a session or even a key on chain (sign-up reserves the name the
 * moment it is chosen, and the wait passes while the rest of sign-up happens).
 */
export async function reserveName(
  owner: { address: string; evm: Address },
  name: string,
  send: (call: { to: Address; data: Hex }) => Promise<{ txHash: string; blockNumber: bigint }> = submitCommit,
): Promise<NameReservation> {
  const secretBytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(secretBytes);
  const secret = toHex(secretBytes);
  const data = encodeFunctionData({ ...reg, functionName: "commit", args: [commitmentFor(name, owner.evm, secret)] });
  const [{ txHash, blockNumber }, limits] = await Promise.all([send({ to: CONTRACTS.registry, data }), commitAges()]);
  // A live commitment keeps the time it was first recorded; this one is fresh (a random secret), so it is this block's.
  const block = await publicClient().getBlock({ blockNumber });
  return {
    name,
    owner: getAddress(owner.evm),
    secret,
    commitTx: txHash,
    usableAt: block.timestamp + limits.min,
    expiresAt: block.timestamp + limits.max,
  };
}

/** Whether a reservation is for this name and account and still usable at chain time `now` (or will be soon). */
export function reservationFits(r: NameReservation | undefined, name: string, owner: Address, now: bigint): boolean {
  return !!r && r.name === name && r.owner.toLowerCase() === owner.toLowerCase() && now + 300n <= r.expiresAt;
}

/** Wait until QoreChain's clock passes the reservation's usable time, telling `onWait` the seconds left. */
export async function waitUntilUsable(r: NameReservation, onWait?: (secondsLeft: number) => void): Promise<void> {
  const pub = publicClient();
  for (;;) {
    const { timestamp } = await pub.getBlock({ blockTag: "latest" });
    // The claim lands in a later block than the latest one, so the latest block's time reaching it is enough.
    if (timestamp >= r.usableAt) return;
    const left = Number(r.usableAt - timestamp);
    onWait?.(left);
    await new Promise((res) => setTimeout(res, Math.min(left, 3) * 1000));
  }
}

async function freeOrYours(owner: Owner, name: string, taken: string): Promise<void> {
  const [existing] = await publicClient().readContract({ ...reg, functionName: "resolve", args: [name] });
  if (/^0x0{40}$/i.test(existing)) return;
  if (existing.toLowerCase() === owner.evm.toLowerCase()) throw new ChainError("REFUSED", `@${name} is already yours.`);
  throw new ChainError("CONTRACT_REVERT", taken, { detail: "NameTaken" });
}

async function usableReservation(
  owner: Owner,
  name: string,
  given: NameReservation | undefined,
  onStage?: (s: "commit" | "wait", tx?: string, secondsLeft?: number) => void,
): Promise<NameReservation> {
  const { timestamp } = await publicClient().getBlock({ blockTag: "latest" });
  let r = given;
  if (!reservationFits(r, name, owner.evm, timestamp)) {
    onStage?.("commit");
    r = await reserveName(owner, name, (call) => submitCall(owner, { ...reg, ...decodeCommit(call.data) }));
  }
  const ready = r as NameReservation;
  onStage?.("wait", ready.commitTx);
  await waitUntilUsable(ready, (left) => onStage?.("wait", ready.commitTx, left));
  return ready;
}

/** The commit call's arguments back out of its data (it is always our own encoding). */
const decodeCommit = (data: Hex) => {
  const d = decodeFunctionData({ ...reg, data });
  return { functionName: "commit" as const, args: d.args as readonly [Hex] };
};

/**
 * Register `name` and the card hash in one signed action, from a reservation made earlier (`reservation`) or a fresh
 * one (reserved now, then waited for).
 */
export async function registerName(
  owner: Owner,
  name: string,
  cardHash: Hex,
  onStage?: (s: "commit" | "wait" | "register", tx?: string, secondsLeft?: number) => void,
  reservation?: NameReservation,
): Promise<{ commitTx: string; registerTx: string }> {
  await freeOrYours(owner, name, "That name was just taken. Nothing was charged.");
  const r = await usableReservation(owner, name, reservation, onStage);
  onStage?.("register");
  const done = await sendSigned(
    owner,
    {
      ...reg,
      functionName: "register",
      args: [owner.evm, name, cardHash, r.secret],
    },
    Action.register(nameHash(name), cardHash),
  );
  return { commitTx: r.commitTx, registerTx: done.txHash };
}

export async function setCardOnChain(owner: Owner, cardHash: Hex): Promise<string> {
  return (
    await sendSigned(owner, { ...reg, functionName: "setCard", args: [owner.evm, cardHash] }, Action.setCard(cardHash))
  ).txHash;
}

/** MizuhikiRegistry storage slots (`forge inspect MizuhikiRegistry storageLayout`; pinned by test/layout.test.ts). */
export const REGISTRY_SLOTS = { ownerOfName: 1n, primaryName: 2n, cardHashOf: 3n, rooms: 5n, roleOf: 6n } as const;

/**
 * Who holds a name and their card hash, as `resolve(name)` returns them, read from the registry's storage on both
 * QoreChain nodes at one block (ARCHITECTURE 8k).
 */
export async function resolveOnChainAt(
  snap: Snapshot,
  name: string,
): Promise<{ owner: Address | undefined; cardHash: Hex }> {
  const word = await snap.storage(CONTRACTS.registry, mapSlot("bytes32", nameHash(name), REGISTRY_SLOTS.ownerOfName));
  const owner = addressOf(word);
  const cardHash = await snap.storage(CONTRACTS.registry, mapSlot("address", owner, REGISTRY_SLOTS.cardHashOf));
  return { owner: /^0x0{40}$/i.test(owner) ? undefined : getAddress(owner), cardHash };
}

export async function resolveOnChain(name: string): Promise<{ owner: Address | undefined; cardHash: Hex }> {
  return resolveOnChainAt(await snapshot(), name);
}

/** Same rule as MizuhikiRegistry.isValidName (and core NAME_RE). */
const VALID_NAME = /^[a-z0-9](?:[a-z0-9._-]{1,28})[a-z0-9]$/;

/**
 * Whether `address` (qor1 or 0x) owns `name` on QoreChain now: `ownerOfName[keccak256(name)]`, read on both nodes at
 * one block (ARCHITECTURE 8k). Every @name shown next to an address is checked here first, so our server's labels are
 * suggestions only: a name that does not check is never shown.
 */
export async function holdsName(name: string, address: string, opts: ReadOpts = {}): Promise<boolean> {
  if (!VALID_NAME.test(name)) return false;
  const evm = address.startsWith("0x") ? address : parseAddress(address).hex;
  const snap = await snapshot(opts);
  const word = await snap.storage(CONTRACTS.registry, mapSlot("bytes32", nameHash(name), REGISTRY_SLOTS.ownerOfName));
  return addressOf(word).toLowerCase() === evm.toLowerCase();
}

/**
 * Who owns a name, read from MizuhikiRegistry on QoreChain (bech32), or null if nobody does. Anything that turns a
 * name into an account (a visitor page, an @name typed by the owner) checks it here instead of trusting our API,
 * so a server that swapped the account would be caught (THREAT_MODEL A1).
 */
export async function ownerOfName(name: string): Promise<string | null> {
  const { owner } = await resolveOnChain(name);
  return owner ? parseAddress(owner).bech32 : null;
}

/** Throws unless QoreChain says `name` belongs to `address`. */
export async function assertOwnsName(name: string, address: string): Promise<void> {
  const owner = await ownerOfName(name);
  if (!owner) throw new ChainError("REFUSED", `Nobody holds @${name} on QoreChain. Nothing was sent.`);
  if (owner !== parseAddress(address).bech32)
    throw new ChainError(
      "REFUSED",
      `QoreChain says @${name} belongs to a different account than the one shown. Nothing was sent.`,
    );
}

export async function primaryNameOf(owner: Address): Promise<Hex> {
  return publicClient().readContract({ ...reg, functionName: "primaryName", args: [owner] });
}

/**
 * Claim another name for an account that already has one (reserve, wait, claim), as in sign-up but without changing
 * the card. `makePrimary` makes it the account's main name at once.
 */
export async function claimNameOnChain(
  owner: Owner,
  name: string,
  makePrimary: boolean,
  onStage?: (s: "commit" | "wait" | "claim", tx?: string, secondsLeft?: number) => void,
  reservation?: NameReservation,
): Promise<{ commitTx: string; claimTx: string }> {
  await freeOrYours(owner, name, "That name is taken. Nothing was charged.");
  const r = await usableReservation(owner, name, reservation, onStage);
  onStage?.("claim");
  const done = await sendSigned(
    owner,
    {
      ...reg,
      functionName: "claimName",
      args: [owner.evm, name, makePrimary, r.secret],
    },
    Action.claimName(nameHash(name), makePrimary),
  );
  return { commitTx: r.commitTx, claimTx: done.txHash };
}

export async function setPrimaryNameOnChain(owner: Owner, name: string): Promise<string> {
  return (
    await sendSigned(
      owner,
      { ...reg, functionName: "setPrimaryName", args: [owner.evm, name] },
      Action.setPrimaryName(nameHash(name)),
    )
  ).txHash;
}

export async function releaseNameOnChain(owner: Owner, name: string): Promise<string> {
  return (
    await sendSigned(
      owner,
      { ...reg, functionName: "releaseName", args: [owner.evm, name] },
      Action.releaseName(nameHash(name)),
    )
  ).txHash;
}
