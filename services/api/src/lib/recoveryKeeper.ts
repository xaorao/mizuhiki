/**
 * The spare key's keeper (ARCHITECTURE 8s, W7.5). For every recovery request with an attempt on RecoveryVault, it
 * reads the attempt on both nodes and:
 *  - records the release once the 48-hour wait has passed with no veto (`finalize`, which the contract checks and
 *    which needs nobody's key, so it goes through this API's relay without a session);
 *  - once released, tells each contact holding a piece (their dashboards and, if they turned it on, a push), so their
 *    device hands the piece over to the new device: only the contacts' devices ever can.
 * The contract decides; the keeper only saves people waiting.
 */
import { and, asc, eq, gt, inArray, isNotNull, sql } from "drizzle-orm";
import { encodeFunctionData, type Hex } from "viem";
import { CONTRACTS, publicClient, readAttempt, recoveryVaultAbi, type AttemptOnChain } from "@mizuhiki/chain";
import { recoveryContacts, recoveryRequests, type Db } from "@mizuhiki/db";
import type { PushSender } from "./push";
import type { KeeperLog } from "./escrowKeeper";

/** What the keeper does for an attempt as both nodes read it: record its release, tell its contacts, or nothing. */
export function recoveryDue(
  a: Pick<AttemptOnChain, "status" | "releasesAt" | "time">,
  alreadyTold: boolean,
): "finalize" | "tell" | null {
  if (a.status === "waiting" && a.releasesAt > 0n && a.time >= a.releasesAt) return "finalize";
  if (a.status === "released" && !alreadyTold) return "tell";
  return null;
}

/** Released attempts whose contacts were already told, so they are told once per process, not every pass. */
const told = new Set<string>();

/**
 * A post-quantum outage, recorded on RecoveryVault so an owner gets its day of grace to veto (the contract refuses
 * the note with PqcAnswering while the precompiles answer, so asking costs one read).
 */
async function noteOutageIfAny(relayUrl: string | null, keeperToken: string, log: KeeperLog): Promise<void> {
  if (!relayUrl) return;
  const data = encodeFunctionData({ abi: recoveryVaultAbi, functionName: "noteOutage" });
  try {
    await publicClient().call({ to: CONTRACTS.recoveryVault, data, gas: 2_000_000n });
  } catch {
    return; // refused: the precompiles answer (or the chain could not be read); nothing to record
  }
  const res = await fetch(relayUrl, {
    method: "POST",
    headers: { "content-type": "application/json", "x-mzk-keeper": keeperToken },
    body: JSON.stringify({ to: CONTRACTS.recoveryVault, data }),
    signal: AbortSignal.timeout(90_000),
  }).catch(() => null);
  log.warn({ status: res?.status }, "post-quantum outage seen: noted on RecoveryVault");
}

export async function keepRecovery(
  db: Db,
  relayUrl: string | null,
  keeperToken: string,
  push: PushSender | null,
  log: KeeperLog,
): Promise<void> {
  await noteOutageIfAny(relayUrl, keeperToken, log);
  const rows = await db
    .select()
    .from(recoveryRequests)
    .where(
      and(
        isNotNull(recoveryRequests.attemptId),
        inArray(recoveryRequests.status, ["open", "waiting"]),
        gt(recoveryRequests.expiresAt, new Date()),
      ),
    )
    // Oldest first, so a burst of new attempts cannot push a due one out of the pass.
    .orderBy(asc(recoveryRequests.createdAt))
    .limit(200);
  for (const r of rows) {
    const id = r.attemptId as Hex;
    const a = await readAttempt(id);
    const due = recoveryDue(a, told.has(id));
    if (due === "finalize" && relayUrl) {
      const data = encodeFunctionData({ abi: recoveryVaultAbi, functionName: "finalize", args: [id] });
      const res = await fetch(relayUrl, {
        method: "POST",
        headers: { "content-type": "application/json", "x-mzk-keeper": keeperToken },
        body: JSON.stringify({ to: CONTRACTS.recoveryVault, data }),
        signal: AbortSignal.timeout(90_000),
      }).catch(() => null);
      if (res?.ok) log.info({ attempt: id }, "recovery release recorded");
      else log.warn({ attempt: id, status: res?.status }, "recovery release not recorded");
      continue;
    }
    if (due === "tell") {
      told.add(id);
      const contacts = await db
        .select({ contact: recoveryContacts.contact })
        .from(recoveryContacts)
        .where(and(eq(recoveryContacts.owner, r.owner), eq(recoveryContacts.pieceVersion, r.version)));
      for (const c of contacts) {
        await db.execute(sql`select pg_notify('mzk_events', ${`recovery:${c.contact}`})`);
        await push?.send(c.contact, "recovery").catch(() => 0);
      }
      await db.execute(sql`select pg_notify('mzk_events', ${`recovery:${r.owner}`})`);
      log.info({ attempt: id, contacts: contacts.length }, "recovery released: contacts told");
    }
  }
}
