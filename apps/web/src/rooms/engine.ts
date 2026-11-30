/**
 * Rooms on this device (spec 5.10, ARCHITECTURE 8a).
 *
 * - Keys: every epoch key this account may hold is rebuilt from the sealed
 *   distributions in the blob store (plus a shared-history envelope, if an
 *   admin chose "Share past messages"), opened with the account's own key.
 * - Messages: a QoreSign-signed RoomMessage sealed as a PrivateBatchCodec
 *   blob under the current epoch key. Readers check the signature against the
 *   author's ML-DSA key read from QoreChain.
 * - Membership changes: an admin's browser runs EpochKeyManager, seals the new
 *   key to the new member list, records the epoch on MizuhikiRegistry, then
 *   tells the relay. The chain refuses a stale epoch, so two admins cannot both win.
 */
import {
  CHAIN_ID,
  PERMISSIONS,
  Purpose,
  RoomBodySchema,
  ab,
  distributionHash,
  encryptFile,
  fromBase64Url,
  fromUtf8,
  InviteRecordSchema,
  JoinRequestSchema,
  SuggestionSchema,
  linkKeys,
  linkSigner,
  membershipHash,
  newLinkSeed,
  nextBatchIndex,
  openItem,
  publicRecipient,
  randomBytes,
  roomContext,
  newRoomId,
  roomIdBytes32,
  safetyPhrase,
  sealItem,
  sha256Hex,
  signRecord,
  signRoomMessage,
  signWithLink,
  toBase64Url,
  toHex,
  utf8,
  verifyLinkSignature,
  verifyRecord,
  verifyRoomMessage,
  type FileFacts,
  type InviteRecord,
  type JoinProof,
  type JoinRequest as SignedJoinRequest,
  type Signed,
  type Suggestion,
  type MemberEntry,
  type Permission,
  type RoomBody,
  type RoomMessage,
  type RoomType,
} from "@mizuhiki/core";
import { EpochKeyManager, openBatch, openEpochKey, sealBatch, type EpochKey } from "@qorechain/qoreseal";
import { parseAddress } from "@qorechain/qoresign";
import { hexToBigInt, hexToString, stringToHex, toHex as hexOfNumber, type Hex } from "viem";
import { derive, type Derived } from "./derive";
import {
  cardHashOnChain,
  closeRoomOnChain,
  addNote,
  chainNow,
  createRoomOnChain,
  holdsName,
  isNodesDisagree,
  isUnreachable,
  pqKeyChecked,
  readNotes,
  readRoom,
  resolveOwner,
  roleOnChain,
  rotateRoomOnChain,
  ROOM_ROLE,
  setRoleOnChain,
  transferRoomOnChain,
  ownerOfName,
  type ReadOpts,
} from "@mizuhiki/chain";
import type { Account } from "@/account/AccountProvider";
import { api, ApiFailure } from "@/lib/api";
import { cardOf } from "@/lib/send";
import { idb } from "@/lib/idb";
import { failureText } from "@/lib/failure";

// ---- server shapes ------------------------------------------------------------------------

export type MemberStatus = "active" | "left" | "removed" | "blocked";
export type Role = "member" | "admin" | "owner";

export interface RoomListItem {
  id: string;
  epoch: number;
  role: Role;
  status: MemberStatus;
  muted: boolean;
  members: number;
  lastSeq: string;
  lastAt: string;
  unread: number;
  requests: number;
  needsRotation: boolean;
  createdAt: string;
}

export interface MemberRow {
  roomId: string;
  address: string;
  role: Role;
  permissions: Permission[];
  status: MemberStatus;
  joinedEpoch: number;
  /** Epoch of this person's first admission (kept across leaving and rejoining). */
  firstEpoch: number;
  lastEpoch: number | null;
  lastReadSeq: string;
  muted: boolean;
  joinedAt: string;
}

export interface EpochRow {
  epoch: number;
  distribution: string;
  membershipHash: string;
  txHash: string;
  by: string;
  reason: string;
  at: string;
}

export interface RoomDetail {
  id: string;
  epoch: number;
  owner: string;
  chainId?: string;
  me: MemberRow;
  members: MemberRow[];
  epochs: EpochRow[];
  settings: { approval: boolean; autoDeleteSeconds: number } | null;
  needsRotation?: boolean;
  closed: boolean;
}

export interface BatchRow {
  seq: string;
  hash: string;
  epoch: number;
  at: string;
  size: number;
  expiresAt: string | null;
}

export interface JoinRequest {
  roomId: string;
  address: string;
  inviteId: string;
  status: "pending" | "approved" | "declined";
  at: string;
  /** What proves it (core roomjoin.ts); checked on this device by provenRequests before anyone is let in. */
  proof: JoinProof | null;
}

export interface InviteRow {
  id: string;
  roomId: string;
  card: string;
  createdBy: string;
  primary: boolean;
  expiresAt: string | null;
  maxUses: number | null;
  uses: number;
  revoked: boolean;
  createdAt: string;
}

// ---- errors -------------------------------------------------------------------------------

export class RoomError extends Error {
  constructor(
    message: string,
    readonly code: string = "ROOM",
  ) {
    super(message);
    this.name = "RoomError";
  }
}

const evm = (a: string) => parseAddress(a).hex as `0x${string}`;
type Tokened = Account & { token: string };
const T = (account: Tokened) => ({ token: account.token });

/** The API needs a session token with every call; callers pass `withToken(account, await token())`. */
export const withToken = (account: Account, token: string): Tokened => ({ ...account, token });

// ---- sealed blobs -------------------------------------------------------------------------

/** Blobs are content-addressed and never change, so each is fetched once per tab. */
const blobCache = new Map<string, Promise<Uint8Array>>();
const BLOB_CACHE_MAX = 600;
export function blobBytes(hash: string): Promise<Uint8Array> {
  let p = blobCache.get(hash);
  if (!p) {
    p = api.bytes(`/blobs/${hash}`);
    p.catch(() => blobCache.delete(hash));
    blobCache.set(hash, p);
    if (blobCache.size > BLOB_CACHE_MAX) {
      const oldest = blobCache.keys().next().value;
      if (oldest !== undefined) blobCache.delete(oldest);
    }
  }
  return p;
}

// ---- keys ---------------------------------------------------------------------------------

const keyCache = new Map<string, Map<bigint, Uint8Array>>();
const fetchedAt = new Map<string, number>();

function cacheKey(account: Account, roomId: string): string {
  return `${account.owner.address}:${roomId}`;
}

/** Wraps a local storage key derived from the account's own sealing seed (never leaves the device). */
async function localKey(account: Account, label: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", ab(account.keys.seal.seed), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: ab(utf8(`mzk:room-cache:v1:${label}`)),
      info: ab(utf8(account.owner.address)),
    },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function readLocal<T>(account: Account, name: string): Promise<T | undefined> {
  try {
    const stored = await idb.get<{ iv: Uint8Array; ct: Uint8Array }>(`room:${account.owner.address}:${name}`);
    if (!stored) return undefined;
    const k = await localKey(account, name);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: ab(stored.iv) }, k, ab(stored.ct));
    return JSON.parse(fromUtf8(new Uint8Array(plain))) as T;
  } catch {
    return undefined;
  }
}

async function writeLocal(account: Account, name: string, value: unknown): Promise<void> {
  try {
    const k = await localKey(account, name);
    const iv = randomBytes(12);
    const ct = new Uint8Array(
      await crypto.subtle.encrypt({ name: "AES-GCM", iv: ab(iv) }, k, ab(utf8(JSON.stringify(value)))),
    );
    await idb.set(`room:${account.owner.address}:${name}`, { iv, ct });
  } catch {
    // A private window can refuse storage; rooms still work, just without the local copy.
  }
}

interface StoredKey {
  epoch: string;
  key: string;
}

