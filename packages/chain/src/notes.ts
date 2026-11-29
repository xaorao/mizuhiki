/**
 * Notes on QoreChain: small facts our server must not be able to hide or roll back (ARCHITECTURE 8k).
 *
 * A note is an AnchorBook entry written by its author's own ML-DSA-87 key, under a fingerprint of the author, a scope
 * ("page-floor", "capsule-set:<id>", "room:<id>:approval", ...) and an entry number 1, 2, 3... Its 32-byte value
 * rides in the entry's `kind`; the block time comes with it. Readers read an author's entries in order, at one block
 * on both nodes, to the first gap. Only the author can write one, and nothing can remove one.
 */
import { encodeAbiParameters, keccak256, type Address, type Hex } from "viem";
import { parseAddress } from "@qorechain/qoresign";
import { anchorBookAbi } from "./abi";
import { CONTRACTS } from "./deployment";
import { Action, signAction } from "./evm";
import { bitsOf, mapSlot, plusSlot, snapshot, type ReadOpts, type Snapshot } from "./nodes";
import { submitCall, type Owner } from "./submit";

/** AnchorBook storage (`forge inspect AnchorBook storageLayout`; pinned by test/layout.test.ts). */
export const ANCHOR_SLOTS = { anchors: 1n } as const;
const BATCH = 8;
const MAX_ENTRIES = 4096;

const evmOf = (address: string): Address => (address.startsWith("0x") ? address : parseAddress(address).hex) as Address;

/** The fingerprint of an author's n-th note in a scope. */
export const noteKey = (author: Address, scope: string, n: bigint): Hex =>
  keccak256(
    encodeAbiParameters(
      [{ type: "string" }, { type: "address" }, { type: "string" }, { type: "uint256" }],
      ["mzk:note:v1", author, scope, n],
    ),
  );

export interface Note {
  /** 1, 2, 3... in the order the author wrote them. */
  n: number;
  value: Hex;
  /** Block time of the write, in seconds. */
  at: bigint;
}

/** An author's notes in a scope, in order, read at one snapshot (both nodes, one block). */
export async function notesAt(snap: Snapshot, author: string, scope: string): Promise<Note[]> {
  const evm = evmOf(author);
  const out: Note[] = [];
  for (let start = 1; start <= MAX_ENTRIES; start += BATCH) {
    const words = await Promise.all(
      Array.from({ length: BATCH }, (_, k) => {
        const base = mapSlot(
          "address",
          evm,
          mapSlot("bytes32", noteKey(evm, scope, BigInt(start + k)), ANCHOR_SLOTS.anchors),
        );
        return Promise.all([
          snap.storage(CONTRACTS.anchorBook, base),
          snap.storage(CONTRACTS.anchorBook, plusSlot(base, 1n)),
        ]);
      }),
    );
    for (const [k, [w0, kind]] of words.entries()) {
      const at = bitsOf(w0, 0, 8);
      if (at === 0n) return out;
      out.push({ n: start + k, value: kind, at });
    }
  }
  return out;
}

export async function readNotes(author: string, scope: string, opts: ReadOpts = {}): Promise<Note[]> {
  return notesAt(await snapshot(opts), author, scope);
}

/** Write the author's next note in a scope. */
export async function addNote(owner: Owner, scope: string, value: Hex): Promise<Hex> {
  const n = (await readNotes(owner.evm, scope)).length + 1;
  const contentHash = noteKey(owner.evm, scope, BigInt(n));
  const sig = await signAction(owner, CONTRACTS.anchorBook, anchorBookAbi, Action.anchor(contentHash, value));
  const { txHash } = await submitCall(owner, {
    address: CONTRACTS.anchorBook,
    abi: anchorBookAbi,
    functionName: "anchor",
    args: [owner.evm, contentHash, value, sig],
  });
  return txHash;
}
