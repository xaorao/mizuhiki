/**
 * The move to the current contracts (a deadline in every signed action), for one database. Run once, with the
 * backend stopped, after `deploy:v2 --cutover`:
 *
 *   DATABASE_URL=postgres://... pnpm --filter @mizuhiki/testnet cutover:v2
 *   pnpm --filter @mizuhiki/testnet cutover:v2 --names-only    (only claim the names again; clears nothing)
 *   DATABASE_URL=… pnpm --filter @mizuhiki/testnet cutover:v2 --names-only --align-cards
 *                                                               (put each published card's hash on the registry)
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
import type { Hex } from "viem";
import { cards, makeDb } from "@mizuhiki/db";
import { CONTRACTS, cardHashHex, registerName, resolveOnChain, resolveOwner, setCardOnChain } from "@mizuhiki/chain";
import { cardHash, type RecipientCard } from "@mizuhiki/core";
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

// The card each account publishes (the one visitors receive) is the one whose hash goes on the registry. It is read
// from this database's cards table, checked against the account's keys on chain, and used for the claim; an account
// with no stored card uses the card its keys make.
async function storedCards(): Promise<Map<string, RecipientCard>> {
  const m = new Map<string, RecipientCard>();
  if (!url) return m;
  const { sql: client, db } = makeDb(url);
  for (const row of await db.select({ address: cards.address, card: cards.card }).from(cards))
    m.set(row.address, row.card as RecipientCard);
  await client.end();
  return m;
}
const stored = await storedCards();
async function cardFor(p: ReadyPersona): Promise<Hex> {
  const card = stored.get(p.address);
  if (!card) return cardHashHex(cardHash(p.card));
  await resolveOwner(p.address, card, { oneNode: "never" }); // refuses a card the account's keys did not sign
  return cardHashHex(cardHash(card));
}

// Funds and keys one persona at a time (they come from the one dev wallet), then every name at once: each is
// reserved and claimed from its own account, so the two-minute reservations run side by side. With --align-cards,
// a name already claimed gets the stored card's hash if the registry holds another.
const align = process.argv.includes("--align-cards");
// Without the database there is no published card to align to: a fresh card's hash would replace the published one.
if (align && !url) throw new Error("--align-cards needs DATABASE_URL: the published cards are read from it");
const named = namedPersonas();
const ready: ReadyPersona[] = [];
for (const { label } of named) ready.push(await ensurePersona(label));
await Promise.all(
  named.map(async ({ label, name }, i) => {
    const p = ready[i];
    if (!p) return;
    try {
      const want = await cardFor(p);
      const { owner, cardHash: onChain } = await resolveOnChain(name);
      if (!owner) await registerName(p, name, want);
      else if (owner.toLowerCase() !== p.evm.toLowerCase()) throw new Error("held by another account");
      else if (align && onChain.toLowerCase() !== want.toLowerCase()) await setCardOnChain(p, want);
      const now = await resolveOnChain(name);
      const cardOk = now.cardHash.toLowerCase() === want.toLowerCase();
      console.log(
        `@${name} (${label}): ${now.owner ?? "MISSING"}, card ${cardOk ? "is the published one" : "DIFFERS from the published one"}`,
      );
    } catch (e) {
      console.log(`@${name} (${label}) could not be claimed again: ${(e as Error).message.slice(0, 200)}`);
    }
  }),
);