/**
 * Every epoch key this account can hold for a room, oldest first. Opened from
 * the distributions sealed to this account and from shared history. Keys a
 * member already had are also kept locally (encrypted), so a removed member
 * still reads what they could read before.
 */
export interface KeysView {
  epochs: { epoch: number; hash: string }[];
  history: { hash: string }[];
  current: number;
}

export async function roomKeys(
  account: Tokened,
  roomId: string,
  refresh = false,
  given?: KeysView,
): Promise<Map<bigint, Uint8Array>> {
  const ck = cacheKey(account, roomId);
  const have = keyCache.get(ck) ?? new Map<bigint, Uint8Array>();
  const fresh = fetchedAt.get(ck);
  if (!given && !refresh && fresh && Date.now() - fresh < 30_000) return have;
  if (!keyCache.has(ck)) {
    const stored = (await readLocal<StoredKey[]>(account, `keys:${roomId}`)) ?? [];
    for (const s of stored) have.set(BigInt(s.epoch), fromBase64Url(s.key));
    keyCache.set(ck, have);
  }
  const r = given ?? (await api.get<KeysView>(`/rooms/${roomId}/keys`, T(account)));
  const before = have.size;
  for (const h of r.history) {
    try {
      const env = await blobBytes(h.hash);
      const list = JSON.parse(
        fromUtf8(openItem({ purpose: Purpose.roomHistory(roomId), envelope: env, keys: account.keys.seal })),
      ) as StoredKey[];
      for (const k of list) if (!have.has(BigInt(k.epoch))) have.set(BigInt(k.epoch), fromBase64Url(k.key));
    } catch {
      // Not sealed to this account, or damaged: skip it, and the messages of those epochs stay unreadable here.
    }
  }
  for (const e of r.epochs) {
    if (have.has(BigInt(e.epoch))) continue;
    try {
      const env = await blobBytes(e.hash);
      const k = openEpochKey({
        chainId: CHAIN_ID,
        purpose: Purpose.room(roomId),
        envelope: env,
        keys: account.keys.seal,
      });
      if (k.epoch !== BigInt(e.epoch)) continue; // a distribution must carry the epoch it is filed under
      have.set(k.epoch, k.key);
    } catch {
      // Not a reader of this epoch (joined later, or re-joined): nothing to open.
    }
  }
  fetchedAt.set(ck, Date.now());
  if (have.size !== before) {
    await writeLocal(
      account,
      `keys:${roomId}`,
      [...have.entries()].map(([epoch, key]) => ({ epoch: epoch.toString(), key: toBase64Url(key) })),
    );
  }
  return have;
}

const sortedKeys = (m: Map<bigint, Uint8Array>): EpochKey[] =>
  [...m.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([epoch, key]) => ({ epoch, key }));

// ---- people -------------------------------------------------------------------------------

/** Checked names, kept a few minutes (a name can be released or move to another account). */
const nameCache = new Map<string, { at: number; p: Promise<string | null> }>();
const NAME_TTL_MS = 5 * 60_000;
/**
 * The @name to show for an address. Mizuhiki's server suggests one; it is shown only if QoreChain says this address
 * owns it (holdsName, both nodes at one block), so the server cannot put someone else's name on an account. Read for
 * display only, so never on one node and never a question; a name that cannot be checked just now is not shown.
 */
export function nameOf(address: string): Promise<string | null> {
  const hit = nameCache.get(address);
  if (hit && Date.now() - hit.at < NAME_TTL_MS) return hit.p;
  const p = api
    .get<{ name: string | null }>(`/names/of/${address}`)
    .then(async (r) => {
      const name = r.name;
      if (!name) return null;
      // A check that could not be made just now (a node busy or down) is tried twice more before the address shows.
      for (let attempt = 0; ; attempt++) {
        try {
          return (await holdsName(name, address, { oneNode: "never" })) ? name : null;
        } catch (e) {
          if (attempt >= 2) throw e;
          await new Promise((ok) => setTimeout(ok, 1500 * (attempt + 1)));
        }
      }
    })
    .catch(() => {
      // A failed lookup is not "no name": forget it so the next render asks again.
      nameCache.delete(address);
      return null;
    });
  nameCache.set(address, { at: Date.now(), p });
  return p;
}

export const shortAddress = (a: string) => `${a.slice(0, 8)}…${a.slice(-4)}`;

/**
 * An account's proven ML-DSA-87 key, or null if QoreChain holds none. Keys both nodes agreed on are kept for the tab.
 * Read whenever a room's messages are checked, which nobody asks for: never on one node, never a question. A read that
 * fails (a node down, the queue busy) throws, so it is never mistaken for "no key".
 */
const pqCache = new Map<string, Promise<Uint8Array | null>>();
function pqKey(address: string): Promise<Uint8Array | null> {
  let p = pqCache.get(address);
  if (!p) {
    p = pqKeyChecked(address, { oneNode: "never" })
      .then(({ key: k, check }) => {
        if (check.nodes !== 2) pqCache.delete(address);
        return k.registered && k.publicKey && k.possessionProven ? k.publicKey : null;
      })
      .catch((e: unknown) => {
        pqCache.delete(address);
        throw e;
      });
    pqCache.set(address, p);
  }
  return p;
}

/** "Verify keys": six words both people compare. Built from the on-chain ML-DSA key and card hash. */
export async function safetyWords(address: string): Promise<string> {
  const [pq, card] = await Promise.all([pqKey(address), cardHashOnChain(evm(address))]);
  if (!pq) throw new RoomError("This account has no proven post-quantum key on QoreChain.");
  return safetyPhrase(pq, card);
}

export async function markVerified(account: Account, address: string, phrase: string): Promise<void> {
  const v = (await readLocal<Record<string, string>>(account, "verified")) ?? {};
  v[address] = phrase;
  await writeLocal(account, "verified", v);
}
export async function verifiedPhrases(account: Account): Promise<Record<string, string>> {
  return (await readLocal<Record<string, string>>(account, "verified")) ?? {};
}

async function recipientsOf(addresses: string[], reads: ReadOpts = {}) {
  const out: Record<string, Awaited<ReturnType<typeof resolveOwner>>> = {};
  for (const a of addresses) {
    try {
      out[a] = await resolveOwner(a, await cardOf(a), reads);
    } catch (e) {
      const who = (await nameOf(a)) ?? shortAddress(a);
      throw new RoomError(
        `@${who} cannot be added: ${failureText(e, "their keys could not be read on QoreChain.")}`,
        "NO_KEY",
      );
    }
  }
  return out;
}

// ---- messages -----------------------------------------------------------------------------

export interface Line {
  seq: bigint;
  hash: string;
  epoch: number;
  at: string;
  expiresAt: string | null;
  /** Set when the message opened and its signature checked out. */
  msg?: { id: string; author: string; sentAt: string; body: RoomBody };
  /** Why it could not be shown. */
  /** "unchecked": the author's key could not be read from QoreChain just now; checked again on the next load. */
  problem?: "no-key" | "unchecked" | "bad-signature" | "damaged" | "not-member";
}

const pending = new Map<string, Promise<unknown>>();

async function openLine(roomId: string, keys: Map<bigint, Uint8Array>, row: BatchRow): Promise<Line> {
  const base: Line = { seq: BigInt(row.seq), hash: row.hash, epoch: row.epoch, at: row.at, expiresAt: row.expiresAt };
  const key = keys.get(BigInt(row.epoch));
  if (!key) return { ...base, problem: "no-key" };
  let msg: RoomMessage;
  try {
    const blob = await blobBytes(row.hash);
    const opened = openBatch({ blob, keys: (e) => keys.get(e) });
    if (opened.context !== roomContext(roomId)) return { ...base, problem: "damaged" };
    msg = JSON.parse(fromUtf8(opened.data)) as RoomMessage;
  } catch {
    return { ...base, problem: "damaged" };
  }
  let pq: Uint8Array | null;
  try {
    pq = await pqKey(msg.signer);
  } catch {
    return { ...base, problem: "unchecked" };
  }
  if (!pq) return { ...base, problem: "bad-signature" };
  try {
    const body = verifyRoomMessage(msg, { roomId, epoch: BigInt(row.epoch), pqPublicKey: pq });
    return { ...base, msg: { id: body.msgId, author: msg.signer, sentAt: body.sentAt, body: body.body } };
  } catch {
    return { ...base, problem: "bad-signature" };
  }
}

