/**
 * A recorded run of the room key rotation on QoreChain testnet, for /judge (apps/web/public/evidence/room-removal.json).
 *
 * Three throwaway accounts (Ana, Ben, Cleo) are made from fresh random bytes, funded from the dev wallet and given
 * their ML-DSA-87 and ML-KEM-1024 keys on chain. Ana creates a room for the three of them on MizuhikiRegistry (epoch
 * 1) and writes a message. Then Cleo is removed: Ana's key rotation to epoch 2 is recorded on the registry with a
 * member list of Ana and Ben, and the new room key is sealed to those two only. Ana writes a second message.
 *
 * The sealing and opening is the room engine's own (apps/web/src/rooms/crypto.ts, the functions engine.ts calls); the
 * contract calls are `createRoomOnChain` and `rotateRoomOnChain` of packages/chain. What this run does not do is
 * drive the app's screens or its relay server, so no database row exists for this room and no removal note is written.
 * Everything the page needs is in the record itself: the envelopes and messages as bytes, the transactions, and the
 * keys Cleo kept. The page reads the room back from both QoreChain nodes and compares.
 *
 * The three accounts are throwaway: they hold a few test QOR and nothing else. Their sealing seeds and the epoch key
 * Cleo held are published on purpose, so anyone can try to open the epoch-2 message as her.
 *
 *   pnpm --filter @mizuhiki/testnet room-removal     (testnet only; makes the three accounts on first run)
 *   pnpm exec prettier --write apps/web/public/evidence/room-removal.json     (the repository's formatting)
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { addressFromPublicKey, classicalKeyFromPrivate, pqKeyFromSeed } from "@qorechain/qoresign";
import { recipientOf, sealKeysFromSeed, type SealKeyPair } from "@qorechain/qoreseal";
import {
  DENOMS,
  NETWORK,
  createRoomOnChain,
  ensureKeys,
  explorerTx,
  readRoom,
  rotateRoomOnChain,
  type Signer,
} from "@mizuhiki/chain";
import {
  distributionHash,
  fromBase64Url,
  fromHex,
  membershipHash,
  newRoomId,
  roomIdBytes32,
  toBase64Url,
  toHex,
  verifyRoomMessage,
  sha256Hex,
  type MemberEntry,
} from "@mizuhiki/core";
import { CONTRACTS } from "@mizuhiki/chain";
import {
  openEpochDistribution,
  openRoomBlob,
  rotateRoomKeys,
  sealRoomMessage,
  startRoomKeys,
} from "../../../apps/web/src/rooms/crypto";
import { topUp } from "./personas";

const chainId: string = NETWORK.chainId;
if (chainId !== "qorechain-diana") throw new Error("this record exists on testnet only");

const SECRET_DIR = join(homedir(), ".secrets", "qorechain");
const SECRET = join(SECRET_DIR, "room-removal-members.json");
const PUBLIC = new URL("../../../apps/web/public/evidence/room-removal.json", import.meta.url);
const NAMES = ["Ana", "Ben", "Cleo"] as const;
type Name = (typeof NAMES)[number];

interface Kept {
  classicalPrivateKey: string;
  pqSeed: string;
  sealSeed: string;
}
function kept(): Record<Name, Kept> {
  if (existsSync(SECRET)) return JSON.parse(readFileSync(SECRET, "utf8")) as Record<Name, Kept>;
  const fresh = () => ({
    classicalPrivateKey: randomBytes(32).toString("hex"),
    pqSeed: randomBytes(32).toString("hex"),
    sealSeed: randomBytes(32).toString("hex"),
  });
  const all = { Ana: fresh(), Ben: fresh(), Cleo: fresh() };
  mkdirSync(SECRET_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(SECRET, JSON.stringify(all), { mode: 0o600 });
  chmodSync(SECRET, 0o600);
  return all;
}

interface Member {
  name: Name;
  signer: Signer & { evm: `0x${string}` };
  seal: SealKeyPair;
  sealSeed: string;
}
const store = kept();
const members = Object.fromEntries(
  NAMES.map((name) => {
    const k = store[name];
    const classical = classicalKeyFromPrivate(Buffer.from(k.classicalPrivateKey, "hex"), "eth_secp256k1");
    const address = addressFromPublicKey(classical.publicKey, "eth_secp256k1");
    const pq = pqKeyFromSeed(Buffer.from(k.pqSeed, "hex"));
    const seal = sealKeysFromSeed(Buffer.from(k.sealSeed, "hex"));
    const m: Member = {
      name,
      signer: { address: address.bech32, classical, pq, evm: address.hex as `0x${string}` },
      seal,
      sealSeed: k.sealSeed,
    };
    return [name, m];
  }),
) as Record<Name, Member>;

// Funds and keys: Ana pays for two contract actions from her own window; the others only register their keys.
for (const n of NAMES) {
  const m = members[n];
  await topUp(m.signer.address, DENOMS.QOR.denom, n === "Ana" ? 4_000_000n : 1_500_000n, `room-removal:${n}`);
  await ensureKeys(m.signer, m.seal);
  console.log(`${n} ${m.signer.address}: keys on chain`);
}

const ana = members.Ana;
const ben = members.Ben;
const cleo = members.Cleo;
const recipient = (m: Member) => recipientOf(m.seal);
const entry = (m: Member, role: MemberEntry["role"]): MemberEntry => ({ address: m.signer.address, role });

// ---- epoch 1: the room is created for all three --------------------------------------------------------------------
const roomId = newRoomId(ana.signer.evm);
const rid = roomIdBytes32(roomId);
const byAddress = (...ms: Member[]) => Object.fromEntries(ms.map((m) => [m.signer.address, recipient(m)]));
const first = startRoomKeys(roomId, byAddress(ana, ben, cleo));
const members1 = [entry(ana, "owner"), entry(ben, "member"), entry(cleo, "member")];
const createTx = await createRoomOnChain(
  ana.signer,
  rid,
  membershipHash(roomId, 1n, members1),
  distributionHash(first.envelope),
);
console.log("created", createTx);

const FIRST_TEXT = "Welcome, both of you. The offer figures for the Lindqvist account are below.";
const SECOND_TEXT = "Cleo is out of the room. From here: our floor is 84,000 and we do not go under it.";
const body = (text: string) => ({ kind: "text" as const, text, mentions: [] as string[] });
const msgId = (n: number) => toBase64Url(Uint8Array.from({ length: 12 }, (_, i) => (i === 0 ? n : 7)));
const post = (epochKey: { epoch: bigint; key: Uint8Array }, text: string, n: number) =>
  sealRoomMessage({
    roomId,
    epochKey,
    msgId: msgId(n),
    body: body(text),
    author: ana.signer.address,
    classical: ana.signer.classical,
    pq: ana.signer.pq,
  });
const one = post(first.manager.currentKey, FIRST_TEXT, 1);

// ---- epoch 2: Cleo is removed ---------------------------------------------------------------------------------------
const next = rotateRoomKeys(roomId, byAddress(ana, ben), first.manager.exportKeys());
if (!next.rotation.envelope) throw new Error("the rotation sealed nothing");
const members2 = [entry(ana, "owner"), entry(ben, "member")];
const rotateTx = await rotateRoomOnChain(
  ana.signer,
  rid,
  next.rotation.epoch,
  membershipHash(roomId, next.rotation.epoch, members2),
  distributionHash(next.rotation.envelope),
  "removed",
);
console.log("rotated", rotateTx);
const two = post(next.manager.currentKey, SECOND_TEXT, 2);

// ---- check it all before writing it down ---------------------------------------------------------------------------
const onChain = await readRoom(rid, { oneNode: "never" });
if (onChain.epoch !== 2n) throw new Error(`the chain holds epoch ${onChain.epoch}, not 2`);
if (onChain.membershipHash.toLowerCase() !== membershipHash(roomId, 2n, members2).toLowerCase())
  throw new Error("the chain's member list is not Ana and Ben");
if (onChain.distributionHash.toLowerCase() !== distributionHash(next.rotation.envelope).toLowerCase())
  throw new Error("the chain's distribution hash is not this envelope");
const keyOf = (m: Member, env: Uint8Array) => openEpochDistribution(roomId, env, m.seal);
const heldByCleo = [keyOf(cleo, first.envelope)];
for (const m of [ana, ben]) {
  const k2 = keyOf(m, next.rotation.envelope);
  const msg = openRoomBlob(roomId, two.blob, (e) => (e === k2.epoch ? k2.key : undefined));
  verifyRoomMessage(msg, { roomId, epoch: 2n, pqPublicKey: ana.signer.pq.publicKey });
}
let cleoOpenedEpoch2 = true;
try {
  keyOf(cleo, next.rotation.envelope);
} catch {
  cleoOpenedEpoch2 = false;
}
if (cleoOpenedEpoch2) throw new Error("Cleo opened the epoch-2 key: the rotation did not exclude her");
const cleoKeys = new Map(heldByCleo.map((k) => [k.epoch, k.key]));
try {
  openRoomBlob(roomId, two.blob, (e) => cleoKeys.get(e));
  throw new Error("Cleo opened the epoch-2 message");
} catch (e) {
  if ((e as Error).message === "Cleo opened the epoch-2 message") throw e;
}
openRoomBlob(roomId, one.blob, (e) => cleoKeys.get(e)); // what she could read, she still reads

const person = (m: Member, role: string) => ({
  name: m.name,
  role,
  address: m.signer.address,
  evm: m.signer.evm,
  mlDsa87PublicKeySha256: sha256Hex(m.signer.pq.publicKey),
  mlDsa87PublicKey: toHex(m.signer.pq.publicKey),
  sealSeed: m.sealSeed,
});
const record = {
  title: "A room, a removed member, and the next message",
  network: NETWORK.chainId,
  registry: CONTRACTS.registry,
  roomId,
  roomIdBytes32: rid,
  people: [person(ana, "owner"), person(ben, "member"), person(cleo, "member, removed in epoch 2")],
  epochs: [
    {
      epoch: 1,
      members: members1.map((m) => m.address),
      membershipHash: membershipHash(roomId, 1n, members1),
      distributionHash: distributionHash(first.envelope),
      txHash: createTx,
      txUrl: explorerTx(createTx),
      envelope: toBase64Url(first.envelope),
    },
    {
      epoch: 2,
      members: members2.map((m) => m.address),
      membershipHash: membershipHash(roomId, 2n, members2),
      distributionHash: distributionHash(next.rotation.envelope),
      txHash: rotateTx,
      txUrl: explorerTx(rotateTx),
      reason: "removed",
      envelope: toBase64Url(next.rotation.envelope),
    },
  ],
  messages: [
    { epoch: 1, author: "Ana", text: FIRST_TEXT, blob: toBase64Url(one.blob), sha256: sha256Hex(one.blob) },
    { epoch: 2, author: "Ana", text: SECOND_TEXT, blob: toBase64Url(two.blob), sha256: sha256Hex(two.blob) },
  ],
  removedMember: {
    name: "Cleo",
    heldEpochKeys: heldByCleo.map((k) => ({ epoch: Number(k.epoch), key: toHex(k.key) })),
  },
  checkedBeforeWriting: {
    chainEpoch: Number(onChain.epoch),
    chainMembershipHash: onChain.membershipHash,
    chainDistributionHash: onChain.distributionHash,
    anaAndBenOpenEpoch2: true,
    cleoCannotOpenEpoch2Key: true,
    cleoCannotOpenEpoch2Message: true,
    cleoStillOpensEpoch1Message: true,
  },
  notRecorded: [
    "The app's screens and its relay server were not used, so no database row exists for this room.",
    "The app also writes a removal note on QoreChain before it rotates the key; this run records the rotation only.",
  ],
};
// A last sanity check that the record decodes back to what was written.
if (toHex(fromBase64Url(record.epochs[1]!.envelope)) !== toHex(next.rotation.envelope)) throw new Error("encoding");
if (fromHex(record.removedMember.heldEpochKeys[0]!.key).length !== 32) throw new Error("key length");
mkdirSync(new URL(".", PUBLIC), { recursive: true });
writeFileSync(PUBLIC, `${JSON.stringify(record, null, 2)}\n`);
console.log(`written ${PUBLIC.pathname}`);
