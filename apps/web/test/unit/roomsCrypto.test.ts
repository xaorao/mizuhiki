/**
 * rooms/crypto.ts is what engine.ts calls to start a room, change its members, send a message and open one. Each
 * function is held here to the raw QoreSeal calls the engine made before they were moved there: what one produces,
 * the other reads, and the other way round.
 */
import { describe, expect, it } from "vitest";
import {
  CHAIN_ID,
  Purpose,
  deriveAccount,
  fromUtf8,
  newPhrase,
  newRoomId,
  publicRecipient,
  roomContext,
  signRoomMessage,
  utf8,
  verifyRoomMessage,
  type RoomMessage,
} from "@mizuhiki/core";
import { EpochKeyManager, openBatch, openEpochKey, sealBatch } from "@qorechain/qoreseal";
import {
  openEpochDistribution,
  openRoomBlob,
  rotateRoomKeys,
  sealRoomMessage,
  startRoomKeys,
} from "../../src/rooms/crypto";

const ana = deriveAccount(newPhrase());
const ben = deriveAccount(newPhrase());
const cleo = deriveAccount(newPhrase());
const roomId = newRoomId(ana.address.hex);
const members = (...who: (typeof ana)[]) =>
  Object.fromEntries(who.map((a) => [a.address.bech32, publicRecipient(a.seal)]));

describe("starting a room", () => {
  const { manager, envelope } = startRoomKeys(roomId, members(ana, ben));

  it("seals epoch 1 to the members, under the room's purpose and the chain id, as the raw call did", () => {
    expect(manager.epoch).toBe(1n);
    for (const a of [ana, ben]) {
      const k = openEpochKey({ chainId: CHAIN_ID, purpose: Purpose.room(roomId), envelope, keys: a.seal });
      expect(k).toEqual({ epoch: 1n, key: manager.currentKey.key });
      expect(openEpochDistribution(roomId, envelope, a.seal)).toEqual(k);
    }
  });

  it("is refused to a non-member and to another room or network", () => {
    expect(() => openEpochDistribution(roomId, envelope, cleo.seal)).toThrow(/no entry/);
    expect(() => openEpochDistribution(newRoomId(ana.address.hex), envelope, ana.seal)).toThrow();
    expect(() =>
      openEpochKey({ chainId: "qorechain-vladi", purpose: Purpose.room(roomId), envelope, keys: ana.seal }),
    ).toThrow();
  });
});

describe("changing the members", () => {
  const first = startRoomKeys(roomId, members(ana, ben, cleo));
  const history = first.manager.exportKeys();
  const { manager, rotation } = rotateRoomKeys(roomId, members(ana, ben), history);

  it("starts the next epoch with a new key, carries every earlier key, and seals to the new list only", () => {
    expect(rotation.epoch).toBe(2n);
    expect(manager.keyFor(1n)).toEqual(history[0]?.key);
    expect(manager.currentKey.key).not.toEqual(history[0]?.key);
    expect(rotation.envelope).not.toBeNull();
    const env = rotation.envelope as Uint8Array;
    expect(openEpochDistribution(roomId, env, ben.seal)).toEqual(manager.currentKey);
    expect(() => openEpochDistribution(roomId, env, cleo.seal)).toThrow();
    // The same as the raw manager the engine used to build.
    const raw = new EpochKeyManager({
      chainId: CHAIN_ID,
      purpose: Purpose.room(roomId),
      members: members(ana, ben),
      history,
    });
    expect(raw.rotate().epoch).toBe(rotation.epoch);
  });
});

describe("a message", () => {
  const { manager } = startRoomKeys(roomId, members(ana, ben));
  const epochKey = manager.currentKey;
  const { blob, signed } = sealRoomMessage({
    roomId,
    epochKey,
    msgId: "AAAAAAAAAAAAAAAA",
    body: { kind: "text", text: "Hello room", mentions: [] },
    author: ana.address.bech32,
    classical: ana.classical,
    pq: ana.pq,
  });

  it("opens with the raw batch codec: the room's context, the signed message as the payload", () => {
    const opened = openBatch({ blob, keys: (e) => (e === epochKey.epoch ? epochKey.key : undefined) });
    expect(opened.context).toBe(roomContext(roomId));
    expect(opened.epoch).toBe(epochKey.epoch);
    const msg = JSON.parse(fromUtf8(opened.data)) as RoomMessage;
    expect(msg).toEqual(signed);
    expect(verifyRoomMessage(msg, { roomId, epoch: 1n, pqPublicKey: ana.pq.publicKey }).body).toMatchObject({
      kind: "text",
      text: "Hello room",
    });
  });

  it("is opened by openRoomBlob, and a blob sealed the raw way is opened too", () => {
    const keyOf = (e: bigint) => (e === 1n ? epochKey.key : undefined);
    expect(openRoomBlob(roomId, blob, keyOf)).toEqual(signed);
    const message = signRoomMessage({
      roomId,
      epoch: 1n,
      msgId: "BBBBBBBBBBBBBBBB",
      body: { kind: "text", text: "Raw", mentions: [] },
      author: ana.address.bech32,
      classical: ana.classical,
      pq: ana.pq,
    });
    const raw = sealBatch({
      epochKey,
      context: roomContext(roomId),
      batchIndex: 7n,
      data: utf8(JSON.stringify(message)),
    });
    expect(openRoomBlob(roomId, raw.blob, keyOf)).toEqual(message);
  });

  it("is refused without the epoch's key, with another epoch's, and in another room", () => {
    expect(() => openRoomBlob(roomId, blob, () => undefined)).toThrow(/no key for epoch 1/);
    expect(() => openRoomBlob(roomId, blob, () => new Uint8Array(32).fill(9))).toThrow(/does not authenticate/);
    expect(() => openRoomBlob(newRoomId(ana.address.hex), blob, (e) => (e === 1n ? epochKey.key : undefined))).toThrow(
      /another room/,
    );
  });
});
