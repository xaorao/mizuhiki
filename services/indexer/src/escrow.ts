/**
 * Payments into the shop escrow (ARCHITECTURE 8s, W7.4). The indexer finds each deposit transaction by its cross-VM
 * call to the escrow, reads it back on both QoreChain nodes (readDeposit) and stores it with the contract's entry;
 * the API stores one the same way the moment a buyer reports it, and its keeper keeps each entry's status current.
 * Whether a deposit pays a given order (its terms honouring that order's signed product records) is decided where
 * the order is known, not here.
 */
import { and, eq, inArray, lt } from "drizzle-orm";
import { parseMemo } from "@mizuhiki/core";
import {
  CONTRACTS,
  qorOf,
  readDeposit,
  escrowOrderRef,
  readEscrowEntry,
  searchTxs,
  tokenOfEscrow,
  type EscrowEntry,
} from "@mizuhiki/chain";
import { escrowDeposits, indexCheckpoints, type Db } from "@mizuhiki/db";
import { getAddress } from "viem";

export type EscrowDepositRow = typeof escrowDeposits.$inferSelect;

/** The order reference a deposit's memo names: `mzk:ord:<ref>` (or a commission's `<ref>-2`). */
function refOf(memo: string): string | null {
  const m = parseMemo(memo);
  return m && m.kind === "ord" ? m.ref : null;
}

const stamp = (e: EscrowEntry) => ({
  status: e.status,
  held: e.held.toString(),
  deliverBy: e.deliverBy,
  refundUntil: e.refundUntil,
  checkedAt: new Date(),
});

/**
 * Read a transaction on both nodes and, if it is a successful payment into the escrow naming an order, store it with
 * its entry. Returns the row, or null when the transaction is not one.
 */
export async function storeDeposit(db: Db, txHash: string): Promise<EscrowDepositRow | null> {
  const d = await readDeposit(txHash);
  if (!d || d.code !== 0) return null;
  const ref = refOf(d.memo);
  const token = tokenOfEscrow(d.terms.token);
  if (!ref || !token) return null;
  // The memo is only a label anyone can write; the order the contract holds the money for is `orderRef`, inside the
  // entry's id. A deposit whose orderRef is not this order's is not this order's payment (security review of W7.4).
  if (d.terms.orderRef.toLowerCase() !== escrowOrderRef(ref).toLowerCase()) return null;
  const entry = await readEscrowEntry(d.id);
  if (entry.status === "none") return null;
  const terms = {
    orderRef: d.terms.orderRef,
    seller: getAddress(d.terms.seller),
    deliverer: getAddress(d.terms.deliverer),
    token: getAddress(d.terms.token),
    amount: d.terms.amount.toString(),
    deliverBy: d.terms.deliverBy.toString(),
    refundSeconds: d.terms.refundSeconds.toString(),
    refundTo: getAddress(d.terms.refundTo),
    buyerSecretHash: d.terms.buyerSecretHash,
    salt: d.terms.salt,
  };
  const row = {
    txHash: d.txHash,
    ref,
    entryId: d.id.toLowerCase(),
    seller: qorOf(d.terms.seller),
    payer: d.payer,
    token,
    amount: d.terms.amount.toString(),
    terms,
    height: d.height,
    time: d.time,
    ...stamp(entry),
  };
  const [out] = await db
    .insert(escrowDeposits)
    .values(row)
    .onConflictDoUpdate({ target: escrowDeposits.txHash, set: stamp(entry) })
    .returning();
  return out ?? null;
}

/** Read an entry's status from the contract (both nodes) and store it. */
export async function refreshDeposit(db: Db, row: EscrowDepositRow): Promise<EscrowDepositRow> {
  const entry = await readEscrowEntry(row.entryId as `0x${string}`);
  const [out] = await db
    .update(escrowDeposits)
    .set(stamp(entry))
    .where(eq(escrowDeposits.txHash, row.txHash))
    .returning();
  return out ?? row;
}

/** Deposits whose status can still change, not checked for `olderThanMs`. */
export function openDeposits(db: Db, olderThanMs: number): Promise<EscrowDepositRow[]> {
  return db
    .select()
    .from(escrowDeposits)
    .where(
      and(
        inArray(escrowDeposits.status, ["held", "delivered"]),
        lt(escrowDeposits.checkedAt, new Date(Date.now() - olderThanMs)),
      ),
    )
    .limit(200);
}

const STREAM = () => `escrow:${CONTRACTS.shopEscrow.toLowerCase()}`;

/**
 * Find new payments into the escrow: every successful transaction carrying a cross-VM call to it, from the last
 * height seen, both spellings of the address. Returns how many deposits were stored.
 */
export async function indexEscrowDeposits(db: Db): Promise<number> {
  const [cp] = await db.select().from(indexCheckpoints).where(eq(indexCheckpoints.stream, STREAM()));
  const from = BigInt(cp?.position ?? CONTRACTS.w7Block.toString());
  let top = from;
  let n = 0;
  const forms = [...new Set([CONTRACTS.shopEscrow.toLowerCase(), getAddress(CONTRACTS.shopEscrow)])];
  for (const form of forms) {
    for (let page = 1; ; page++) {
      const { txs, total } = await searchTxs(
        `crossvm_request.target_contract='${form}' AND tx.height>=${from.toString()}`,
        { page, limit: 50, orderBy: "ORDER_BY_ASC" },
      );
      for (const t of txs) {
        const h = BigInt(t.height);
        if (h > top) top = h;
        if (t.code !== 0) continue;
        const [known] = await db.select().from(escrowDeposits).where(eq(escrowDeposits.txHash, t.txhash));
        if (known) continue;
        if (await storeDeposit(db, t.txhash)) n++;
      }
      if (page * 50 >= total || txs.length === 0) break;
    }
  }
  await db
    .insert(indexCheckpoints)
    .values({ stream: STREAM(), position: top.toString() })
    .onConflictDoUpdate({ target: indexCheckpoints.stream, set: { position: top.toString(), updatedAt: new Date() } });
  return n;
}
