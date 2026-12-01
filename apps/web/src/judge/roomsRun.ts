/**
 * A room, a removed member, and the next message, run in the visitor's browser (/judge, section 5, first half).
 *
 * Three throwaway accounts are made here. A room is started for all three, one message is sent, one person is removed,
 * and the next message is sent. Every step is the room engine's own: the same functions `apps/web/src/rooms/engine.ts`
 * calls to start a room, change its members, send a message and open one (rooms/crypto.ts). What is left out is
 * what needs the network: reading people's keys from QoreChain, storing blobs on our server, and recording the epoch
 * on MizuhikiRegistry. The second half of the section (roomsRecord.ts) is a run that did all of that.
 */
import {
  deriveAccount,
  distributionHash,
  membershipHash,
  newPhrase,
  newRoomId,
  publicRecipient,
  randomBytes,
  sha256Hex,
  toBase64Url,
  verifyRoomMessage,
  type AccountKeys,
  type MemberEntry,
} from "@mizuhiki/core";
import { isQoreSealError, type EpochKey, type SealKeyPair, type SealRecipient } from "@qorechain/qoreseal";
import { openEpochDistribution, openRoomBlob, rotateRoomKeys, sealRoomMessage, startRoomKeys } from "@/rooms/crypto";

export const NAMES = ["Ana", "Ben", "Cleo"] as const;
export type Name = (typeof NAMES)[number];

export interface Person {
  name: Name;
  account: AccountKeys;
  /** The room keys this person has been given, by epoch: what a device keeps in storage. */
  keys: Map<bigint, Uint8Array>;
}

export interface Epoch {
  epoch: number;
  members: Name[];
  /** The key, sealed to `members` and nobody else. */
  envelope: Uint8Array;
  /** What MizuhikiRegistry would hold for it (the app writes these two hashes on chain). */
  membershipHash: string;
  distributionHash: string;
}

export interface Post {
  epoch: number;
  author: Name;
  text: string;
  blob: Uint8Array;
  /** SHA-256 of the sealed blob: the id our server stores it under. */
  id: string;
}

export interface Run {
  roomId: string;
  people: Person[];
  epochs: Epoch[];
  posts: Post[];
}

export const personOf = (run: Run, name: Name): Person => {
  const p = run.people.find((x) => x.name === name);
  if (!p) throw new Error(`there is no ${name}`);
  return p;
};

const addressOf = (p: Person): string => p.account.address.bech32;
const recipients = (run: Run, names: Name[]): Record<string, SealRecipient> =>
  Object.fromEntries(names.map((n) => [addressOf(personOf(run, n)), publicRecipient(personOf(run, n).account.seal)]));
const entries = (run: Run, names: Name[]): MemberEntry[] =>
  names.map((n) => ({ address: addressOf(personOf(run, n)), role: n === "Ana" ? "owner" : "member" }));

/** Each named person opens the epoch's key envelope with their own sealing key and keeps what it holds. */
function hand(run: Run, epoch: Epoch): void {
  for (const n of epoch.members) {
    const p = personOf(run, n);
    const k = openEpochDistribution(run.roomId, epoch.envelope, p.account.seal);
    p.keys.set(k.epoch, k.key);
  }
}

/** Make the three people and start a room for them: epoch 1, its key sealed to all three. */
export function startRun(): Run {
  const people: Person[] = NAMES.map((name) => ({ name, account: deriveAccount(newPhrase(12)), keys: new Map() }));
  const run: Run = { roomId: "", people, epochs: [], posts: [] };
  run.roomId = newRoomId(personOf(run, "Ana").account.address.hex);
  const members = [...NAMES];
  const { envelope } = startRoomKeys(run.roomId, recipients(run, members));
  const epoch: Epoch = {
    epoch: 1,
    members,
    envelope,
    membershipHash: membershipHash(run.roomId, 1n, entries(run, members)),
    distributionHash: distributionHash(envelope),
  };
  run.epochs.push(epoch);
  hand(run, epoch);
  return run;
}

const latestKey = (p: Person): EpochKey => {
  const epoch = [...p.keys.keys()].reduce((a, b) => (a > b ? a : b));
  return { epoch, key: p.keys.get(epoch) as Uint8Array };
};

/** `author` writes `text` under the newest room key they hold. */
export function post(run: Run, author: Name, text: string): Run {
  const p = personOf(run, author);
  const key = latestKey(p);
  const { blob } = sealRoomMessage({
    roomId: run.roomId,
    epochKey: key,
    msgId: toBase64Url(randomBytes(12)),
    body: { kind: "text", text, mentions: [] },
    author: addressOf(p),
    classical: p.account.classical,
    pq: p.account.pq,
  });
  return {
    ...run,
    posts: [...run.posts, { epoch: Number(key.epoch), author, text, blob, id: sha256Hex(blob) }],
  };
}

