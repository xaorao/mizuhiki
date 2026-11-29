/**
 * Proof that a document existed (spec 5.15): its SHA-256 is anchored on QoreChain with the owner's ML-DSA
 * authorisation. New anchors go to AnchorBook, which keeps one record per account per fingerprint, so nobody
 * who learns a fingerprint can anchor it first and block its author (security review M2). Anchors made in
 * MizuhikiRegistry before AnchorBook existed stay valid and are read alongside. Everything a certificate shows
 * is read from chain here: the records and the transactions that wrote them.
 */
import { getAddress, hexToBigInt, hexToString, keccak256, type Address, type Hex } from "viem";
import { parseAddress } from "@qorechain/qoresign";
import { anchorBookAbi, mizuhikiRegistryAbi } from "./abi";
import { CONTRACTS } from "./deployment";
import { Action, bytes32Text, publicClient, signAction } from "./evm";
import { submitCall, type Owner } from "./submit";
import { ChainError } from "./errors";
import { addressOf, bitsOf, mapSlot, plusSlot, snapshot, type Snapshot } from "./nodes";

/** Anchors made before AnchorBook existed live in the first registry; the current one has none. */
const reg = { address: CONTRACTS.legacyRegistry, abi: mizuhikiRegistryAbi } as const;
const book = { address: CONTRACTS.anchorBook, abi: anchorBookAbi } as const;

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
  /** Which contract holds it: AnchorBook, or the registry for anchors made before AnchorBook. */
  contract: "book" | "registry";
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
): AnchorRecord {
  return {
    contentHash,
    by,
    byAddress: bech32Of(by),
    at: new Date(Number(at) * 1000),
    blockNumber,
    kind: kindText(kind),
    contract,
  };
}

/**
 * Anchors are read from contract storage on both QoreChain nodes at one block (ARCHITECTURE 8k), not from one EVM
 * node: AnchorBook keeps `_anchors[contentHash][by]` (slot 1: at and blockNumber in word 0, kind in word 1) and the
 * list of anchorers `_anchorers[contentHash]` (slot 2); the first registry keeps `_anchors[contentHash]` (slot 5: by
 * and at in word 0, blockNumber, then kind). Layouts pinned by test/layout.test.ts and, for the first registry, by a
 * live test against its own `anchorOf`.
 */
const BOOK = { anchors: 1n, anchorers: 2n } as const;
const LEGACY_ANCHORS = 5n;
const MAX_ANCHORERS = 500;

async function legacyAnchorAt(snap: Snapshot, contentHash: Hex): Promise<AnchorRecord | null> {
  const base = mapSlot("bytes32", contentHash, LEGACY_ANCHORS);
  const [w0, w1, w2] = await Promise.all(
    [0n, 1n, 2n].map((i) => snap.storage(CONTRACTS.legacyRegistry, plusSlot(base, i))),
  );
  const at = bitsOf(w0 ?? "0x", 20, 8);
  if (at === 0n) return null;
  return record(contentHash, getAddress(addressOf(w0 ?? "0x")), at, hexToBigInt(w1 ?? "0x0"), w2 ?? "0x", "registry");
}

async function bookAnchorAt(snap: Snapshot, contentHash: Hex, by: Address): Promise<AnchorRecord | null> {
  const base = mapSlot("address", by, mapSlot("bytes32", contentHash, BOOK.anchors));
  const [w0, kind] = await Promise.all([
    snap.storage(CONTRACTS.anchorBook, base),
    snap.storage(CONTRACTS.anchorBook, plusSlot(base, 1n)),
  ]);
  const at = bitsOf(w0, 0, 8);
  return at === 0n ? null : record(contentHash, by, at, bitsOf(w0, 8, 8), kind, "book");
}

/** Every anchor of this fingerprint, earliest first (both contracts). Empty if nobody anchored it. */
export async function readAnchors(sha256Hex: string): Promise<AnchorRecord[]> {
  const contentHash = toContentHash(sha256Hex);
  const snap = await snapshot();
  const list = mapSlot("bytes32", contentHash, BOOK.anchorers);
  const [legacy, len] = await Promise.all([
    legacyAnchorAt(snap, contentHash),
    snap.storage(CONTRACTS.anchorBook, list),
  ]);
  const count = Math.min(Number(hexToBigInt(len)), MAX_ANCHORERS);
  const first = keccak256(list);
  const who = await Promise.all(
    Array.from({ length: count }, (_, i) =>
      snap.storage(CONTRACTS.anchorBook, plusSlot(first, BigInt(i))).then((w) => getAddress(addressOf(w))),
    ),
  );
  const book = (await Promise.all(who.map((a) => bookAnchorAt(snap, contentHash, a)))).filter(
    (x): x is AnchorRecord => x !== null,
  );
  const out = [...(legacy ? [legacy] : []), ...book];
  return out.sort((x, y) => (x.blockNumber === y.blockNumber ? 0 : x.blockNumber < y.blockNumber ? -1 : 1));
}

/** The earliest anchor of this fingerprint, or null if nobody anchored it. */
export async function readAnchor(sha256Hex: string): Promise<AnchorRecord | null> {
  return (await readAnchors(sha256Hex))[0] ?? null;
}

/** This account's own anchor of a fingerprint, in either contract, or null. */
export async function readAnchorBy(sha256Hex: string, account: Address): Promise<AnchorRecord | null> {
  const contentHash = toContentHash(sha256Hex);
  const snap = await snapshot();
  const own = await bookAnchorAt(snap, contentHash, getAddress(account));
  if (own) return own;
  const legacy = await legacyAnchorAt(snap, contentHash);
  return legacy && legacy.by.toLowerCase() === account.toLowerCase() ? legacy : null;
}

/** The transaction that wrote an anchor: its Anchored log, in the anchor's own block and contract. */
export async function anchorTx(a: AnchorRecord): Promise<Hex | null> {
  const where = { args: { contentHash: a.contentHash, by: a.by }, fromBlock: a.blockNumber, toBlock: a.blockNumber };
  const logs =
    a.contract === "book"
      ? await publicClient().getContractEvents({ ...book, eventName: "Anchored", ...where })
      : await publicClient().getContractEvents({ ...reg, eventName: "Anchored", ...where });
  return logs[0]?.transactionHash ?? null;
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
): Promise<{ record: AnchorRecord; txHash: Hex | null; fresh: boolean }> {
  const existing = await readAnchorBy(sha256Hex, owner.evm);
  if (existing) return { record: existing, txHash: await anchorTx(existing), fresh: false };
  const contentHash = toContentHash(sha256Hex);
  const k = bytes32Text(kind);
  onStep?.("sign");
  const sig = await signAction(owner, CONTRACTS.anchorBook, anchorBookAbi, Action.anchor(contentHash, k));
  onStep?.("send");
  const { txHash } = await submitCall(owner, {
    ...book,
    functionName: "anchor",
    args: [owner.evm, contentHash, k, sig],
  });
  const written = await readAnchorBy(sha256Hex, owner.evm);
  if (!written)
    throw new ChainError("FAILED_IN_BLOCK", "The anchor transaction went through but no anchor was recorded.", {
      moved: "yes",
      txHash,
    });
  return { record: written, txHash, fresh: true };
}