/** Opened lines are kept locally (encrypted), so reopening a room is instant and survives auto-delete on the server. */
export async function loadLines(
  account: Tokened,
  roomId: string,
  first?: { after: bigint; batches: BatchRow[]; more: boolean; keys: KeysView },
): Promise<Line[]> {
  const stored = (await readLocal<Array<Omit<Line, "seq"> & { seq: string }>>(account, `lines:${roomId}`)) ?? [];
  const lines = new Map<string, Line>(stored.map((l) => [l.hash, { ...l, seq: BigInt(l.seq) }]));
  let after = stored.reduce((m, l) => (BigInt(l.seq) > m ? BigInt(l.seq) : m), 0n);
  // Lines that failed for lack of a key, or whose author's key could not be read, are tried again.
  const retry = [...lines.values()].filter((l) => l.problem === "no-key" || l.problem === "unchecked");
  let keys = await roomKeys(account, roomId, false, first?.keys);
  // A page the caller already has (from /sync) is used only if it starts where the local copy ends.
  let prefetched = first && first.after === after ? { batches: first.batches, more: first.more } : undefined;
  for (;;) {
    const page =
      prefetched ??
      (await api.get<{ batches: BatchRow[]; more: boolean }>(`/rooms/${roomId}/batches?after=${after}`, T(account)));
    prefetched = undefined;
    for (const row of page.batches) {
      if (!keys.has(BigInt(row.epoch))) keys = await roomKeys(account, roomId, true);
      lines.set(row.hash, await openLine(roomId, keys, row));
      after = BigInt(row.seq);
    }
    if (!page.more) break;
  }
  for (const l of retry) {
    if (keys.has(BigInt(l.epoch))) {
      lines.set(
        l.hash,
        await openLine(roomId, keys, {
          seq: l.seq.toString(),
          hash: l.hash,
          epoch: l.epoch,
          at: l.at,
          size: 0,
          expiresAt: l.expiresAt,
        }),
      );
    }
  }
  const out = [...lines.values()].sort((a, b) => (a.seq < b.seq ? -1 : 1));
  await writeLocal(
    account,
    `lines:${roomId}`,
    out.map((l) => ({ ...l, seq: l.seq.toString() })),
  );
  return out;
}

/** Forget a line deleted for everyone (it disappears from the local copy too). */
export async function dropLocalLines(account: Tokened, roomId: string, hashes: string[]): Promise<void> {
  const stored = (await readLocal<Array<{ hash: string }>>(account, `lines:${roomId}`)) ?? [];
  const gone = new Set(hashes);
  await writeLocal(
    account,
    `lines:${roomId}`,
    stored.filter((l) => !gone.has(l.hash)),
  );
}

/** Delete token: derived from the account's own seed, so the author can delete from any device. */
async function deleteToken(account: Account, roomId: string, msgId: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", ab(account.keys.seal.seed), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", k, ab(utf8(`mzk:room-delete:${roomId}:${msgId}`))));
  return toHex(mac);
}

export const newMsgId = () => toBase64Url(randomBytes(12));

/**
 * Seal and send one message under the current epoch key. If the key changed
 * meanwhile (the server answers STALE_EPOCH), refresh the keys and seal again.
 */
/**
 * The sealed pieces a message refers to (a file, or a room photo), so the relay keeps them as long as the message.
 * Only their hashes are sent; the key that opens them stays inside the sealed message.
 */
function piecesOf(body: RoomBody): string[] {
  const facts = body.kind === "file" ? body.file : body.kind === "info" ? body.photo : undefined;
  const chunks = (facts as { chunks?: unknown } | undefined)?.chunks;
  return Array.isArray(chunks)
    ? chunks.filter((c): c is string => typeof c === "string" && /^[0-9a-f]{64}$/.test(c))
    : [];
}

export async function postMessage(
  account: Tokened,
  roomId: string,
  body: RoomBody,
  msgId = newMsgId(),
): Promise<{ seq: string; msgId: string; epoch: number }> {
  const parsed = RoomBodySchema.parse(body);
  // One send at a time per room keeps the order the person typed.
  const prev = pending.get(roomId) ?? Promise.resolve();
  const run = prev
    .catch(() => undefined)
    .then(async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const keys = await roomKeys(account, roomId, attempt > 0);
        const all = sortedKeys(keys);
        const current = all[all.length - 1];
        if (!current) throw new RoomError("This device has no key for this room yet.", "NO_KEY");
        const signed = signRoomMessage({
          roomId,
          epoch: current.epoch,
          msgId,
          body: parsed,
          author: account.owner.address,
          classical: account.keys.classical,
          pq: account.keys.pq,
        });
        const sealed = sealBatch({
          epochKey: current,
          context: roomContext(roomId),
          batchIndex: nextBatchIndex(),
          data: utf8(JSON.stringify(signed)),
        });
        const up = await api.put<{ hash: string }>("/blobs", sealed.blob, T(account));
        const token = await deleteToken(account, roomId, msgId);
        try {
          const r = await api.post<{ seq: string; epoch: number }>(
            `/rooms/${roomId}/batches`,
            { hash: up.hash, deleteHash: sha256Hex(utf8(token)), chunks: piecesOf(parsed) },
            T(account),
          );
          return { seq: r.seq, msgId, epoch: r.epoch };
        } catch (e) {
          if (e instanceof ApiFailure && e.code === "STALE_EPOCH") continue;
          throw e;
        }
      }
      throw new RoomError("The room key kept changing. Try again in a moment.", "STALE");
    });
  pending.set(roomId, run);
  return run;
}

export async function deleteForEveryone(account: Tokened, roomId: string, line: Line): Promise<void> {
  const own = line.msg?.author === account.owner.address;
  const token = own && line.msg ? await deleteToken(account, roomId, line.msg.id) : undefined;
  await api.post(`/rooms/${roomId}/batches/${line.hash}/delete`, token ? { token } : {}, T(account));
  if (line.msg) await postMessage(account, roomId, { kind: "delete", target: line.msg.id });
  await dropLocalLines(account, roomId, [line.hash]);
}

/** Encrypt a file in pieces (ciphertext only leaves the device); its key travels inside the sealed room message. */
export async function sealRoomFile(account: Tokened, file: File, onProgress?: (p: number) => void): Promise<FileFacts> {
  const cfg = await api.get<{ chunkBytes: number; maxChunks: number }>("/drop/config");
  return encryptFile({
    source: file,
    name: file.name,
    type: file.type || "application/octet-stream",
    maxBytes: cfg.chunkBytes * cfg.maxChunks,
    onChunk: async (c) => {
      await api.put("/blobs", c.bytes, T(account));
    },
    ...(onProgress ? { onProgress: (d: number) => onProgress(d / Math.max(1, file.size)) } : {}),
  });
}

// ---- membership changes (admins) ----------------------------------------------------------

export type Step = "keys" | "seal" | "chain" | "relay" | "announce";
export const STEP_LABEL: Record<Step, string> = {
  keys: "Reading members' sealing keys from QoreChain",
  seal: "Sealing a new room key to the members",
  chain: "Recording the change on QoreChain",
  relay: "Sharing the sealed key",
  announce: "Telling the room",
};

