/**
 * The oldest version of an owner's page a sender may still seal by (ARCHITECTURE 8k).
 *
 * A page (its signed manifest) lists who else may read what is sent there: the keys of the owner's active passes and
 * of the offline reader. A server that served an older signed page would make senders also seal to a reader the owner
 * has since removed. So when the owner removes one, their device writes a note on QoreChain (notes.ts, scope
 * "page-floor") holding the version of the page published without it; senders refuse a page older than the highest.
 */
import { hexToBigInt, toHex, type Hex } from "viem";
import { addNote, readNotes, type Note } from "./notes";
import type { ReadOpts } from "./nodes";
import type { Owner } from "./submit";

export const PAGE_FLOOR_SCOPE = "page-floor";

const highest = (notes: Note[]): number => notes.reduce((m, x) => Math.max(m, Number(hexToBigInt(x.value))), 0);

/** The owner's floor: the highest page version recorded, and how many notes there are. 0 when none. */
export async function pageFloor(owner: string, opts: ReadOpts = {}): Promise<{ version: number; entries: number }> {
  const notes = await readNotes(owner, PAGE_FLOOR_SCOPE, opts);
  return { version: highest(notes), entries: notes.length };
}

/** Record a new floor after the owner published page `version` without a removed reader. Nothing is sent if it holds. */
export async function raisePageFloor(owner: Owner, version: number): Promise<Hex | null> {
  if (version <= (await pageFloor(owner.evm)).version) return null;
  return addNote(owner, PAGE_FLOOR_SCOPE, toHex(BigInt(version), { size: 32 }));
}
