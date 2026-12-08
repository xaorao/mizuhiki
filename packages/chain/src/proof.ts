/**
 * Proof that a document existed (spec 5.15): its SHA-256 is anchored on QoreChain with the owner's ML-DSA
 * authorisation. New anchors go to AnchorBook, which keeps one record per account per fingerprint, so nobody
 * who learns a fingerprint can anchor it first and block its author (security review M2). Anchors made earlier stay
 * valid and are read alongside: in the first release's AnchorBook, and in the registries from before AnchorBook
 * existed. Everything a certificate shows is read from chain here: the records and the transactions that wrote them.
 */
import { contractEvents } from "./xvmEvents";
import { getAddress, hexToBigInt, hexToString, keccak256, parseAbi, type Address, type Hex } from "viem";
import { parseAddress } from "@qorechain/qoresign";
import { anchorBookAbi } from "./abi";
import { CONTRACTS, REGISTRY_ANCHOR_CONTRACTS } from "./deployment";
import { Action, bytes32Text, publicClient } from "./evm";
import { sendSigned, type Owner } from "./submit";
import { ChainError } from "./errors";
import { addressOf, bitsOf, mapSlot, plusSlot, snapshot, type Snapshot } from "./nodes";

/** The registries' own anchor event, from before AnchorBook existed (the current registry has no anchors). */
const REGISTRY_ANCHORED = parseAbi([
  "event Anchored(bytes32 indexed contentHash, address indexed by, bytes32 indexed kind, uint64 at)",
]);
/** Every AnchorBook, current first. */
const BOOKS: readonly Address[] = [CONTRACTS.anchorBook, CONTRACTS.v1.anchorBook];

export const ANCHOR_KINDS = ["file", "invoice", "document"] as const;
export type AnchorKind = (typeof ANCHOR_KINDS)[number];

export interface AnchorRecord {
  contentHash: Hex;
  /** EVM form of the anchoring account. */
  by: Address;
  /** Bech32 form of the same account. */
  byAddress: string;
  at: Date;
  blockNumber: bigint;
  kind: string;
  /** Which kind of contract holds it: an AnchorBook, or a registry for anchors made before AnchorBook. */
  contract: "book" | "registry";
  /** The contract that holds it. */
  address: Address;
}

export const toContentHash = (sha256Hex: string): Hex => {
  if (!/^[0-9a-f]{64}$/.test(sha256Hex))
    throw new ChainError("REFUSED", "That is not a SHA-256 hash. Nothing was sent.");
  return `0x${sha256Hex}`;
};

function bech32Of(evm: Address): string {
  return parseAddress(evm).bech32;
}

export function evmOf(address: string): Address {
  return parseAddress(address).hex as Address;
}

const kindText = (kind: Hex): string => hexToString(kind, { size: 32 }).replace(/\0+$/, "");

function record(
  contentHash: Hex,
  by: Address,
  at: bigint,
  blockNumber: bigint,
  kind: Hex,
  contract: AnchorRecord["contract"],
  address: Address,
): AnchorRecord {
  return {
    contentHash,
    by,
    byAddress: bech32Of(by),
    at: new Date(Number(at) * 1000),
    blockNumber,
    kind: kindText(kind),
    contract,
    address,
  };
}

/**
 * Anchors are read from contract storage on both QoreChain nodes at one block (ARCHITECTURE 8k), not from one EVM
 * node: AnchorBook keeps `_anchors[contentHash][by]` (slot 1: at and blockNumber in word 0, kind in word 1) and the
 * list of anchorers `_anchorers[contentHash]` (slot 2); the registries from before AnchorBook keep
 * `_anchors[contentHash]` (slot 5: by and at in word 0, blockNumber, then kind). Layouts pinned by test/layout.test.ts
 * and, for those registries, by a live test against their own `anchorOf`.
 */
const BOOK = { anchors: 1n, anchorers: 2n } as const;
const LEGACY_ANCHORS = 5n;
const MAX_ANCHORERS = 500;

async function registryAnchorAt(snap: Snapshot, registry: Address, contentHash: Hex): Promise<AnchorRecord | null> {
  const base = mapSlot("bytes32", contentHash, LEGACY_ANCHORS);
  const [w0, w1, w2] = await Promise.all([0n, 1n, 2n].map((i) => snap.storage(registry, plusSlot(base, i))));
  const at = bitsOf(w0 ?? "0x", 20, 8);
  if (at === 0n) return null;
  return record(
    contentHash,
    getAddress(addressOf(w0 ?? "0x")),
    at,
    hexToBigInt(w1 ?? "0x0"),
    w2 ?? "0x",
    "registry",
    registry,
  );
}

const registryAnchors = async (snap: Snapshot, contentHash: Hex): Promise<AnchorRecord[]> =>
  (await Promise.all(REGISTRY_ANCHOR_CONTRACTS.map((r) => registryAnchorAt(snap, r, contentHash)))).filter(
    (x): x is AnchorRecord => x !== null,
  );