const chainFriendly = (e: unknown): never => {
  const m = e instanceof Error ? e.message : String(e);
  if (/StaleEpoch/.test(m))
    throw new RoomError("Someone else changed this room at the same moment. Refresh and try again.", "STALE");
  if (/NotRoomAdmin/.test(m)) throw new RoomError("QoreChain says you are not an admin of this room.", "NOT_ADMIN");
  if (/insufficient|balance/i.test(m))
    throw new RoomError("Your account needs a little QOR for the network fee.", "FEE");
  throw e instanceof Error ? e : new RoomError(String(e));
};

export interface CreateArgs {
  name: string;
  description: string;
  type: RoomType;
  members: string[];
  approval: boolean;
  historyDefault: "share" | "hide";
  autoDeleteSeconds: number;
  restrictSaving: boolean;
  photo?: File | undefined;
}

export async function createRoom(
  account: Tokened,
  a: CreateArgs,
  onStep: (s: Step) => void = () => undefined,
): Promise<string> {
  const others = [...new Set(a.members)].filter((m) => m !== account.owner.address);
  onStep("keys");
  const recipients = await recipientsOf([account.owner.address, ...others]);
  const members: MemberEntry[] = [
    { address: account.owner.address, role: "owner" },
    ...others.map((m) => ({ address: m, role: "member" as const })),
  ];
  // The id starts with the creator's address: MizuhikiRegistry refuses anyone else creating a room under it.
  const id = newRoomId(account.owner.evm);
  onStep("seal");
  const manager = new EpochKeyManager({ chainId: CHAIN_ID, purpose: Purpose.room(id), members: recipients });
  const envelope = manager.distribution();
  const up = await api.put<{ hash: string }>("/blobs", envelope, T(account));
  onStep("chain");
  const txHash = await createRoomOnChain(
    account.owner,
    roomIdBytes32(id),
    membershipHash(id, 1n, members),
    distributionHash(envelope),
  ).catch(chainFriendly);
  onStep("relay");
  await api.post(
    "/rooms",
    { id, txHash, members, distribution: up.hash, approval: a.approval, autoDeleteSeconds: a.autoDeleteSeconds },
    T(account),
  );
  keyCache.set(cacheKey(account, id), new Map([[1n, manager.currentKey.key]]));
  await writeLocal(account, `keys:${id}`, [{ epoch: "1", key: toBase64Url(manager.currentKey.key) }]);
  onStep("announce");
  const photo = a.photo ? await sealRoomFile(account, a.photo) : undefined;
  await postMessage(account, id, { kind: "created", members: others });
  await postMessage(account, id, {
    kind: "info",
    name: a.name.trim(),
    description: a.description.trim(),
    type: a.type,
    ...(photo ? { photo: photo as unknown as Record<string, unknown> } : {}),
  });
  await postMessage(account, id, {
    kind: "settings",
    approval: a.approval,
    autoDeleteSeconds: a.autoDeleteSeconds,
    restrictSaving: a.restrictSaving,
    historyDefault: a.historyDefault,
  });
  // Letting people in without asking is also written on QoreChain, where the server cannot hide a later change back.
  if (!a.approval) await addNote(account.owner, approvalScope(id), approvalValue(false, a.historyDefault));
  return id;
}

export interface Change {
  add?: { address: string; history: "share" | "hide" }[];
  remove?: { address: string; blocked: boolean }[];
  /** Short reason recorded on chain (32 bytes max). */
  reason: string;
  /** Post no "rotated" note (the caller announces it). */
  quiet?: boolean;
  /**
   * How the chain reads may go if a node is down. A change someone is making asks them (the default); a change the
   * device makes by itself (after someone left, or letting invited people in) passes "never" and waits instead.
   */
  reads?: ReadOpts;
}

/** Reads for changes the device makes by itself: never on one node, and never a question (ARCHITECTURE 8k). */
const UNWATCHED: ReadOpts = { oneNode: "never" };

/**
 * The people the current epoch's room key was sealed to, which is the list QoreChain's membership hash covers: every
 * active member, plus anyone who left during this epoch (the key changes without them the next time an admin opens
 * the room). Removing someone always changes the key at once, so a removed member is never in it.
 */
export function epochMembers(detail: Pick<RoomDetail, "epoch" | "members">): MemberRow[] {
  return detail.members.filter((m) => m.status === "active" || (m.status === "left" && m.lastEpoch === detail.epoch));
}

/** Add or remove people: a new epoch key, sealed to the new member list, recorded on chain. */
export async function changeMembers(
  account: Tokened,
  roomId: string,
  change: Change,
  onStep: (s: Step) => void = () => undefined,
): Promise<number> {
  const detail = await getRoom(account, roomId);
  if (detail.me.role !== "owner" && detail.me.role !== "admin")
    throw new RoomError("Only admins can change who is in the room.", "NOT_ADMIN");
  const add = (change.add ?? []).filter(
    (x) => !detail.members.some((m) => m.address === x.address && m.status === "active"),
  );
  const remove = change.remove ?? [];
  const removing = new Set(remove.map((r) => r.address));
  const active = detail.members.filter((m) => m.status === "active" && !removing.has(m.address));
  for (const r of remove) {
    const m = detail.members.find((x) => x.address === r.address);
    if (m?.role === "owner") throw new RoomError("The owner cannot be removed.");
    if (m?.role === "admin" && detail.me.role !== "owner") throw new RoomError("Only the owner can remove an admin.");
  }
  const next: MemberEntry[] = [
    ...active.map((m) => ({ address: m.address, role: m.role })),
    ...add.map((x) => ({ address: x.address, role: "member" as const })),
  ];
  onStep("keys");
  // The member list comes from Mizuhiki's server; the room key is sealed to it only if it is the list QoreChain
  // holds the hash of for this epoch (read on both nodes, ARCHITECTURE 8k), so a server cannot slip someone in.
  const onChain = await readRoom(roomIdBytes32(roomId), change.reads);
  const listed = epochMembers(detail);
  if (
    onChain.epoch !== BigInt(detail.epoch) ||
    onChain.membershipHash.toLowerCase() !== membershipHash(roomId, onChain.epoch, listed).toLowerCase()
  )
    throw new RoomError(
      "The member list Mizuhiki's server gave does not match the one recorded on QoreChain, so nothing was sealed. Reopen the room and try again.",
      "MISMATCH",
    );
  const current = derive(await loadLines(account, roomId), detail.members, detail.epochs).info;
  const keys = await roomKeys(account, roomId, true);
  const history = sortedKeys(keys);
  const last = history[history.length - 1];
  if (!last || last.epoch !== BigInt(detail.epoch))
    throw new RoomError("This device does not hold the room's current key. Reopen the room and try again.", "NO_KEY");
  const recipients = await recipientsOf(
    next.map((m) => m.address),
    change.reads,
  );
  onStep("seal");
  const manager = new EpochKeyManager({
    chainId: CHAIN_ID,
    purpose: Purpose.room(roomId),
    members: recipients,
    history,
  });
  const rotation = manager.rotate();
  if (!rotation.envelope) throw new RoomError("A room needs at least one member.");
  const up = await api.put<{ hash: string }>("/blobs", rotation.envelope, T(account));
  const admitted: { address: string; history: string | null }[] = [];
  for (const x of add) {
    if (x.history === "share" && history.length > 0) {
      const sealed = sealItem({
        purpose: Purpose.roomHistory(roomId),
        readers: [recipients[x.address] as NonNullable<(typeof recipients)[string]>],
        plaintext: utf8(JSON.stringify(history.map((k) => ({ epoch: k.epoch.toString(), key: toBase64Url(k.key) })))),
      });
      const h = await api.put<{ hash: string }>("/blobs", sealed.envelope, T(account));
      admitted.push({ address: x.address, history: h.hash });
    } else admitted.push({ address: x.address, history: null });
  }
  onStep("chain");
  const rid = roomIdBytes32(roomId);
  // A removal or block is first a note on QoreChain, so no proof from before it is ever reused to bring them back,
  // whatever the server delivers of the room's messages. Written before the key changes: a note only restricts, and a
  // failure here stops the change before anything moved, never between the chain and this device.
  for (const r of remove) await memberNote(account, roomId, r.blocked ? GONE.blocked : GONE.removed, r.address);
  for (const r of remove) {
    const m = detail.members.find((x) => x.address === r.address);
    if (m?.role === "admin")
      await setRoleOnChain(account.owner, rid, evm(r.address), ROOM_ROLE.none).catch(chainFriendly);
  }
  const epoch = rotation.epoch;
  const txHash = await rotateRoomOnChain(
    account.owner,
    rid,
    epoch,
    membershipHash(roomId, epoch, next),
    distributionHash(rotation.envelope),
    change.reason,
  ).catch(chainFriendly);
  onStep("relay");
  await api.post(
    `/rooms/${roomId}/epochs`,
    {
      epoch: Number(epoch),
      txHash,
      reason: change.reason,
      members: next,
      distribution: up.hash,
      admitted,
      removed: remove,
    },
    T(account),
  );
  keys.set(epoch, manager.currentKey.key);
  await writeLocal(
    account,
    `keys:${roomId}`,
    sortedKeys(keys).map((k) => ({ epoch: k.epoch.toString(), key: toBase64Url(k.key) })),
  );
  onStep("announce");
  // The room's name, photo and rules live in signed messages; re-post them under the new key so anyone
  // who joins without past messages still sees them. Derived views ignore a re-post that changes nothing.
  if (current.name) {
    await postMessage(account, roomId, {
      kind: "info",
      name: current.name,
      description: current.description,
      type: current.type,
      ...(current.photo ? { photo: current.photo as unknown as Record<string, unknown> } : {}),
    });
    await postMessage(account, roomId, {
      kind: "settings",
      approval: current.approval,
      autoDeleteSeconds: current.autoDeleteSeconds,
      restrictSaving: current.restrictSaving,
      historyDefault: current.historyDefault,
    });
  }
  for (const x of add) await postMessage(account, roomId, { kind: "added", member: x.address, history: x.history });
  for (const r of remove)
    await postMessage(account, roomId, { kind: "removed", member: r.address, blocked: r.blocked });
  if (add.length === 0 && remove.length === 0 && !change.quiet)
    await postMessage(account, roomId, { kind: "rotated", reason: change.reason });
  return Number(epoch);
}

