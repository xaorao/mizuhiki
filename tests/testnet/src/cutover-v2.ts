/**
 * The move to the current contracts (a deadline in every signed action), for one database. Run once, with the
 * backend stopped, after `deploy:v2 --cutover`:
 *
 *   DATABASE_URL=postgres://... pnpm --filter @mizuhiki/testnet cutover:v2
 *   pnpm --filter @mizuhiki/testnet cutover:v2 --names-only    (only claim the names again; touches no database)
 *
 * What the first release's contracts held (names, rooms, capsules) was test data and is made again on the new ones;
 * the rows this database keeps about it would point at contracts the app no longer reads, so they go:
 *   - names (the indexer rebuilds them from the new registry's events),
 *   - rooms with their members, epochs, batches, history, invites and join requests,
 *   - capsules with their guardians and releases,
 *   - the chain events and index position recorded for the old contracts.
 * Everything else stays: accounts, cards, pages (keyed by address; their names are claimed again below), payments,
 * products, passes, forms, invoices, recovery settings, blobs. Proof anchors and notes made on the old AnchorBook stay
 * readable from the chain itself (CONTRACTS.v1).
 *
 * Then every stored test and demo persona that had a name claims it again on the new registry, for the same account.
 */
import { sql } from "drizzle-orm";
import { makeDb } from "@mizuhiki/db";
import { CONTRACTS, cardHashHex, registerName, resolveOnChain } from "@mizuhiki/chain";
import { cardHash } from "@mizuhiki/core";
import { ensurePersona, namedPersonas, type ReadyPersona } from "./personas";

if (CONTRACTS.version !== 2) throw new Error("the deployment record is not the current release; run deploy:v2 first");
const namesOnly = process.argv.includes("--names-only");
const url = process.env.DATABASE_URL;
if (!url && !namesOnly) throw new Error("set DATABASE_URL to the database to move");
const old = [CONTRACTS.v1.registry, CONTRACTS.v1.vault, CONTRACTS.v1.anchorBook].map((a) => a.toLowerCase());

if (!namesOnly && url) {
  const { sql: client, db } = makeDb(url);
  const counts: Record<string, number> = {};
  await db.transaction(async (tx) => {
    const wipe = async (table: string, where = "") => {
      const r = await tx.execute(sql.raw(`delete from ${table} ${where}`));
      counts[table] = r.count;
    };
    for (const t of ["room_requests", "room_invites", "room_history", "room_batches", "room_epochs", "room_members"])
      await wipe(t);
    await wipe("rooms");
    for (const t of ["capsule_releases", "capsule_guardians"]) await wipe(t);
    await wipe("capsules");
    await wipe("names");
    await wipe("chain_events", `where lower(contract) in (${old.map((a) => `'${a}'`).join(", ")})`);
    await wipe(
      "index_checkpoints",
      `where stream like 'logs:%' and stream not like '%${CONTRACTS.registry.toLowerCase()}%'`,
    );
  });
  console.log("cleared:", counts);
  await client.end();
}

// Funds and keys one persona at a time (they come from the one dev wallet), then every name at once: each is
// reserved and claimed from its own account, so the two-minute reservations run side by side.
const named = namedPersonas();
const ready: ReadyPersona[] = [];
for (const { label } of named) ready.push(await ensurePersona(label));
await Promise.all(
  named.map(async ({ label, name }, i) => {
    const p = ready[i];
    if (!p) return;
    try {
      const { owner } = await resolveOnChain(name);
      if (!owner) await registerName(p, name, cardHashHex(cardHash(p.card)));
      else if (owner.toLowerCase() !== p.evm.toLowerCase()) throw new Error("held by another account");
      const now = (await resolveOnChain(name)).owner;
      console.log(`@${name} (${label}) is claimed again: ${now ?? "MISSING"}`);
    } catch (e) {
      console.log(`@${name} (${label}) could not be claimed again: ${(e as Error).message.slice(0, 200)}`);
    }
  }),
);
