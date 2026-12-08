/**
 * The recorded room run on QoreChain testnet (/judge, section 5, second half): `apps/web/public/evidence/room-removal.json`,
 * made by `pnpm --filter @mizuhiki/testnet room-removal`. The record holds the key envelopes and the two messages as
 * bytes, the transactions, and the keys the removed member kept. This file reads the room back from QoreChain, checks
 * the record's hashes against what the chain holds, and lets the page try to open the next message as the removed
 * member, with the keys she kept and her own sealing key, which the record publishes on purpose (a throwaway account).
 */
import { decodeEventLog, type Address, type Hex } from "viem";
import {
  contractEvents,
  isNativeHash,
  mizuhikiRegistryAbi,
  readCrossVmTx,
  pqKeyChecked,
  publicClient,
  readRoom,
  type NodeCheck,
  type PqKey,
  type RoomOnChain,
} from "@mizuhiki/chain";
import { distributionHash, fromBase64Url, membershipHash, roomIdBytes32, sha256Hex } from "@mizuhiki/core";
import { fromHex, sealKeysFromSeed } from "@qorechain/qoreseal";
import { openEpochDistribution } from "@/rooms/crypto";
import { openBlob, openKeyEnvelope, relabelEpoch, type Opened } from "./roomsRun";

interface Person {
  name: string;
  role: string;
  address: string;
  evm: string;
  mlDsa87PublicKeySha256: string;
  mlDsa87PublicKey: string;
  sealSeed: string;
}
interface EpochRecord {
  epoch: number;
  members: string[];
  membershipHash: string;
  distributionHash: string;
  txHash: string;
  txUrl: string;
  reason?: string;
  envelope: string;
}
interface MessageRecord {
  epoch: number;
  author: string;
  text: string;
  blob: string;
  sha256: string;
}

export interface RecordFile {
  title: string;
  network: string;
  registry: string;
  roomId: string;
  roomIdBytes32: string;
  /** Ana (owner), Ben, Cleo (removed in epoch 2), in that order. */
  people: [Person, Person, Person];
  /** Epoch 1 (created for all three), epoch 2 (Cleo removed). */
  epochs: [EpochRecord, EpochRecord];
  /** One message in each epoch, both by Ana. */
  messages: [MessageRecord, MessageRecord];
  removedMember: { name: string; heldEpochKeys: { epoch: number; key: string }[] };
  notRecorded: string[];
}

/** Fetch the record and refuse one that is not the shape this page reads. */
export async function loadRecord(url = "/evidence/room-removal.json"): Promise<RecordFile> {
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) throw new Error(`The record could not be loaded (${res.status}).`);
  const r = (await res.json()) as Partial<RecordFile>;
  if (r.people?.length !== 3 || r.epochs?.length !== 2 || r.messages?.length !== 2 || !r.removedMember)
    throw new Error("The record is not the shape this page reads.");
  return r as RecordFile;
}

export interface ChainEvent {
  epoch: number;
  membershipHash: string;
  distributionHash: string;
  by: string;
  roomId: string;
}

export interface ChainFacts {
  room: RoomOnChain;
  check: NodeCheck;
  /** The room events the two transactions emitted, in the order the record lists the transactions. */
  events: (ChainEvent | null)[];
  /** Ana's ML-DSA-87 key as QoreChain holds it. */
  authorKey: PqKey;
}

/**
 * The registry's events in one transaction: from its receipt for an EVM transaction, or rebuilt from the call for a
 * native one carrying a cross-VM call (ARCHITECTURE 8s), read in that transaction's block.
 */
async function registryEventsOf(hash: string, registry: Address): Promise<{ eventName: string; args: unknown }[]> {
  if (isNativeHash(hash)) {
    const tx = await readCrossVmTx(hash);
    if (!tx) return [];
    const evs = await contractEvents({ contracts: [registry], fromBlock: tx.height, toBlock: tx.height });
    return evs.filter((x) => x.transactionHash === tx.hash);
  }
  const receipt = await publicClient().getTransactionReceipt({ hash: hash as Hex });
  const out: { eventName: string; args: unknown }[] = [];
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== registry.toLowerCase()) continue;
    try {
      out.push(decodeEventLog({ abi: mizuhikiRegistryAbi, data: log.data, topics: log.topics }));
    } catch {
      // another event of the same contract: not the room's
    }
  }
  return out;
}