/** After someone left: a new key they do not get. Admin devices do this when they open the room. */
export async function rotateAfterLeave(account: Tokened, roomId: string): Promise<number> {
  const detail = await getRoom(account, roomId);
  const gone = detail.members.filter((m) => m.status === "left" && m.lastEpoch === detail.epoch);
  const epoch = await changeMembers(account, roomId, { reason: "left", quiet: true, reads: UNWATCHED });
  for (const g of gone) await postMessage(account, roomId, { kind: "rotated", reason: `left:${g.address}` });
  return epoch;
}

// ---- room facts on QoreChain (notes, packages/chain notes.ts) ----------------------------------------------------
// Facts the server must not hide or roll back. Each note's 32-byte value packs a small number above a 160-bit account.

const approvalScope = (roomId: string) => `room:${roomId}:approval`;
const revokedScope = (roomId: string) => `room:${roomId}:revoked-links`;
const membersScope = (roomId: string) => `room:${roomId}:members`;
const rightsScope = (roomId: string) => `room:${roomId}:rights`;
const word = (n: bigint) => hexOfNumber(n, { size: 32 });
const packed = (flag: bigint, account: string) => word((flag << 160n) | BigInt(evm(account)));
const unpack = (v: Hex) => ({ flag: hexToBigInt(v) >> 160n, account: hexToBigInt(v) & ((1n << 160n) - 1n) });
const isAccount = (v: Hex, address: string) => unpack(v).account === BigInt(evm(address));

/** Approval note values: bit 0 approval needed, bit 1 share past messages when letting people in without asking. */
const approvalValue = (approval: boolean, history: "share" | "hide") =>
  word((approval ? 1n : 0n) | (history === "share" ? 2n : 0n));
/** Member note flags. "left" counts only from the person themselves. */
const GONE = { removed: 1n, blocked: 2n, unblocked: 3n, left: 4n } as const;
const rightsMask = (p: readonly Permission[]) =>
  PERMISSIONS.reduce((m, x, i) => (p.includes(x) ? m | (1n << BigInt(i)) : m), 0n);
const rightsOfMask = (m: bigint): Permission[] => PERMISSIONS.filter((_, i) => (m >> BigInt(i)) & 1n);

/** Of these members, the ones QoreChain holds as the room's owner or an admin now (`roleOf`). */
async function chainAdmins(roomId: string, members: string[], reads: ReadOpts = {}): Promise<Set<string>> {
  const rid = roomIdBytes32(roomId);
  const roles = await Promise.all(members.map((m) => roleOnChain(rid, evm(m), reads)));
  return new Set(members.filter((_, i) => (roles[i] ?? 0) >= ROOM_ROLE.admin));
}

/** Every note these authors wrote in a scope, newest last (by block time, then entry number). */
async function notesBy(authors: Iterable<string>, scope: string, reads: ReadOpts) {
  const list = [...new Set(authors)];
  const each = await Promise.all(list.map((a) => readNotes(a, scope, reads)));
  const all = each.flatMap((notes, i) => notes.map((x) => ({ author: list[i] ?? "", ...x })));
  return all.sort((x, y) => (x.at === y.at ? x.n - y.n : x.at < y.at ? -1 : 1));
}

/**
 * Whether new members need an admin's approval, and the history choice for letting people in without asking, by the
 * newest note any of these admins wrote on QoreChain. No note at all (a room from before notes) counts as approval
 * needed: nobody is let in without asking unless QoreChain says so.
 */
async function approvalOnChain(
  roomId: string,
  admins: Set<string>,
  reads: ReadOpts = {},
): Promise<{ approval: boolean; history: "share" | "hide" }> {
  const newest = (await notesBy(admins, approvalScope(roomId), reads)).at(-1);
  if (!newest) return { approval: true, history: "hide" };
  const v = hexToBigInt(newest.value);
  return { approval: (v & 1n) === 1n, history: (v & 2n) === 2n ? "share" : "hide" };
}

/** Links revoked on QoreChain by these members: the room's on-chain admins and each link's own creator. */
async function revokedOnChain(roomId: string, by: Set<string>, reads: ReadOpts = {}): Promise<Set<string>> {
  return new Set(
    (await notesBy(by, revokedScope(roomId), reads)).map((x) => hexToString(x.value, { size: 32 }).replace(/\0+$/, "")),
  );
}

/** Write a member note (best effort for a leave, which must not fail because QoreChain is slow). */
const memberNote = (account: Tokened, roomId: string, flag: bigint, who: string) =>
  addNote(account.owner, membersScope(roomId), packed(flag, who));

/**
 * The join requests this device may act on, each proved here and never taken on the server's word (core roomjoin.ts,
 * ARCHITECTURE 8k).
 *
 * - The current member list must match the membership hash on chain first.
 * - Who may bring people in: a current member who is the owner or an admin on QoreChain (`roleOf`), or whose rights
 *   include "add" by the room's signed stream, counting only rights changes signed by an on-chain admin.
 * - Through a link: the invite record signed by such a member, the request by the person asking, and the request's
 *   bytes again by the link's own key, all against keys on QoreChain; the link not revoked on QoreChain.
 * - Suggested: signed by such a member.
 * - Never older than this person's last departure in the signed stream (a proof from before they were removed or left
 *   is not reused), and never dated ahead of QoreChain's clock.
 *
 * `auto` is what may be let in without asking: only when QoreChain's newest approval note says approval is off, and
 * for a link, only while the link has not expired by QoreChain's clock. Everything else waits for an admin, or (if not
 * proved at all) is left out so it can be neither approved nor let in.
 */
