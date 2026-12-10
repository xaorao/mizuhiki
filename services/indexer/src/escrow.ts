/**
 * Payments into the shop escrow (ARCHITECTURE 8s, W7.4). The indexer finds each deposit transaction by its cross-VM
 * call to the escrow, reads it back on both QoreChain nodes (readDeposit) and stores it with the contract's entry;
 * the API stores one the same way the moment a buyer reports it, and its keeper keeps each entry's status current.
 * Whether a deposit pays a given order (its terms honouring that order's signed product records) is decided where
 * the order is known, not here.
 */
import { and, eq, gt, inArray, isNotNull, isNull, lt, or } from "drizzle-orm";
import { parseMemo } from "@mizuhiki/core";
import {
  CONTRACTS,
  qorOf,
  readDeposit,
  escrowOrderRef,
  readEscrowEntry,
  searchTxs,
  tokenOfEscrow,
  balanceOf,
  DENOMS,
  depositAddressOpened,
  escrowTermsFromJson,
  type EscrowEntry,
  type EscrowTerms,
} from "@mizuhiki/chain";
import { escrowAddressIntents, escrowDeposits, indexCheckpoints, type Db } from "@mizuhiki/db";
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
export async function storeDeposit(
  db: Db,
  txHash: string,
  viaAddress: readonly EscrowTerms[] = [],
): Promise<EscrowDepositRow | null> {
  const d = await readDeposit(txHash, viaAddress);
  if (!d || d.code !== 0) return null;
  const ref = refOf(d.memo);
  const token = tokenOfEscrow(d.terms.token);
  if (!ref || !token) return null;
  // The memo is only a label anyone can write; the order the contract holds the money for is `orderRef`, inside the
  // entry's id. A deposit whose orderRef is not this order's is not this order's payment (security review of W7.4).
  if (d.terms.orderRef.toLowerCase() !== escrowOrderRef(ref).toLowerCase()) return null;
  const entry = await readEscrowEntry(d.id);
  // No entry: not a deposit, unless the money was sent to the terms' deposit address and is waiting to be opened.
  if (entry.status === "none" && d.via !== "address") return null;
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
    via: d.via,
    ...stamp(entry),
    ...(await waiting(entry, d.via, d.terms)),
  };
  const [out] = await db
    .insert(escrowDeposits)
    .values(row)
    .onConflictDoUpdate({
      target: escrowDeposits.txHash,
      set: { ...stamp(entry), ...(await waiting(entry, d.via, d.terms)) },
    })
    .returning();
  return out ?? null;
}

/**
 * A deposit-address payment with no escrow entry yet (W8.1): "pending" until its address is opened, then "returned"
 * (the address sent it back to the buyer), so the keeper never opens it twice.
 */
async function waiting(entry: EscrowEntry, via: string, terms: EscrowTerms): Promise<{ status?: string }> {
  if (entry.status !== "none" || via !== "address") return {};
  return { status: (await depositAddressOpened(terms)) ? "returned" : "pending" };
}

/** Read an entry's status from the contract (both nodes) and store it. */
export async function refreshDeposit(db: Db, row: EscrowDepositRow): Promise<EscrowDepositRow> {
  const entry = await readEscrowEntry(row.entryId as `0x${string}`);
  const still = await waiting(entry, row.via, escrowTermsFromJson(row.terms));
  const [out] = await db
    .update(escrowDeposits)
    .set({ ...stamp(entry), ...still })
    .where(eq(escrowDeposits.txHash, row.txHash))
    .returning();
  return out ?? row;
}

/** Deposits whose status can still change, not checked for `olderThanMs`. */
export function openDeposits(
  db: Db,
  olderThanMs: number,
  statuses: readonly string[] = ["held", "delivered", "pending"],
): Promise<EscrowDepositRow[]> {
  return db
    .select()
    .from(escrowDeposits)
    .where(
      and(
        inArray(escrowDeposits.status, [...statuses]),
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

/**
 * Watch the one-time deposit addresses checkouts announced (W8.1), for 14 days: every payment that reached one is
 * stored (checked on chain against the address its terms fix, storeDeposit), so the keeper opens it even if the
 * buyer's page never reported it. Unopened addresses are read every minute, opened ones hourly: anything found at an
 * opened address arrived late, and is returned in `strays` for the keeper to send back (opening again returns it).
 */
export async function watchDepositAddresses(
  db: Db,
  olderThanMs = 60_000,
): Promise<{ stored: number; strays: EscrowTerms[] }> {
  const now = Date.now();
  const due = await db
    .select()
    .from(escrowAddressIntents)
    .where(
      and(
        gt(escrowAddressIntents.createdAt, new Date(now - 14 * 86_400_000)),
        or(
          and(isNull(escrowAddressIntents.settledAt), lt(escrowAddressIntents.checkedAt, new Date(now - olderThanMs))),
          and(
            isNotNull(escrowAddressIntents.settledAt),
            lt(escrowAddressIntents.checkedAt, new Date(now - Math.max(olderThanMs, 60 * 60_000))),
          ),
        ),
      ),
    )
    .limit(100);
  let stored = 0;
  const strays: EscrowTerms[] = [];
  for (const intent of due) {
    const terms = escrowTermsFromJson(intent.terms);
    const opened = await depositAddressOpened(terms);
    const { txs } = await searchTxs(`transfer.recipient='${intent.address}'`, { limit: 20, orderBy: "ORDER_BY_ASC" });
    for (const t of txs) if ((await storeDeposit(db, t.txhash, [terms]).catch(() => null)) !== null) stored++;
    if (opened && (await balanceOf(intent.address, DENOMS.QOR.denom)) > 0n) strays.push(terms);
    await db
      .update(escrowAddressIntents)
      .set({ checkedAt: new Date(), ...(opened && !intent.settledAt ? { settledAt: new Date() } : {}) })
      .where(eq(escrowAddressIntents.entryId, intent.entryId));
  }
  return { stored, strays };
}
