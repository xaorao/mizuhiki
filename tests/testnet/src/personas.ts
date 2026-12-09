/**
 * Disposable testnet personas for integration and end-to-end tests. Each has
 * its own phrase (stored only under var/, gitignored, testnet only), is funded
 * from the dev wallet, has both keys registered, and optionally a name and a
 * card on MizuhikiRegistry. Re-used across runs so tests stay cheap.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { signRecipientCard, type RecipientCard } from "@qorechain/qoreseal";
import { cardHash, newPhrase } from "@mizuhiki/core";
import {
  DENOMS,
  NETWORK,
  balanceOf,
  cardHashAt,
  cardHashHex,
  ensureKeys,
  msgSend,
  registerName,
  resolveOnChain,
  sendTx,
  setCardOnChain,
  snapshot,
} from "@mizuhiki/chain";
import { devWallet, persona, type Persona } from "./devwallet";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const FILE = resolve(root, "var/personas.json");

/** A stored persona: its phrase, its name, and the card it published (kept, so its hash stays the one on chain). */
type Entry = { phrase: string; name?: string; card?: RecipientCard };
function load(): Record<string, Entry> {
  return existsSync(FILE) ? (JSON.parse(readFileSync(FILE, "utf8")) as Record<string, Entry>) : {};
}
function save(all: Record<string, Entry>) {
  mkdirSync(dirname(FILE), { recursive: true });
  writeFileSync(FILE, JSON.stringify(all, null, 2), { mode: 0o600 });
}

export interface ReadyPersona extends Persona {
  name?: string;
  card: ReturnType<typeof signRecipientCard>;
}

/** A persona with funds and keys; with `name`, also registered on the registry. */
export async function ensurePersona(
  label: string,
  opts: { name?: string; minQor?: bigint } = {},
): Promise<ReadyPersona> {
  const all = load();
  const entry = all[label] ?? { phrase: newPhrase() };
  all[label] = entry;
  save(all);
  const p = persona(entry.phrase, label);
  const need = (opts.minQor ?? 2n) * 1_000_000n;
  const have = await balanceOf(p.address, DENOMS.QOR.denom);
  if (have < need) {
    const dev = devWallet();
    await sendTx(
      dev,
      [msgSend(dev.address, p.address, DENOMS.QOR.denom, need - have + 1_000_000n)],
      `mzk:test-fund:${label}`,
    );
  }
  await ensureKeys(p, p.seal);
  // A card's signature differs each time it is made, and so does its hash: the persona keeps the one it published, so
  // what senders check against the registry (W7.3) stays the card recorded there.
  const fresh = signRecipientCard({
    chainId: NETWORK.chainId,
    address: p.address,
    keys: p.seal,
    classicalKey: p.classical,
    pqKey: p.pq,
  });
  const kept = entry.card;
  const card =
    kept &&
    kept.address === fresh.address &&
    kept.chainId === fresh.chainId &&
    kept.mlkemKeySha3 === fresh.mlkemKeySha3 &&
    kept.x25519PublicKey === fresh.x25519PublicKey
      ? kept
      : fresh;
  if (card !== kept) {
    entry.card = card;
    save(all);
  }
  const want = cardHash(card).toLowerCase();
  const recorded = await cardHashAt(await snapshot(), p.address);
  if (recorded && recorded !== want) await setCardOnChain(p, cardHashHex(want));
  const out: ReadyPersona = { ...p, card };
  const wanted = opts.name ?? entry.name;
  if (wanted) {
    const onChain = await resolveOnChain(wanted);
    if (!onChain.owner) {
      await registerName(p, wanted, cardHashHex(cardHash(card)));
    } else if (onChain.owner.toLowerCase() !== p.evm.toLowerCase()) {
      throw new Error(`@${wanted} belongs to someone else on testnet`);
    }
    entry.name = wanted;
    save(all);
    out.name = wanted;
  }
  return out;
}

/**
 * A stored persona's account keys, or undefined when this machine holds none under the label. Never creates one,
 * funds one or touches the chain: for a reader that must not have side effects (the live watcher).
 */
export function storedPersona(label: string): Persona | undefined {
  const entry = load()[label];
  return entry ? persona(entry.phrase, label) : undefined;
}

/** Every stored persona that has a name: labels and names only (the phrases stay in the file). */
export function namedPersonas(): { label: string; name: string }[] {
  return Object.entries(load())
    .filter((e): e is [string, { phrase: string; name: string }] => typeof e[1].name === "string")
    .map(([label, v]) => ({ label, name: v.name }));
}

/**
 * A stored 24-word phrase for a label, created on first use (gitignored file,
 * mode 600). For wallets derived elsewhere, such as the QoreX test wallet.
 */
export function personaPhrase(label: string): string {
  const all = load();
  const entry = all[label] ?? { phrase: newPhrase() };
  all[label] = entry;
  save(all);
  return entry.phrase;
}

/** Top up an address from the dev wallet to at least `minUnits` of `denom`. */
export async function topUp(address: string, denom: string, minUnits: bigint, memoLabel: string): Promise<void> {
  const have = await balanceOf(address, denom);
  if (have >= minUnits) return;
  const dev = devWallet();
  await sendTx(dev, [msgSend(dev.address, address, denom, minUnits - have)], `mzk:test-fund:${memoLabel}`);
}