const MAX_CHECKED = 50;

export async function provenRequests(
  roomId: string,
  detail: RoomDetail,
  derived: Derived,
  requests: JoinRequest[],
  reads: ReadOpts = {},
): Promise<{ proven: JoinRequest[]; unproven: JoinRequest[]; auto: JoinRequest[]; historyDefault: "share" | "hide" }> {
  // At most 50 requests are checked in one run (each costs chain reads), oldest first by their own signed time, so a
  // server cannot crowd out real ones by putting requests that prove nothing first; the rest wait for the next run.
  const signedAt = (q: JoinRequest) => {
    const at =
      q.proof?.kind === "link"
        ? (q.proof.request.body as { at?: unknown }).at
        : q.proof?.kind === "suggested"
          ? (q.proof.suggestion.body as { at?: unknown }).at
          : undefined;
    const t = typeof at === "string" ? Date.parse(at) : NaN;
    return Number.isFinite(t) ? t : Infinity;
  };
  const ordered = [...requests].sort((x, y) => signedAt(x) - signedAt(y));
  const waiting = ordered.slice(MAX_CHECKED);
  requests = ordered.slice(0, MAX_CHECKED);
  const none = { proven: [], unproven: [...requests, ...waiting], auto: [], historyDefault: "hide" as const };
  if (requests.length === 0) return { ...none, unproven: waiting };
  // Some lines could not be checked yet (a removal could be among them): prove nothing until they are.
  if (derived.unchecked > 0) return none;
  const onChain = await readRoom(roomIdBytes32(roomId), reads);
  const current = epochMembers(detail);
  if (
    onChain.epoch !== BigInt(detail.epoch) ||
    onChain.membershipHash.toLowerCase() !== membershipHash(roomId, onChain.epoch, current).toLowerCase()
  )
    return none;
  const activeList = current.filter((m) => m.status === "active").map((m) => m.address);
  const active = new Set(activeList);
  const admins = await chainAdmins(roomId, activeList, reads);
  // Rights: the newest rights note an on-chain admin wrote about this member; else the signed stream, counting only
  // changes an on-chain admin signed; everyone starts with all.
  const rightsNotes = await notesBy(admins, rightsScope(roomId), reads);
  const rightsOf = (a: string): readonly Permission[] => {
    const note = rightsNotes.filter((x) => isAccount(x.value, a)).at(-1);
    if (note) return rightsOfMask(unpack(note.value).flag);
    let r: readonly Permission[] = PERMISSIONS;
    for (const x of derived.rightsLog) if (x.member === a && admins.has(x.author)) r = x.permissions;
    return r;
  };
  const mayAdd = (a: string) => active.has(a) && (admins.has(a) || rightsOf(a).includes("add"));
  const now = await chainNow(reads);
  const notFuture = (iso: string) => Date.parse(iso) / 1000 <= Number(now) + 300;
  // Departures and blocks, from notes on QoreChain (an admin's removal or block, the person's own leave) and from the
  // signed stream: a proof dated before the last one is not reused, and a blocked address is not let in at all.
  const memberNotes = await notesBy(
    new Set([...admins, ...requests.map((q) => q.address)]),
    membersScope(roomId),
    reads,
  );
  const goneAt = (address: string) =>
    memberNotes
      .filter((x) => isAccount(x.value, address))
      .filter((x) => {
        const f = unpack(x.value).flag;
        return (
          (admins.has(x.author) && (f === GONE.removed || f === GONE.blocked)) ||
          (f === GONE.left && x.author === address)
        );
      })
      .reduce((m, x) => (x.at > m ? x.at : m), 0n);
  const blocked = (address: string) => {
    const last = memberNotes
      .filter((x) => admins.has(x.author) && isAccount(x.value, address))
      .filter((x) => [GONE.blocked, GONE.unblocked].includes(unpack(x.value).flag as never))
      .at(-1);
    return last !== undefined && unpack(last.value).flag === GONE.blocked;
  };
  const afterDeparture = (address: string, iso: string) => {
    const t = Date.parse(iso);
    const left = derived.departedAt(address);
    if (left && t <= Date.parse(left)) return false;
    if (blocked(address)) return false;
    return BigInt(Math.floor(t / 1000)) > goneAt(address);
  };
  const keys = new Map<string, Promise<Uint8Array | null>>();
  const keyOf = (a: string) => {
    let k = keys.get(a);
    if (!k) {
      k = pqKeyChecked(a, reads).then(({ key }) =>
        key.registered && key.publicKey && key.possessionProven ? key.publicKey : null,
      );
      keys.set(a, k);
    }
    return k;
  };
  const signedBy = async <T>(rec: Signed<T>, signer: string): Promise<T | null> => {
    const key = await keyOf(signer);
    if (!key || rec.signer !== signer) return null;
    try {
      return verifyRecord(rec, { kind: "room", signer, pqPublicKey: key });
    } catch {
      return null;
    }
  };
  // Who may revoke a link: an on-chain admin, or the member who made it.
  const inviters = new Set<string>(admins);
  for (const q of requests) if (q.proof?.kind === "link") inviters.add(q.proof.invite.signer);
  const revoked = await revokedOnChain(roomId, inviters, reads);
  // What a request proves: null (nothing), or whether it may also be let in without asking.
  const check = async (q: JoinRequest): Promise<null | { autoOk: boolean }> => {
    const p = q.proof;
    if (!p) return null;
    if (p.kind === "suggested") {
      const s = SuggestionSchema.safeParse(await signedBy(p.suggestion, p.suggestion.signer));
      if (!s.success || s.data.by !== p.suggestion.signer || s.data.address !== q.address || s.data.roomId !== roomId)
        return null;
      if (!mayAdd(s.data.by) || !notFuture(s.data.at) || !afterDeparture(q.address, s.data.at)) return null;
      return { autoOk: true };
    }
    const inv = InviteRecordSchema.safeParse(await signedBy(p.invite, p.invite.signer));
    if (!inv.success || inv.data.createdBy !== p.invite.signer || inv.data.roomId !== roomId) return null;
    if (!mayAdd(inv.data.createdBy) || revoked.has(inv.data.invite)) return null;
    const req = JoinRequestSchema.safeParse(await signedBy(p.request, q.address));
    if (!req.success || req.data.address !== q.address || req.data.roomId !== roomId) return null;
    if (req.data.invite !== inv.data.invite || q.inviteId !== inv.data.invite) return null;
    if (!notFuture(req.data.at) || !afterDeparture(q.address, req.data.at)) return null;
    if (inv.data.expiresAt && Date.parse(req.data.at) > Date.parse(inv.data.expiresAt)) return null;
    if (!verifyLinkSignature(inv.data.linkKey, req.data, p.linkSignature)) return null;
    // Automatic admission keeps to the link's expiry by QoreChain's clock, not by the time the joiner wrote.
    return { autoOk: !inv.data.expiresAt || Number(now) <= Date.parse(inv.data.expiresAt) / 1000 };
  };
  const results = await Promise.all(
    requests.map((q) =>
      check(q).catch((e: unknown) => {
        // QoreChain not answering is not a forgery: say so rather than drop the request as unproven.
        if (isUnreachable(e) || isNodesDisagree(e)) throw e;
        return null;
      }),
    ),
  );
  const proven = requests.filter((_, i) => results[i]);
  const onChainSetting = await approvalOnChain(roomId, admins, reads);
  return {
    proven,
    unproven: [...requests.filter((_, i) => !results[i]), ...waiting],
    auto: onChainSetting.approval ? [] : requests.filter((_, i) => results[i]?.autoOk),
    historyDefault: onChainSetting.history,
  };
}

/**
 * Let proven pending requests in automatically (rooms whose signed settings turn approval off), using the room's
 * default history choice. Only requests provenRequests accepted ever reach here.
 */
