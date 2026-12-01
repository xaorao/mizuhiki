/**
 * The check a sender makes on a page before anything can be sent from it (spec 5.4): the page names the account our
 * server says owns it, QoreChain says that account owns the name, and the page's ML-DSA-87 signature checks against
 * the key QoreChain has registered for that account. One function, used by the public page in the app, by /judge,
 * and by everything that sends from outside the app.
 */
import { assertOwnsName, pqKeyOnChain, type PqKey } from "@mizuhiki/chain";
import { verifyRecord, type Manifest, type Signed } from "@mizuhiki/core";

/** What the check asks of QoreChain; the real reads by default. Tests give it fixed answers. */
export interface PageChainReads {
  /** Throws unless QoreChain says `name` belongs to `owner`. */
  assertOwnsName(name: string, owner: string): Promise<void>;
  /** The ML-DSA-87 key registered for `owner`. */
  pqKey(owner: string): Promise<PqKey>;
}

export const CHAIN_READS: PageChainReads = { assertOwnsName, pqKey: pqKeyOnChain };

/** What our server sent for a page: the signed page and which account it says owns the name. */
export interface ServedPage {
  record: Signed<Manifest>;
  registry: { owner: string; cardHash: string };
}

/**
 * Returns the verified page. Throws, with the words the visitor is shown, when anything does not match. A chain that
 * cannot be reached throws the chain's own error (`isUnreachable`, `isNodesDisagree`), which is not a mismatch.
 */
export async function verifyPage(
  name: string,
  served: ServedPage,
  reads: PageChainReads = CHAIN_READS,
): Promise<Manifest> {
  const { record, registry } = served;
  const m = record.body;
  if (m.name !== name) throw new Error("This page is for a different name.");
  if (record.signer !== registry.owner || m.address !== registry.owner)
    throw new Error("This page is not signed by the account that owns the name.");
  // The name's owner comes from QoreChain, not from our server's word for it. The two reads do not depend on each
  // other, so they go out together and share the nodes' answers about the head block; what is reported is the same as
  // if they had run one after the other: a wrong owner first, then the key.
  const [owns, key] = await Promise.allSettled([
    reads.assertOwnsName(name, registry.owner),
    reads.pqKey(registry.owner),
  ]);
  if (owns.status === "rejected") throw owns.reason;
  if (key.status === "rejected") throw key.reason;
  const pq = key.value;
  if (!pq.registered || !pq.publicKey || !pq.possessionProven)
    throw new Error("The owner's signing key is not registered on QoreChain.");
  return verifyRecord(record, { kind: "manifest", signer: registry.owner, pqPublicKey: pq.publicKey });
}