/**
 * Ana removes `who`: a new epoch with a fresh random key, sealed to everyone who is left and carrying the old keys
 * only on Ana's side (she needs them to keep the history). `who` is not given the new key.
 */
export function remove(run: Run, who: Name): Run {
  const last = run.epochs[run.epochs.length - 1] as Epoch;
  const stay = last.members.filter((n) => n !== who);
  const ana = personOf(run, "Ana");
  const history: EpochKey[] = [...ana.keys.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([epoch, key]) => ({ epoch, key }));
  const { rotation } = rotateRoomKeys(run.roomId, recipients(run, stay), history);
  if (!rotation.envelope) throw new Error("a room needs at least one member");
  const epoch: Epoch = {
    epoch: Number(rotation.epoch),
    members: stay,
    envelope: rotation.envelope,
    membershipHash: membershipHash(run.roomId, rotation.epoch, entries(run, stay)),
    distributionHash: distributionHash(rotation.envelope),
  };
  const next: Run = { ...run, epochs: [...run.epochs, epoch] };
  hand(next, epoch);
  return next;
}

// ---- trying to open ---------------------------------------------------------------------------------------------

export type Opened =
  | { opened: true; text: string }
  | { opened: false; code: string; message: string; qoreseal: { code: string; message: string } | null };

const refusal = (e: unknown): Opened =>
  isQoreSealError(e)
    ? { opened: false, code: e.code, message: e.message, qoreseal: { code: e.code, message: e.message } }
    : { opened: false, code: "ERROR", message: (e as Error).message, qoreseal: null };

/** Can the holder of `seal` open this key envelope? (What a device does for every epoch of a room.) */
export function openKeyEnvelope(roomId: string, envelope: Uint8Array, seal: SealKeyPair): Opened {
  try {
    const k = openEpochDistribution(roomId, envelope, seal);
    return { opened: true, text: `epoch ${k.epoch} key, ${k.key.length * 8} bits` };
  } catch (e) {
    return refusal(e);
  }
}

/**
 * Open a stored message the way a device does: with the epoch keys it holds (`keyOf`), then check that the author's
 * ML-DSA-87 signature is valid for `authorPq`, the key QoreChain holds for them.
 */
export function openBlob(
  roomId: string,
  blob: Uint8Array,
  epoch: number,
  authorPq: Uint8Array,
  keyOf: (epoch: bigint) => Uint8Array | undefined,
): Opened {
  try {
    const msg = openRoomBlob(roomId, blob, keyOf);
    const body = verifyRoomMessage(msg, { roomId, epoch: BigInt(epoch), pqPublicKey: authorPq });
    return { opened: true, text: body.body.kind === "text" ? body.body.text : body.body.kind };
  } catch (e) {
    return refusal(e);
  }
}

/** Can `who` open this epoch's key envelope with their own sealing key? */
export const openKeyAs = (run: Run, who: Name, epoch: Epoch): Opened =>
  openKeyEnvelope(run.roomId, epoch.envelope, personOf(run, who).account.seal);

/** Open a message with `keyOf`, checking the signature against the post's author in this run. */
export const openPostWith = (run: Run, post: Post, keyOf: (epoch: bigint) => Uint8Array | undefined): Opened =>
  openBlob(run.roomId, post.blob, post.epoch, personOf(run, post.author).account.pq.publicKey, keyOf);

/** `who` opens a message with the room keys they hold. */
export const openPostAs = (run: Run, who: Name, p: Post): Opened =>
  openPostWith(run, p, (e) => personOf(run, who).keys.get(e));

/** Use `key` for any epoch the message names: what a removed member can try with the last key they had. */
export const openPostForcing = (run: Run, p: Post, key: Uint8Array): Opened => openPostWith(run, p, () => key);

/** The same blob with the epoch number in its header changed (bytes 6 to 13 of a QoreSeal batch). */
export function relabelEpoch(blob: Uint8Array, epoch: number): Uint8Array {
  const out = Uint8Array.from(blob);
  new DataView(out.buffer).setBigUint64(6, BigInt(epoch));
  return out;
}

/** Try the message as if it had been sent in an epoch this person has the key for. */
export function openPostRelabelled(run: Run, who: Name, p: Post, as: number): Opened {
  const relabelled: Post = { ...p, blob: relabelEpoch(p.blob, as) };
  return openPostWith(run, relabelled, (e) => personOf(run, who).keys.get(e));
}
