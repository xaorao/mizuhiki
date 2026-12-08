/**
 * Notes on QoreChain: small facts our server must not be able to hide or roll back (ARCHITECTURE 8k).
 *
 * A note is an AnchorBook entry written by its author's own ML-DSA-87 key, under a fingerprint of the author, a scope
 * ("page-floor", "capsule-set:<id>", "room:<id>:approval", ...) and an entry number 1, 2, 3... Its 32-byte value
 * rides in the entry's `kind`; the block time comes with it. Readers read an author's entries in order, at one block
 * on both nodes, to the first gap. Only the author can write one, and nothing can remove one.
 *
 * Notes written in the first release's AnchorBook still count, up to CONTRACTS.v1.until (the block at which the
 * product moved to the current contracts): they come first, then the current book's. A v1 entry from a later block is
 * ignored, so nothing added to the old book afterwards (an old open tab, a held-back write) can change what counts.
 */
import { encodeAbiParameters, keccak256, type Address, type Hex } from "viem";
import { parseAddress } from "@qorechain/qoresign";
import { anchorBookAbi } from "./abi";
import { CONTRACTS } from "./deployment";
import { Action } from "./evm";
import { bitsOf, mapSlot, plusSlot, snapshot, type ReadOpts, type Snapshot } from "./nodes";
import { sendSigned, type Owner } from "./submit";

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
  /** 1, 2, 3... in the order the author wrote them, across both books. */
  n: number;
  value: Hex;
  /** Block time of the write, in seconds. */
  at: bigint;
}

/** One book's entries for an author and scope, in order, to the first gap (or, with `until`, the first later block). */
async function bookNotes(
  snap: Snapshot,
  book: Address,
  author: Address,
  scope: string,
  until?: bigint,
): Promise<Note[]> {
  const out: Note[] = [];
  for (let start = 1; start <= MAX_ENTRIES; start += BATCH) {
    const words = await Promise.all(
      Array.from({ length: BATCH }, (_, k) => {
        const base = mapSlot(
          "address",
          author,
          mapSlot("bytes32", noteKey(author, scope, BigInt(start + k)), ANCHOR_SLOTS.anchors),
        );
        return Promise.all([snap.storage(book, base), snap.storage(book, plusSlot(base, 1n))]);
      }),
    );
    for (const [k, [w0, kind]] of words.entries()) {
      const at = bitsOf(w0, 0, 8);
      if (at === 0n) return out;
      if (until !== undefined && bitsOf(w0, 8, 8) > until) return out;
      out.push({ n: start + k, value: kind, at });
    }
  }
  return out;
}

/** The first release's notes are final once read (nothing after `until` counts), so each is read once a session. */
const v1Notes = new Map<string, Promise<Note[]>>();
function firstReleaseNotes(snap: Snapshot, author: Address, scope: string): Promise<Note[]> {
  const key = `${author.toLowerCase()} ${scope}`;
  let p = v1Notes.get(key);
  if (!p) {
    p = bookNotes(snap, CONTRACTS.v1.anchorBook, author, scope, CONTRACTS.v1.until);
    v1Notes.set(key, p);
    p.catch(() => v1Notes.delete(key));
  }
  return p;
}

/** An author's notes in a scope, in order, read at one snapshot (both nodes, one block): the first release's, then ours. */
export async function notesAt(snap: Snapshot, author: string, scope: string): Promise<Note[]> {
  const evm = evmOf(author);
  const [old, current] = await Promise.all([
    firstReleaseNotes(snap, evm, scope),
    bookNotes(snap, CONTRACTS.anchorBook, evm, scope),
  ]);
  return [...old, ...current.map((x) => ({ ...x, n: old.length + x.n }))];
}

export async function readNotes(author: string, scope: string, opts: ReadOpts = {}): Promise<Note[]> {
  return notesAt(await snapshot(opts), author, scope);
}

/** Write the author's next note in a scope (the next entry in the current book). */
export async function addNote(owner: Owner, scope: string, value: Hex): Promise<string> {
  const n = (await bookNotes(await snapshot(), CONTRACTS.anchorBook, owner.evm, scope)).length + 1;
  const contentHash = noteKey(owner.evm, scope, BigInt(n));
  const { txHash } = await sendSigned(
    owner,
    {
      address: CONTRACTS.anchorBook,
      abi: anchorBookAbi,
      functionName: "anchor",
      args: [owner.evm, contentHash, value],
    },
    Action.anchor(contentHash, value),
  );
  return txHash;
}