/** What the page reads from QoreChain: the room's record on both nodes, the two transactions' events, Ana's key. */
export async function readChainFacts(rec: RecordFile): Promise<ChainFacts> {
  const rid = roomIdBytes32(rec.roomId);
  const [{ key: authorKey, check }, room] = await Promise.all([pqKeyChecked(rec.people[0].address), readRoom(rid)]);
  const events = await Promise.all(
    rec.epochs.map(async (e): Promise<ChainEvent | null> => {
      for (const d of await registryEventsOf(e.txHash, rec.registry as Address)) {
        const args = d.args as Record<string, unknown>;
        if (String(args.roomId).toLowerCase() !== rid.toLowerCase()) continue;
        if (d.eventName === "RoomCreated")
          return {
            epoch: 1,
            membershipHash: String(args.membershipHash),
            distributionHash: String(args.distributionHash),
            by: String(args.owner),
            roomId: String(args.roomId),
          };
        if (d.eventName === "RoomEpoch")
          return {
            epoch: Number(args.epoch),
            membershipHash: String(args.membershipHash),
            distributionHash: String(args.distributionHash),
            by: String(args.by),
            roomId: String(args.roomId),
          };
      }
      return null;
    }),
  );
  return { room, check, events, authorKey };
}

export interface Check {
  id: string;
  label: string;
  ok: boolean;
  /** What was compared, in a line. */
  detail: string;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const members = (addresses: string[]) => addresses.map((address) => ({ address }));

/** The record against what QoreChain holds: pure, so it can be tested with the real record and a made-up chain. */
export function checkRecord(rec: RecordFile, chain: ChainFacts): Check[] {
  const [e1, e2] = rec.epochs;
  const [ana, , cleo] = rec.people;
  const env1 = fromBase64Url(e1.envelope);
  const env2 = fromBase64Url(e2.envelope);
  const ev = chain.events;
  return [
    {
      id: "owner",
      label: "QoreChain holds this room, and Ana owns it",
      ok: !!chain.room.owner && same(chain.room.owner, ana.evm),
      detail: `owner on chain ${chain.room.owner ?? "nobody"}, Ana ${ana.evm}`,
    },
    {
      id: "epoch",
      label: "It is at epoch 2",
      ok: chain.room.epoch === BigInt(e2.epoch),
      detail: `epoch on chain ${chain.room.epoch}`,
    },
    {
      id: "members",
      label: "The member list on chain is Ana and Ben, without Cleo",
      ok:
        same(chain.room.membershipHash, membershipHash(rec.roomId, BigInt(e2.epoch), members(e2.members))) &&
        !e2.members.some((a) => same(a, cleo.address)),
      detail: `hash on chain ${chain.room.membershipHash.slice(0, 14)}…, recomputed here from ${e2.members.length} addresses`,
    },
    {
      id: "key2",
      label: "The epoch 2 key envelope in this record is the one the chain holds",
      ok: same(chain.room.distributionHash, distributionHash(env2)),
      detail: `SHA-256 of its ${env2.length.toLocaleString("en-US")} bytes ${distributionHash(env2).slice(0, 14)}…, on chain ${chain.room.distributionHash.slice(0, 14)}…`,
    },
    {
      id: "event1",
      label: "The creating transaction logged epoch 1 for all three, and this record's first envelope",
      ok:
        !!ev[0] &&
        ev[0].epoch === 1 &&
        same(ev[0].membershipHash, membershipHash(rec.roomId, 1n, members(e1.members))) &&
        same(ev[0].distributionHash, distributionHash(env1)) &&
        e1.members.some((a) => same(a, cleo.address)),
      detail: ev[0] ? `event in ${e1.txHash.slice(0, 12)}…` : "the transaction's event could not be read",
    },
    {
      id: "event2",
      label: "The rotating transaction logged epoch 2, sent by Ana",
      ok:
        !!ev[1] &&
        ev[1].epoch === 2 &&
        same(ev[1].by, ana.evm) &&
        same(ev[1].membershipHash, chain.room.membershipHash) &&
        same(ev[1].distributionHash, chain.room.distributionHash),
      detail: ev[1] ? `event in ${e2.txHash.slice(0, 12)}…` : "the transaction's event could not be read",
    },
    {
      id: "author",
      label: "Ana's ML-DSA-87 signing key on QoreChain is the one this record names",
      ok: !!chain.authorKey.publicKey && same(sha256Hex(chain.authorKey.publicKey), ana.mlDsa87PublicKeySha256),
      detail: chain.authorKey.publicKey
        ? `key ${sha256Hex(chain.authorKey.publicKey).slice(0, 16)}…, read from both nodes`
        : "no key registered for her",
    },
    {
      id: "readers",
      label: "The envelopes' own headers: epoch 1 sealed to 3 readers, epoch 2 to 2",
      ok: readerCount(env1) === 3 && readerCount(env2) === 2,
      detail: `${readerCount(env1)} and ${readerCount(env2)} readers, read from the bytes`,
    },
  ];
}

/** How many readers an envelope names, from its header (bytes 26 and 27). */
function readerCount(envelope: Uint8Array): number {
  return ((envelope[26] ?? 0) << 8) | (envelope[27] ?? 0);
}

export interface Try {
  id: string;
  label: string;
  /** What is different from an honest opening, in a line; empty for the controls. */
  asIf: string;
  outcome: Opened;
}

/**
 * Open the record's two messages and key envelopes with the keys it publishes. The controls must open (Ana, Ben, and
 * Cleo's own epoch 1); the attacks, all by Cleo, must be refused. `authorPq` is Ana's ML-DSA-87 key as QoreChain holds
 * it; without it a message cannot be verified, and the attempts that need it say so.
 */
export function tries(rec: RecordFile, authorPq: Uint8Array | null): { controls: Try[]; attacks: Try[] } {
  const [e1, e2] = rec.epochs;
  const [m1, m2] = rec.messages;
  const seal = (name: string) => {
    const p = rec.people.find((x) => x.name === name);
    if (!p) throw new Error(`the record has no ${name}`);
    return sealKeysFromSeed(fromHex(p.sealSeed));
  };
  const env1 = fromBase64Url(e1.envelope);
  const env2 = fromBase64Url(e2.envelope);
  const blob1 = fromBase64Url(m1.blob);
  const blob2 = fromBase64Url(m2.blob);
  const kept = new Map(rec.removedMember.heldEpochKeys.map((k) => [BigInt(k.epoch), fromHex(k.key)]));
  const noKey: Opened = {
    opened: false,
    code: "UNCHECKED",
    message: "Ana's signing key could not be read from QoreChain just now, so no message can be verified.",
    qoreseal: null,
  };
  const open = (blob: Uint8Array, epoch: number, keyOf: (e: bigint) => Uint8Array | undefined) =>
    authorPq ? openBlob(rec.roomId, blob, epoch, authorPq, keyOf) : noKey;
  /** The keys a member holds: whatever of these envelopes opens with their own sealing key. */
  const heldBy = (who: string, ...envs: Uint8Array[]): ((e: bigint) => Uint8Array | undefined) => {
    const held = new Map<bigint, Uint8Array>();
    for (const env of envs) {
      try {
        const k = openEpochDistribution(rec.roomId, env, seal(who));
        held.set(k.epoch, k.key);
      } catch {
        // not a reader of that epoch: the key is simply not held
      }
    }
    return (e) => held.get(e);
  };

  const controls: Try[] = [
    {
      id: "ana-key2",
      label: "Ana opens the epoch 2 key envelope with her sealing key",
      asIf: "",
      outcome: openKeyEnvelope(rec.roomId, env2, seal("Ana")),
    },
    {
      id: "ben-msg2",
      label: "Ben opens the epoch 2 message and its signature checks against Ana's key on QoreChain",
      asIf: "",
      outcome: open(blob2, m2.epoch, heldBy("Ben", env1, env2)),
    },
    {
      id: "cleo-msg1",
      label: "Cleo opens the epoch 1 message: she was a member then",
      asIf: "",
      outcome: open(blob1, m1.epoch, (e) => kept.get(e)),
    },
  ];
  const attacks: Try[] = [
    {
      id: "cleo-key2",
      label: "Cleo opens the epoch 2 key envelope with her own sealing key",
      asIf: "the envelope is sealed to Ana and Ben only",
      outcome: openKeyEnvelope(rec.roomId, env2, seal("Cleo")),
    },
    {
      id: "cleo-msg2",
      label: "Cleo opens the epoch 2 message with the keys she kept",
      asIf: `she holds the key of epoch ${[...kept.keys()].join(", ")} only`,
      outcome: open(blob2, m2.epoch, (e) => kept.get(e)),
    },
    {
      id: "cleo-forced",
      label: "Cleo tries her epoch 1 key on the epoch 2 message anyway",
      asIf: "her old key, whatever epoch the message names",
      outcome: open(blob2, m2.epoch, () => kept.get(1n)),
    },
    {
      id: "cleo-relabel",
      label: "Cleo relabels the message as epoch 1 so that her key is looked up",
      asIf: "the epoch number in the batch header changed from 2 to 1",
      outcome: open(relabelEpoch(blob2, 1), m2.epoch, (e) => kept.get(e)),
    },
  ];
  return { controls, attacks };
}
