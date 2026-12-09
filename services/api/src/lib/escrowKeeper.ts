/**
 * The shop escrow's keeper (ARCHITECTURE 8s, W7.4). Every few minutes it reads each open escrow entry from the
 * contract on both nodes and, when one is due, asks the relay to settle it:
 *  - delivered and past any guaranteed-refund window: `release`, which pays the seller;
 *  - still undelivered after `deliverBy`: `refundUndelivered`, which gives the buyer everything back.
 * Both calls need nobody's key and can pay only the party the entry names, so the keeper uses the relay as any client
 * does, without a session (relay.ts ANONYMOUS_CALLS). The contract decides; the keeper only saves people waiting.
 */
import { encodeFunctionData, type Hex } from "viem";
import { CONTRACTS, shopEscrowAbi } from "@mizuhiki/chain";
import { openDeposits, refreshDeposit, type EscrowDepositRow } from "@mizuhiki/indexer";
import type { Db } from "@mizuhiki/db";

export interface KeeperLog {
  info: (o: object, msg: string) => void;
  warn: (o: object, msg: string) => void;
}

/** What is due for one entry now, if anything. */
export function dueAction(row: EscrowDepositRow, nowSeconds: bigint): "release" | "refundUndelivered" | null {
  if (row.status === "delivered" && (row.refundUntil === 0n || nowSeconds > row.refundUntil)) return "release";
  if (row.status === "held" && nowSeconds > row.deliverBy) return "refundUndelivered";
  return null;
}

/** One pass: refresh the open entries not read for a while, and settle the ones that are due. */
export async function keepEscrow(
  db: Db,
  relayUrl: string | null,
  keeperToken: string,
  log: KeeperLog,
): Promise<number> {
  let settled = 0;
  for (const stale of await openDeposits(db, 2 * 60_000)) {
    const row = await refreshDeposit(db, stale);
    const action = dueAction(row, BigInt(Math.floor(Date.now() / 1000)));
    if (!action || !relayUrl) continue;
    const data = encodeFunctionData({ abi: shopEscrowAbi, functionName: action, args: [row.entryId as Hex] });
    const res = await fetch(relayUrl, {
      method: "POST",
      headers: { "content-type": "application/json", "x-mzk-keeper": keeperToken },
      body: JSON.stringify({ to: CONTRACTS.shopEscrow, data }),
      signal: AbortSignal.timeout(90_000),
    }).catch(() => null);
    const body = (await res?.json().catch(() => ({}))) as { txHash?: string; error?: { code?: string } } | undefined;
    if (res?.ok && body?.txHash) {
      settled++;
      log.info({ entry: row.entryId, action, tx: body.txHash }, "escrow entry settled");
    } else
      log.warn({ entry: row.entryId, action, status: res?.status, code: body?.error?.code }, "escrow settle refused");
  }
  return settled;
}