export async function admitWaiting(
  account: Tokened,
  roomId: string,
  history: "share" | "hide",
  proven: JoinRequest[],
): Promise<number> {
  // Only people not already in: an admission another device (or this one, a moment ago) made is not made again.
  const now = await getRoom(account, roomId);
  const waiting = proven.filter((q) => !now.members.some((m) => m.address === q.address && m.status === "active"));
  if (waiting.length === 0) return 0;
  await changeMembers(account, roomId, {
    add: waiting.map((q) => ({ address: q.address, history })),
    reason: "joined",
    reads: UNWATCHED,
  });
  return waiting.length;
}

export async function setRole(
  account: Tokened,
  roomId: string,
  member: string,
  role: "member" | "admin",
  permissions: Permission[],
): Promise<void> {
  const detail = await getRoom(account, roomId);
  const target = detail.members.find((m) => m.address === member && m.status === "active");
  if (!target) throw new RoomError("That person is not in this room.");
  if (target.role !== role) {
    if (detail.me.role !== "owner") throw new RoomError("Only the owner can make or dismiss admins.");
    await setRoleOnChain(
      account.owner,
      roomIdBytes32(roomId),
      evm(member),
      role === "admin" ? ROOM_ROLE.admin : ROOM_ROLE.none,
    ).catch(chainFriendly);
  }
  await api.post(`/rooms/${roomId}/role`, { member, role, permissions }, T(account));
  await postMessage(account, roomId, { kind: "role", member, role, permissions });
  // Rights decide who may bring people in, so they are also a note the server cannot hide.
  await addNote(account.owner, rightsScope(roomId), packed(rightsMask(permissions), member));
}

export async function transferOwnership(account: Tokened, roomId: string, newOwner: string): Promise<void> {
  await transferRoomOnChain(account.owner, roomIdBytes32(roomId), evm(newOwner)).catch((e: unknown) => {
    // A hand-over looks up the new owner's key: refused without one, so the room is never left to nobody.
    if (/NoPqKey/.test(e instanceof Error ? `${e.message} ${(e as { detail?: string }).detail ?? ""}` : ""))
      throw new RoomError(
        "That person has no post-quantum key on QoreChain yet, so they could not run the room. Nothing was changed.",
        "NO_KEY",
      );
    return chainFriendly(e);
  });
  await api.post(`/rooms/${roomId}/transfer`, { newOwner }, T(account));
  await postMessage(account, roomId, { kind: "role", member: newOwner, role: "owner", permissions: [...PERMISSIONS] });
}

export async function deleteRoom(account: Tokened, roomId: string): Promise<void> {
  await closeRoomOnChain(account.owner, roomIdBytes32(roomId)).catch(chainFriendly);
  await api.post(`/rooms/${roomId}/close`, {}, T(account));
}

export async function leaveRoom(account: Tokened, roomId: string): Promise<void> {
  await postMessage(account, roomId, { kind: "left", member: account.owner.address }).catch(() => undefined);
  await api.post(`/rooms/${roomId}/leave`, {}, T(account));
  // So an old request of theirs is never reused to bring them back. Best effort: leaving must not wait on QoreChain,
  // and the signed "left" message still counts.
  await memberNote(account, roomId, GONE.left, account.owner.address).catch(() => undefined);
}

export async function saveSettings(
  account: Tokened,
  roomId: string,
  s: { approval: boolean; autoDeleteSeconds: number; restrictSaving: boolean; historyDefault: "share" | "hide" },
): Promise<void> {
  // The approval switch and history choice are decided on QoreChain (approvalOnChain), so their note is written first:
  // a failure there leaves every setting as it was. It is compared with the newest note of every on-chain admin, from
  // a member list first checked against QoreChain (so the server cannot leave out an admin whose note would decide it).
  const d = await getRoom(account, roomId);
  const onChain = await readRoom(roomIdBytes32(roomId));
  const listed = epochMembers(d);
  if (
    onChain.epoch !== BigInt(d.epoch) ||
    onChain.membershipHash.toLowerCase() !== membershipHash(roomId, onChain.epoch, listed).toLowerCase()
  )
    throw new RoomError(
      "The member list Mizuhiki's server gave does not match the one recorded on QoreChain, so nothing was saved. Reopen the room and try again.",
      "MISMATCH",
    );
  const admins = await chainAdmins(roomId, [
    ...new Set([account.owner.address, ...listed.filter((m) => m.status === "active").map((m) => m.address)]),
  ]);
  const now = await approvalOnChain(roomId, admins);
  if (now.approval !== s.approval || (!s.approval && now.history !== s.historyDefault))
    await addNote(account.owner, approvalScope(roomId), approvalValue(s.approval, s.historyDefault));
  await api.post(
    `/rooms/${roomId}/settings`,
    { approval: s.approval, autoDeleteSeconds: s.autoDeleteSeconds },
    T(account),
  );
  await postMessage(account, roomId, { kind: "settings", ...s });
}

export async function saveInfo(
  account: Tokened,
  roomId: string,
  info: { name: string; description: string; type: RoomType; photo?: FileFacts | undefined },
): Promise<void> {
  await postMessage(account, roomId, {
    kind: "info",
    name: info.name.trim(),
    description: info.description.trim(),
    type: info.type,
    ...(info.photo ? { photo: info.photo as unknown as Record<string, unknown> } : {}),
  });
}

// ---- reads --------------------------------------------------------------------------------

export const listRooms = (account: Tokened) =>
  api.get<{ rooms: RoomListItem[]; waiting: { roomId: string; at: string; status: "pending" | "declined" }[] }>(
    "/rooms",
    T(account),
  );
export const getRoom = (account: Tokened, roomId: string) => api.get<RoomDetail>(`/rooms/${roomId}`, T(account));

/** Where this device's copy of a room ends (the last sequence number it opened). */
export async function localEnd(account: Tokened, roomId: string): Promise<bigint> {
  const stored = (await readLocal<Array<{ seq: string }>>(account, `lines:${roomId}`)) ?? [];
  return stored.reduce((m, l) => (BigInt(l.seq) > m ? BigInt(l.seq) : m), 0n);
}

/** One refresh of an open room in one request (room, new batches, keys, join requests), then opened here. */
export async function syncRoom(
  account: Tokened,
  roomId: string,
): Promise<{ detail: RoomDetail; lines: Line[]; requests: JoinRequest[] }> {
  const after = await localEnd(account, roomId);
  const r = await api.get<{
    room: RoomDetail;
    batches: BatchRow[];
    more: boolean;
    keys: KeysView;
    requests: JoinRequest[];
  }>(`/rooms/${roomId}/sync?after=${after}`, T(account));
  const lines = await loadLines(account, roomId, { after, batches: r.batches, more: r.more, keys: r.keys });
  return { detail: r.room, lines, requests: r.requests };
}
export const getRequests = (account: Tokened, roomId: string) =>
  api.get<{ requests: JoinRequest[] }>(`/rooms/${roomId}/requests`, T(account));
export const declineRequest = (account: Tokened, roomId: string, address: string) =>
  api.patch(`/rooms/${roomId}/requests/${address}`, { status: "declined" }, T(account));
/** Suggest people to the admins, each suggestion signed by this member (roomjoin.ts). */
export const suggestMembers = (account: Tokened, roomId: string, addresses: string[]) =>
  api.post(
    `/rooms/${roomId}/requests`,
    {
      suggestions: addresses.map((address) =>
        signRecord<Suggestion>({
          kind: "room",
          body: SuggestionSchema.parse({
            type: "suggest",
            roomId,
            address,
            by: account.owner.address,
            at: new Date().toISOString(),
          }),
          signer: account.owner.address,
          classical: account.keys.classical,
          pq: account.keys.pq,
        }),
      ),
    },
    T(account),
  );
export const markRead = (account: Tokened, roomId: string, seq: bigint) =>
  api.post(`/rooms/${roomId}/read`, { seq: seq.toString() }, T(account));
