/**
 * The shop escrow's keeper (ARCHITECTURE 8s, W7.4). Every few minutes it reads each open escrow entry from the
 * contract on both nodes and, when one is due, asks the relay to settle it:
 *  - delivered and past any guaranteed-refund window: `release`, which pays the seller;
 *  - still undelivered after `deliverBy`: `refundUndelivered`, which gives the buyer everything back.
 * Both calls need nobody's key and can pay only the party the entry names, so the keeper uses the relay as any client
 * does, without a session (relay.ts ANONYMOUS_CALLS). The contract decides; the keeper only saves people waiting.
 */
import { encodeFunctionData, type Hex } from "viem";
import {
  CONTRACTS,
  escrowDepositAddress,
  escrowDepositAddressesAbi,
  escrowTermsFromJson,
  shopEscrowAbi,
  type EscrowTerms,
} from "@mizuhiki/chain";
import { openDeposits, refreshDeposit, watchDepositAddresses, type EscrowDepositRow } from "@mizuhiki/indexer";
import type { Db } from "@mizuhiki/db";

export interface KeeperLog {
  info: (o: object, msg: string) => void;
  warn: (o: object, msg: string) => void;
}

/** What is due for one entry now, if anything. */
export function dueAction(row: EscrowDepositRow, nowSeconds: bigint): "release" | "refundUndelivered" | "open" | null {
  // Paid to its one-time deposit address (W8.1): opening it makes the deposit (or returns the money to the buyer).
  if (row.status === "pending" && row.via === "address") return "open";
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
  // Payments that reached an announced one-time address are stored first, and opened in this same pass (W8.1).
  const watched = await watchDepositAddresses(db).catch((e: unknown) => {
    log.warn({ err: e }, "deposit addresses not watched");
    return { stored: 0, strays: [] };
  });
  // Money that reached an address after it was opened goes back to the buyer: opening it again returns it.
  for (const terms of relayUrl ? watched.strays : []) {
    const res = await relayOpen(relayUrl ?? "", keeperToken, terms);
    log.info(
      { address: escrowDepositAddress(terms), status: res?.status },
      "late payment at a deposit address returned",
    );
  }
  const rows = [...(await openDeposits(db, 0, ["pending"])), ...(await openDeposits(db, 2 * 60_000))];
  const seen = new Set<string>();
  for (const stale of rows) {
    if (seen.has(stale.txHash)) continue;
    seen.add(stale.txHash);
    const row = await refreshDeposit(db, stale);
    const action = dueAction(row, BigInt(Math.floor(Date.now() / 1000)));
    if (!action || !relayUrl) continue;
    const res = await relayDue(relayUrl, keeperToken, row, action);
    const body = (await res?.json().catch(() => ({}))) as { txHash?: string; error?: { code?: string } } | undefined;
    if (res?.ok && body?.txHash) {
      settled++;
      log.info({ entry: row.entryId, action, tx: body.txHash }, "escrow entry settled");
    } else
      log.warn({ entry: row.entryId, action, status: res?.status, code: body?.error?.code }, "escrow settle refused");
  }
  return settled;
}

/** Send one due call through this API's relay, as its keeper. */
export async function relayDue(
  relayUrl: string,
  keeperToken: string,
  row: EscrowDepositRow,
  action: "release" | "refundUndelivered" | "open",
): Promise<Response | null> {
  if (action === "open") return relayOpen(relayUrl, keeperToken, escrowTermsFromJson(row.terms));
  return post(relayUrl, keeperToken, {
    to: CONTRACTS.shopEscrow,
    data: encodeFunctionData({ abi: shopEscrowAbi, functionName: action, args: [row.entryId as Hex] }),
  });
}

/** Open a one-time deposit address through this API's relay (W8.1): deposit what arrived, or return it. */
export function relayOpen(relayUrl: string, keeperToken: string, terms: EscrowTerms): Promise<Response | null> {
  return post(relayUrl, keeperToken, {
    to: CONTRACTS.escrowAddresses,
    data: encodeFunctionData({ abi: escrowDepositAddressesAbi, functionName: "open", args: [terms] }),
  });
}

function post(relayUrl: string, keeperToken: string, call: { to: string; data: Hex }): Promise<Response | null> {
  return fetch(relayUrl, {
    method: "POST",
    headers: { "content-type": "application/json", "x-mzk-keeper": keeperToken },
    body: JSON.stringify(call),
    signal: AbortSignal.timeout(90_000),
  }).catch(() => null);
}
