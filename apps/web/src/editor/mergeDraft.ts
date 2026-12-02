/**
 * Two devices edit the same page draft. Each saves the whole sealed draft, so the one that saves second would silently
 * overwrite the first's work. The server refuses that save (the draft changed since this device last read it), and
 * this module decides what to do: take both devices' changes when they do not touch the same thing, and name the
 * things they both changed when they do, so a person decides and nothing is lost without being said.
 *
 * It is a three-way merge: `base` is the draft this device last read or saved (what both sides started from), `mine`
 * is this device's draft now, and `theirs` is what the other device saved.
 */
import { canonicalJson, type Block, type Manifest } from "@mizuhiki/core";
import type { Draft } from "./state";

export interface MergeResult {
  /** Both sides' changes, when there is nothing both changed; otherwise this device's draft with what merged cleanly. */
  merged: Draft;
  /** What both devices changed (or one changed and the other removed), in words. Empty when the merge is clean. */
  conflicts: string[];
}

const same = (a: unknown, b: unknown): boolean => canonicalJson(a) === canonicalJson(b);

/** How a block reads to the person: its title, else its kind. */
const nameOf = (b: Block): string => (b.title.trim() ? `“${b.title.trim().slice(0, 40)}”` : `a ${b.type} block`);

/** The block lists of three drafts, merged by block id. */
function mergeBlocks(base: Block[], mine: Block[], theirs: Block[], conflicts: string[]): Block[] {
  const inBase = new Map(base.map((b) => [b.id, b]));
  const inMine = new Map(mine.map((b) => [b.id, b]));
  const inTheirs = new Map(theirs.map((b) => [b.id, b]));
  const out: Block[] = [];
  const taken = new Set<string>();

  // This device's order leads. Each of its blocks is kept, replaced by the other device's edit, or dropped when the
  // other device removed it and this one did not touch it.
  for (const m of mine) {
    const b = inBase.get(m.id);
    const t = inTheirs.get(m.id);
    if (!b) {
      // Added here.
      out.push(m);
    } else if (!t) {
      // The other device removed it: that stands unless this device changed it meanwhile.
      if (same(m, b)) continue;
      conflicts.push(`${nameOf(m)} was changed here and removed on your other device`);
      out.push(m);
    } else if (same(m, b)) out.push(t);
    else if (same(t, b) || same(m, t)) out.push(m);
    else {
      conflicts.push(`${nameOf(m)} was changed on both devices`);
      out.push(m);
    }
    taken.add(m.id);
  }

  // What the other device added, and what it changed that this device removed.
  let previous: string | null = null;
  for (const t of theirs) {
    if (!taken.has(t.id)) {
      const b = inBase.get(t.id);
      if (!b) {
        // Added there: placed after the block it follows there, if that block is in the result, else at the end.
        const at = previous === null ? 0 : out.findIndex((x) => x.id === previous) + 1;
        if (previous !== null && at === 0) out.push(t);
        else out.splice(at, 0, t);
      } else if (!inMine.has(t.id) && !same(t, b)) {
        conflicts.push(`${nameOf(t)} was removed here and changed on your other device`);
        out.push(t);
      }
      // Removed here and untouched there: stays removed.
    }
    previous = t.id;
  }
  return out;
}

export function mergeDrafts(base: Draft, mine: Draft, theirs: Draft): MergeResult {
  const conflicts: string[] = [];
  const blocks = mergeBlocks(base.manifest.blocks, mine.manifest.blocks, theirs.manifest.blocks, conflicts);

  // The page's own fields (name, bio, theme, socials...): a side that changed one wins it; both changing one is a conflict.
  const SKIP = new Set(["blocks", "version", "updatedAt", "periodKeys"]);
  const manifest: Record<string, unknown> = { ...mine.manifest };
  const keys = new Set([...Object.keys(base.manifest), ...Object.keys(mine.manifest), ...Object.keys(theirs.manifest)]);
  for (const k of keys) {
    if (SKIP.has(k)) continue;
    const b = (base.manifest as Record<string, unknown>)[k];
    const m = (mine.manifest as Record<string, unknown>)[k];
    const t = (theirs.manifest as Record<string, unknown>)[k];
    if (same(m, b)) manifest[k] = t;
    else if (same(t, b) || same(m, t)) manifest[k] = m;
    else {
      conflicts.push(`The page's ${k === "displayName" ? "name" : k} was changed on both devices`);
      manifest[k] = m;
    }
  }
  manifest.blocks = blocks;
  manifest.version = Math.max(mine.manifest.version, theirs.manifest.version);
  manifest.updatedAt =
    mine.manifest.updatedAt > theirs.manifest.updatedAt ? mine.manifest.updatedAt : theirs.manifest.updatedAt;
  manifest.periodKeys = theirs.manifest.periodKeys;

  // Setup placeholders: what either side still has, once. Setup progress: what either side did.
  const pending = same(mine.pending, base.pending)
    ? theirs.pending
    : same(theirs.pending, base.pending)
      ? mine.pending
      : [...mine.pending, ...theirs.pending.filter((p) => !mine.pending.some((q) => q.key === p.key))];
  const union = <T>(a: T[], b: T[]) => [...a, ...b.filter((x) => !a.includes(x))];
  const checklist = {
    done: union(mine.checklist.done, theirs.checklist.done),
    skipped: union(mine.checklist.skipped, theirs.checklist.skipped),
  };

  return {
    merged: { ...mine, manifest: manifest as unknown as Manifest, pending, checklist },
    conflicts,
  };
}