export const setMuted = (account: Tokened, roomId: string, muted: boolean) =>
  api.patch(`/rooms/${roomId}/me`, { muted }, T(account));
/** Unblock: the server lifts it, and an unblock note on QoreChain lets their new requests count again. */
export async function unblock(account: Tokened, roomId: string, address: string): Promise<void> {
  await api.del(`/rooms/${roomId}/blocked/${address}`, T(account));
  await memberNote(account, roomId, GONE.unblocked, address);
}
export const forgetRoom = (account: Tokened, roomId: string) => api.del(`/rooms/${roomId}/me`, T(account));
export const cancelRequest = (account: Tokened, roomId: string) => api.del(`/rooms/${roomId}/requests/me`, T(account));

// ---- invites ------------------------------------------------------------------------------

export interface InviteCard {
  name: string;
  type: RoomType;
  description: string;
  invitedBy: string;
  photo?: FileFacts;
}

const inviteSecret = (seed: Uint8Array) => sha256Hex(new Uint8Array([...utf8("mzk:invite-secret:"), ...seed]));

/**
 * A new invite link. Its card (room name, photo, who invited) is sealed to a
 * key that lives only in the link's fragment; the server keeps the hash of a
 * secret derived from that key, so it can check a join without ever seeing it.
 */
export async function createInvite(
  account: Tokened,
  roomId: string,
  card: InviteCard,
  o: { primary: boolean; expiresAt: Date | null; maxUses: number | null },
): Promise<{ id: string; url: string }> {
  const id = toHex(randomBytes(10));
  const seed = newLinkSeed();
  // The link's own signing key, named in a record the inviter signs: a join proves it holds the link (roomjoin.ts).
  const record = signRecord<InviteRecord>({
    kind: "room",
    body: InviteRecordSchema.parse({
      type: "invite-link",
      roomId,
      invite: id,
      linkKey: toHex(linkSigner(seed).publicKey),
      createdBy: account.owner.address,
      expiresAt: o.expiresAt?.toISOString() ?? null,
    }),
    signer: account.owner.address,
    classical: account.keys.classical,
    pq: account.keys.pq,
  });
  const sealed = sealItem({
    purpose: Purpose.roomInvite(id),
    readers: [publicRecipient(linkKeys(seed))],
    plaintext: utf8(JSON.stringify(card)),
  });
  const up = await api.put<{ hash: string }>("/blobs", sealed.envelope, T(account));
  await api.post(
    `/rooms/${roomId}/invites`,
    {
      id,
      secretHash: sha256Hex(utf8(inviteSecret(seed))),
      card: up.hash,
      primary: o.primary,
      expiresAt: o.expiresAt?.toISOString() ?? null,
      maxUses: o.maxUses,
      record,
    },
    T(account),
  );
  return { id, url: inviteUrl(id, seed) };
}

export const inviteUrl = (id: string, seed: Uint8Array) =>
  `${window.location.origin}/join/${id}#k=${toBase64Url(seed)}`;

export const listInvites = (account: Tokened, roomId: string) =>
  api.get<{ invites: InviteRow[] }>(`/rooms/${roomId}/invites`, T(account));
/**
 * Revoke a link: the server stops it, and the revocation is also written on QoreChain, so an admin's device refuses
 * a join through it even if the server kept accepting them.
 */
export async function revokeInvite(account: Tokened, roomId: string, id: string): Promise<void> {
  await api.patch(`/rooms/${roomId}/invites/${id}`, { revoked: true }, T(account));
  await addNote(account.owner, revokedScope(roomId), stringToHex(id, { size: 32 }));
}

export interface InvitePreview {
  roomId: string;
  card: string;
  state: "ok" | "revoked" | "expired" | "used-up";
  approval: boolean;
  members: number;
  expiresAt: string | null;
  createdBy: string;
  you: string | null;
}

export async function openInvite(
  id: string,
  seedB64: string,
  token?: string,
): Promise<{ preview: InvitePreview; card: InviteCard }> {
  const preview = await api.get<InvitePreview>(`/invites/${id}`, token ? { token } : {});
  const seed = fromBase64Url(seedB64);
  const env = await blobBytes(preview.card);
  const card = JSON.parse(
    fromUtf8(openItem({ purpose: Purpose.roomInvite(id), envelope: env, keys: linkKeys(seed) })),
  ) as InviteCard;
  return { preview, card };
}

/**
 * Ask to join through a link. The request is signed by this account, and its bytes again with the link's own key, so
 * an admin's device can tell it came from this person and from someone holding the link (roomjoin.ts).
 */
export async function joinWithInvite(
  account: Tokened,
  id: string,
  roomId: string,
  seedB64: string,
): Promise<{ status: "member" | "pending"; roomId: string; approval?: boolean }> {
  const seed = fromBase64Url(seedB64);
  const body = JoinRequestSchema.parse({
    type: "join-request",
    roomId,
    invite: id,
    address: account.owner.address,
    at: new Date().toISOString(),
  });
  const request = signRecord<SignedJoinRequest>({
    kind: "room",
    body,
    signer: account.owner.address,
    classical: account.keys.classical,
    pq: account.keys.pq,
  });
  return api.post(
    `/invites/${id}/join`,
    { secret: inviteSecret(seed), request, linkSignature: signWithLink(seed, body) },
    T(account),
  );
}

// ---- people lookup and remembered room cards ------------------------------------------------

/** "@ana", "ana" or a qor1 address → the account, read from the registry on QoreChain. */
export async function lookupPerson(input: string): Promise<{ address: string; name: string | null } | null> {
  const raw = input.trim();
  if (/^qor1[02-9ac-hj-np-z]{38}$/.test(raw)) return { address: raw, name: await nameOf(raw) };
  const name = raw.replace(/^@/, "").toLowerCase();
  if (!/^[a-z0-9._-]{3,30}$/.test(name)) return null;
  // Read from MizuhikiRegistry on QoreChain, never from our server's word for it (THREAT_MODEL A1).
  const owner = await ownerOfName(name);
  return owner ? { address: owner, name } : null;
}

/**
 * The invite card of a room this person asked to join, kept on this device so
 * the waiting row in the room list can show its name before they are let in.
 */
export async function rememberRoomCard(account: Account, roomId: string, card: InviteCard): Promise<void> {
  const all = (await readLocal<Record<string, InviteCard>>(account, "cards")) ?? {};
  all[roomId] = card;
  await writeLocal(account, "cards", all);
}
export async function roomCards(account: Account): Promise<Record<string, InviteCard>> {
  return (await readLocal<Record<string, InviteCard>>(account, "cards")) ?? {};
}

/** A short summary per room (name, photo, last line) kept on this device for the room list. */
export interface RoomSummary {
  lastSeq: string;
  name: string;
  type: RoomType;
  photo: FileFacts | null;
  preview: { author: string; text: string } | null;
}
export async function readSummaries(account: Account): Promise<Record<string, RoomSummary>> {
  return (await readLocal<Record<string, RoomSummary>>(account, "summaries")) ?? {};
}
export async function writeSummaries(account: Account, s: Record<string, RoomSummary>): Promise<void> {
  await writeLocal(account, "summaries", s);
}

// ---- invite links made on this device -------------------------------------------------------

/**
 * A link's full URL holds its key in the fragment, which the server never sees,
 * so only the device that made a link can show it again. Kept here, encrypted.
 */
export async function rememberInviteUrl(account: Account, inviteId: string, url: string): Promise<void> {
  const all = (await readLocal<Record<string, string>>(account, "invite-urls")) ?? {};
  all[inviteId] = url;
  await writeLocal(account, "invite-urls", all);
}
export async function inviteUrls(account: Account): Promise<Record<string, string>> {
  return (await readLocal<Record<string, string>>(account, "invite-urls")) ?? {};
}
