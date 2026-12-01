/**
 * The sealing and opening a room does, with nothing else around it: no account, no API, no QoreChain. `engine.ts`
 * calls these for every room on every device, and /judge calls the very same functions in the visitor's browser with
 * throwaway keys, so what the page shows is what a room does. What stays in the engine is only what needs the
 * network: reading members' keys, storing blobs, recording epochs on MizuhikiRegistry.
 *
 * - A room has one 32-byte key per epoch. An epoch's key is sealed (QoreSeal, ML-KEM-1024 and X25519) to the members
 *   of that epoch and nobody else.
 * - Adding or removing someone starts a new epoch with a fresh random key sealed to the new member list. Earlier
 *   epochs are not re-sealed: a removed member keeps what they could read, and cannot read what comes next.
 * - A message is a room message signed with its author's QoreSign keys, then sealed as a batch under the epoch's key.
 */
import {
  CHAIN_ID,
  Purpose,
  fromUtf8,
  nextBatchIndex,
  roomContext,
  signRoomMessage,
  utf8,
  type RoomBody,
  type RoomMessage,
} from "@mizuhiki/core";
import type { ClassicalKey, PqKeyPair } from "@qorechain/qoresign";
import {
  EpochKeyManager,
  openBatch,
  openEpochKey,
  sealBatch,
  type EpochKey,
  type EpochRotation,
  type SealKeyPair,
  type SealRecipient,
} from "@qorechain/qoreseal";

/** A new room's first epoch: its key and that key sealed to the founding members (createRoom). */
export function startRoomKeys(
  roomId: string,
  members: Record<string, SealRecipient>,
): { manager: EpochKeyManager; envelope: Uint8Array } {
  const manager = new EpochKeyManager({ chainId: CHAIN_ID, purpose: Purpose.room(roomId), members });
  return { manager, envelope: manager.distribution() };
}

/**
 * The next epoch after a change of members (changeMembers): `members` is the new list, `history` the keys of every
 * earlier epoch the admin holds. The returned key is fresh and random; its envelope names only `members`.
 */
export function rotateRoomKeys(
  roomId: string,
  members: Record<string, SealRecipient>,
  history: EpochKey[],
): { manager: EpochKeyManager; rotation: EpochRotation } {
  const manager = new EpochKeyManager({ chainId: CHAIN_ID, purpose: Purpose.room(roomId), members, history });
  return { manager, rotation: manager.rotate() };
}

/** Open an epoch's key from the envelope sealed to the members (roomKeys). Throws QoreSealError when not a member. */
export function openEpochDistribution(roomId: string, envelope: Uint8Array, keys: SealKeyPair): EpochKey {
  return openEpochKey({ chainId: CHAIN_ID, purpose: Purpose.room(roomId), envelope, keys });
}

/** Sign a room message as its author and seal it under an epoch's key (postMessage). Returns the blob to store. */
export function sealRoomMessage(args: {
  roomId: string;
  epochKey: EpochKey;
  msgId: string;
  body: RoomBody;
  author: string;
  classical: ClassicalKey;
  pq: PqKeyPair;
}): { blob: Uint8Array; signed: RoomMessage } {
  const signed = signRoomMessage({
    roomId: args.roomId,
    epoch: args.epochKey.epoch,
    msgId: args.msgId,
    body: args.body,
    author: args.author,
    classical: args.classical,
    pq: args.pq,
  });
  const sealed = sealBatch({
    epochKey: args.epochKey,
    context: roomContext(args.roomId),
    batchIndex: nextBatchIndex(),
    data: utf8(JSON.stringify(signed)),
  });
  return { blob: sealed.blob, signed };
}

/**
 * Open a stored room message with the epoch keys a device holds (`keyOf` says which it has) (openLine). Throws when
 * the key for the batch's epoch is missing (QoreSeal UNKNOWN_EPOCH), when it does not authenticate under that key
 * (DECRYPTION_FAILED), or when the batch belongs to another room. The author's signature is the caller's next check.
 */
export function openRoomBlob(
  roomId: string,
  blob: Uint8Array,
  keyOf: (epoch: bigint) => Uint8Array | undefined,
): RoomMessage {
  const opened = openBatch({ blob, keys: keyOf });
  if (opened.context !== roomContext(roomId)) throw new Error("This batch belongs to another room.");
  return JSON.parse(fromUtf8(opened.data)) as RoomMessage;
}
