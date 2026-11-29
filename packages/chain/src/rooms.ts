/**
 * Room records on MizuhikiRegistry (spec 5.10). Every call is authorised by the
 * acting account's ML-DSA-87 signature inside the contract; membership and
 * distribution hashes are computed by the caller (see packages/core/src/rooms.ts).
 */
import { getAddress, type Address, type Hex } from "viem";
import { mizuhikiRegistryAbi } from "./abi";
import { CONTRACTS } from "./deployment";
import { Action, bytes32Text, signAction } from "./evm";
import { submitCall, type Owner } from "./submit";
import { addressOf, bitsOf, mapSlot, plusSlot, snapshot, type ReadOpts } from "./nodes";
import { REGISTRY_SLOTS } from "./registry";

const reg = { address: CONTRACTS.registry, abi: mizuhikiRegistryAbi } as const;

export const ROOM_ROLE = { none: 0, member: 1, admin: 2, owner: 3 } as const;
export type RoomRoleName = keyof typeof ROOM_ROLE;

export interface RoomOnChain {
  owner: Address | null;
  epoch: bigint;
  membershipHash: Hex;
  distributionHash: Hex;
  closed: boolean;
}

/**
 * A room as MizuhikiRegistry stores it, read from storage on both QoreChain nodes at one block (ARCHITECTURE 8k):
 * the membership hash and epoch decide who a room's keys are sealed to. Room layout: owner (bytes 0-19) and epoch
 * (bytes 20-27) in the first word, then membershipHash, distributionHash and closed.
 */
export async function readRoom(roomId: Hex, opts: ReadOpts = {}): Promise<RoomOnChain> {
  const snap = await snapshot(opts);
  const base = mapSlot("bytes32", roomId, REGISTRY_SLOTS.rooms);
  const [w0, membershipHash, distributionHash, w3] = await Promise.all(
    [0n, 1n, 2n, 3n].map((i) => snap.storage(CONTRACTS.registry, plusSlot(base, i))),
  );
  const owner = addressOf(w0 ?? "0x");
  return {
    owner: /^0x0{40}$/i.test(owner) ? null : getAddress(owner),
    epoch: bitsOf(w0 ?? "0x", 20, 8),
    membershipHash: membershipHash ?? "0x",
    distributionHash: distributionHash ?? "0x",
    closed: bitsOf(w3 ?? "0x", 0, 1) !== 0n,
  };
}

/** A member's role in a room (`roleOf[roomId][member]`), read the same way. */
export async function roleOnChain(roomId: Hex, member: Address, opts: ReadOpts = {}): Promise<number> {
  const snap = await snapshot(opts);
  const inner = mapSlot("address", member, mapSlot("bytes32", roomId, REGISTRY_SLOTS.roleOf));
  return Number(bitsOf(await snap.storage(CONTRACTS.registry, inner), 0, 1));
}

export async function createRoomOnChain(
  owner: Owner,
  roomId: Hex,
  membershipHash: Hex,
  distributionHash: Hex,
): Promise<Hex> {
  const sig = await signAction(
    owner,
    CONTRACTS.registry,
    mizuhikiRegistryAbi,
    Action.createRoom(roomId, membershipHash, distributionHash),
  );
  return (
    await submitCall(owner, {
      ...reg,
      functionName: "createRoom",
      args: [owner.evm, roomId, membershipHash, distributionHash, sig],
    })
  ).txHash;
}

export async function rotateRoomOnChain(
  actor: Owner,
  roomId: Hex,
  newEpoch: bigint,
  membershipHash: Hex,
  distributionHash: Hex,
  reason: string,
): Promise<Hex> {
  const r = bytes32Text(reason.slice(0, 32));
  const sig = await signAction(
    actor,
    CONTRACTS.registry,
    mizuhikiRegistryAbi,
    Action.rotateRoom(roomId, newEpoch, membershipHash, distributionHash, r),
  );
  return (
    await submitCall(actor, {
      ...reg,
      functionName: "rotateRoom",
      args: [actor.evm, roomId, newEpoch, membershipHash, distributionHash, r, sig],
    })
  ).txHash;
}

export async function setRoleOnChain(actor: Owner, roomId: Hex, member: Address, role: number): Promise<Hex> {
  const sig = await signAction(actor, CONTRACTS.registry, mizuhikiRegistryAbi, Action.setRole(roomId, member, role));
  return (await submitCall(actor, { ...reg, functionName: "setRole", args: [actor.evm, roomId, member, role, sig] }))
    .txHash;
}

export async function transferRoomOnChain(owner: Owner, roomId: Hex, newOwner: Address): Promise<Hex> {
  const sig = await signAction(owner, CONTRACTS.registry, mizuhikiRegistryAbi, Action.transferRoom(roomId, newOwner));
  return (await submitCall(owner, { ...reg, functionName: "transferRoom", args: [owner.evm, roomId, newOwner, sig] }))
    .txHash;
}

export async function closeRoomOnChain(owner: Owner, roomId: Hex): Promise<Hex> {
  const sig = await signAction(owner, CONTRACTS.registry, mizuhikiRegistryAbi, Action.closeRoom(roomId));
  return (await submitCall(owner, { ...reg, functionName: "closeRoom", args: [owner.evm, roomId, sig] })).txHash;
}

/** The card hash an account registered on chain ("Verify keys" uses it with the ML-DSA key), read the same way. */
export async function cardHashOnChain(evm: Address): Promise<Hex> {
  return (await snapshot()).storage(CONTRACTS.registry, mapSlot("address", evm, REGISTRY_SLOTS.cardHashOf));
}