async function bookAnchorAt(
  snap: Snapshot,
  bookAt: Address,
  contentHash: Hex,
  by: Address,
): Promise<AnchorRecord | null> {
  const base = mapSlot("address", by, mapSlot("bytes32", contentHash, BOOK.anchors));
  const [w0, kind] = await Promise.all([snap.storage(bookAt, base), snap.storage(bookAt, plusSlot(base, 1n))]);
  const at = bitsOf(w0, 0, 8);
  return at === 0n ? null : record(contentHash, by, at, bitsOf(w0, 8, 8), kind, "book", bookAt);
}

async function bookAnchors(snap: Snapshot, bookAt: Address, contentHash: Hex): Promise<AnchorRecord[]> {
  const list = mapSlot("bytes32", contentHash, BOOK.anchorers);
  const count = Math.min(Number(hexToBigInt(await snap.storage(bookAt, list))), MAX_ANCHORERS);
  const first = keccak256(list);
  const who = await Promise.all(
    Array.from({ length: count }, (_, i) =>
      snap.storage(bookAt, plusSlot(first, BigInt(i))).then((w) => getAddress(addressOf(w))),
    ),
  );
  return (await Promise.all(who.map((a) => bookAnchorAt(snap, bookAt, contentHash, a)))).filter(
    (x): x is AnchorRecord => x !== null,
  );
}

/** Every anchor of this fingerprint, earliest first (every contract that holds anchors). Empty if nobody did. */
export async function readAnchors(sha256Hex: string): Promise<AnchorRecord[]> {
  const contentHash = toContentHash(sha256Hex);
  const snap = await snapshot();
  const all = (
    await Promise.all([registryAnchors(snap, contentHash), ...BOOKS.map((b) => bookAnchors(snap, b, contentHash))])
  ).flat();
  return all.sort((x, y) => (x.blockNumber === y.blockNumber ? 0 : x.blockNumber < y.blockNumber ? -1 : 1));
}

/** The earliest anchor of this fingerprint, or null if nobody anchored it. */
export async function readAnchor(sha256Hex: string): Promise<AnchorRecord | null> {
  return (await readAnchors(sha256Hex))[0] ?? null;
}

/** This account's own earliest anchor of a fingerprint, in any contract, or null. */
export async function readAnchorBy(sha256Hex: string, account: Address): Promise<AnchorRecord | null> {
  const contentHash = toContentHash(sha256Hex);
  const snap = await snapshot();
  const by = getAddress(account);
  const mine = [
    ...(await Promise.all(BOOKS.map((b) => bookAnchorAt(snap, b, contentHash, by)))),
    ...(await registryAnchors(snap, contentHash)).filter((r) => r.by.toLowerCase() === by.toLowerCase()),
  ].filter((x): x is AnchorRecord => x !== null);
  mine.sort((x, y) => (x.blockNumber === y.blockNumber ? 0 : x.blockNumber < y.blockNumber ? -1 : 1));
  return mine[0] ?? null;
}

/**
 * The transaction that wrote an anchor: its Anchored event, in the anchor's own block and contract. A real EVM log for
 * older anchors, the native transaction for a cross-VM call (ARCHITECTURE 8s).
 */
export async function anchorTx(a: AnchorRecord): Promise<string | null> {
  if (a.contract !== "book") {
    const logs = await publicClient().getContractEvents({
      address: a.address,
      abi: REGISTRY_ANCHORED,
      eventName: "Anchored",
      args: { contentHash: a.contentHash, by: a.by },
      fromBlock: a.blockNumber,
      toBlock: a.blockNumber,
    });
    return logs[0]?.transactionHash ?? null;
  }
  const events = await contractEvents({
    contracts: [a.address],
    fromBlock: a.blockNumber,
    toBlock: a.blockNumber,
    eventName: "Anchored",
    args: { contentHash: a.contentHash, by: a.by },
  });
  return events[0]?.transactionHash ?? null;
}

/**
 * Anchor a document hash for this owner. If this owner anchored it already, nothing is sent and that record
 * comes back (`fresh: false`). Someone else's earlier anchor never stops it.
 */
export async function anchorDocument(
  owner: Owner,
  sha256Hex: string,
  kind: AnchorKind,
  onStep?: (step: "sign" | "send") => void,
): Promise<{ record: AnchorRecord; txHash: string | null; fresh: boolean }> {
  const existing = await readAnchorBy(sha256Hex, owner.evm);
  if (existing) return { record: existing, txHash: await anchorTx(existing), fresh: false };
  const contentHash = toContentHash(sha256Hex);
  const k = bytes32Text(kind);
  onStep?.("sign");
  onStep?.("send");
  const { txHash } = await sendSigned(
    owner,
    {
      address: CONTRACTS.anchorBook,
      abi: anchorBookAbi,
      functionName: "anchor",
      args: [owner.evm, contentHash, k],
    },
    Action.anchor(contentHash, k),
  );
  const written = await readAnchorBy(sha256Hex, owner.evm);
  if (!written)
    throw new ChainError("FAILED_IN_BLOCK", "The anchor transaction went through but no anchor was recorded.", {
      moved: "yes",
      txHash,
    });
  return { record: written, txHash, fresh: true };
}
