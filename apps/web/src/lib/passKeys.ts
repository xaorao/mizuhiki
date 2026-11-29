/**
 * Pass keys a sender also seals to (spec 5.12, ARCHITECTURE 8c). They come only
 * from the recipient's own signed page, checked here against their key on
 * QoreChain, so the server cannot add a reader. Anything that fails returns no
 * extra readers: the owner's device catches those items up with "Bring up to date".
 */
import { passReaders, verifyRecord, type Manifest, type PeriodKind, type Signed } from "@mizuhiki/core";
import { pageFloor, pqKeyOnChain } from "@mizuhiki/chain";
import type { SealRecipient } from "@qorechain/qoreseal";
import { api } from "@/lib/api";

const cache = new Map<string, { at: number; m: Promise<Manifest | null> }>();
const TTL = 60_000;

/** Our server sent an older copy of a page than the owner last recorded on QoreChain (pagefloor.ts). */
export class StalePage extends Error {
  constructor() {
    super(
      "Mizuhiki's server sent an older copy of this page than the one its owner last recorded on QoreChain, so nothing was sent. Try again in a minute.",
    );
    this.name = "StalePage";
  }
}

async function signedManifest(address: string): Promise<Manifest | null> {
  const { name } = await api.get<{ name: string | null }>(`/names/of/${address}`);
  if (!name) return null;
  const r = await api.get<{ record: Signed<Manifest> }>(`/pages/${encodeURIComponent(name)}`);
  if (r.record.signer !== address || r.record.body.address !== address) return null;
  const pq = await pqKeyOnChain(address);
  if (!pq.registered || !pq.publicKey || !pq.possessionProven) return null;
  const m = verifyRecord(r.record, { kind: "manifest", signer: address, pqPublicKey: pq.publicKey });
  // An older signed page could still name a pass the owner has revoked: never seal by one below the owner's floor.
  if (m.version < (await pageFloor(address)).version) throw new StalePage();
  return m;
}

export async function passRecipients(
  address: string,
  kind: PeriodKind,
  at: Date = new Date(),
): Promise<SealRecipient[]> {
  const readers = await pageReaders(address, kind, at);
  if (readers.stale) {
    // The page kept here fell below a floor recorded since (a pass was revoked a moment ago): fetch it again.
    cache.delete(address);
    const again = await pageReaders(address, kind, at);
    if (again.stale) throw new StalePage();
    return again.list;
  }
  return readers.list;
}

/** The pass readers on the kept page, and whether that page is below the owner's floor now (checked every time). */
async function pageReaders(
  address: string,
  kind: PeriodKind,
  at: Date,
): Promise<{ list: SealRecipient[]; stale: boolean }> {
  let hit = cache.get(address);
  if (!hit || Date.now() - hit.at > TTL) {
    // A page that cannot be read leaves out pass readers (the owner still gets the item); a stale page refuses.
    hit = {
      at: Date.now(),
      m: signedManifest(address).catch((e: unknown) => {
        if (e instanceof StalePage) throw e;
        return null;
      }),
    };
    cache.set(address, hit);
  }
  const m = await hit.m.catch((e: unknown) => {
    cache.delete(address);
    throw e;
  });
  if (!m) return { list: [], stale: false };
  return { list: passReaders(m, kind, at), stale: m.version < (await pageFloor(address)).version };
}

/** After the owner changes their passes, their own next seal must see the new list. */
export function forgetPassKeys(address: string): void {
  cache.delete(address);
}
