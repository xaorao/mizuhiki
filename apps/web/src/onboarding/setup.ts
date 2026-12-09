/**
 * The real on-chain setup behind "Getting your account ready" (spec 5.2 step 7).
 * Every step first reads the chain or the API, so a reload or a failure never
 * repeats a finished step or charges twice.
 */
import { signRecipientCard } from "@qorechain/qoreseal";
import { cardHash, signRecord, type Manifest } from "@mizuhiki/core";
import {
  DENOMS,
  NETWORK,
  balanceOf,
  cardHashAt,
  cardHashHex,
  snapshot,
  keyState,
  registerKemKey,
  registerName,
  registerPqKey,
  resolveOnChain,
  setCardOnChain,
  type NameReservation,
} from "@mizuhiki/chain";
import { api } from "@/lib/api";
import { cardOrNull } from "@/lib/send";
import { timeLeft } from "@/lib/names";
import type { Account } from "@/account/AccountProvider";

export type SetupStep = "fund" | "pq" | "kem" | "card" | "name" | "publish";
export const SETUP_STEPS: { id: SetupStep; title: string; detail: string }[] = [
  {
    id: "fund",
    title: "Get test QOR",
    detail:
      "Network fees are paid in test QOR. Setup uses about 0.06; Mizuhiki sends you 0.3 to start, enough to send your name claim yourself if its relay does not.",
  },
  {
    id: "pq",
    title: "Register your post-quantum signing key",
    detail: "Proves every later action is yours.",
  },
  { id: "kem", title: "Publish your sealing key", detail: "Senders seal to it on their own device." },
  {
    id: "card",
    title: "Lock your sealing keys to your account",
    detail: "So nobody can swap them for their own.",
  },
  {
    id: "name",
    title: "Claim your name",
    detail:
      "Reserved on QoreChain when you picked it and claimed two minutes later with your post-quantum key, so nobody can take it first.",
  },
  { id: "publish", title: "Publish your page", detail: "Every visitor checks it is really yours." },
];

/**
 * Enough for the whole setup and for sending the name claim from the account itself (one native transaction carrying
 * the call, ARCHITECTURE 8s), in uqor: the claim must never depend on the relay for lack of funds (ARCHITECTURE 8l).
 */
export const MIN_SETUP_UQOR = 300_000n;

export interface SetupHooks {
  token: () => Promise<string>;
  onStep: (step: SetupStep, state: "running" | "done", info?: { tx?: string; note?: string }) => void;
  /** Called while waiting for funds; return false to stop waiting. */
  onWaitingForFunds: (balanceUqor: bigint) => boolean;
  signal?: AbortSignal;
  /** The name reservation sign-up made when the name was chosen, if any (registry.ts reserveName). */
  reservation?: () => NameReservation | undefined;
  /** Last chance to change the manifest before it is signed (the avatar upload needs a session). */
  beforePublish?: (m: Manifest) => Promise<Manifest>;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(new DOMException("aborted", "AbortError"));
    });
  });

export async function runSetup(
  account: Account,
  manifest: Manifest,
  hooks: SetupHooks,
): Promise<{ registerTx?: string; published?: Manifest }> {
  const { owner, keys } = account;
  const out: { registerTx?: string; published?: Manifest } = {};
  // Checked before every step that can send anything: an aborted run never sends a transaction.
  const live = () => hooks.signal?.throwIfAborted();

  // 1. funds
  hooks.onStep("fund", "running");
  for (;;) {
    const bal = await balanceOf(owner.address, DENOMS.QOR.denom);
    if (bal >= MIN_SETUP_UQOR) break;
    const state = await keyState(owner, keys.seal).catch(() => undefined);
    const named = (await resolveOnChain(manifest.name)).owner?.toLowerCase() === owner.evm.toLowerCase();
    if (state?.pq === "ours" && state.kem === "ours" && named) break; // already set up; publish needs no fee
    if (!hooks.onWaitingForFunds(bal)) throw new DOMException("aborted", "AbortError");
    await sleep(4000, hooks.signal);
  }
  hooks.onStep("fund", "done");

  live();
  // 2-3. keys
  let ks = await keyState(owner, keys.seal);
  if (ks.pq === "other" || ks.kem === "other")
    throw new Error("A different key is already registered for this account. Nothing was changed.");
  live();
  hooks.onStep("pq", "running");
  if (ks.pq === "missing") hooks.onStep("pq", "done", { tx: (await registerPqKey(owner)).txHash });
  else hooks.onStep("pq", "done", { note: "already registered" });
  live();
  hooks.onStep("kem", "running");
  ks = await keyState(owner, keys.seal);
  if (ks.kem === "missing") hooks.onStep("kem", "done", { tx: (await registerKemKey(owner, keys.seal)).txHash });
  else hooks.onStep("kem", "done", { note: "already registered" });

  live();
  // 4. card: signed here, verified by the server against the chain
  hooks.onStep("card", "running");
  const fresh = signRecipientCard({
    chainId: NETWORK.chainId,
    address: owner.address,
    keys: keys.seal,
    classicalKey: keys.classical,
    pqKey: keys.pq,
  });
  // A card is signed afresh each time (its signature and date differ), and senders refuse any card but the one whose
  // hash the account recorded on the registry (W7.3). So a published card for these same keys is kept, and a new
  // card's hash goes on chain before the card is published: senders never see a card the chain does not name.
  const served = await cardOrNull(owner.address).catch(() => null);
  const card =
    served &&
    served.address === fresh.address &&
    served.chainId === fresh.chainId &&
    served.mlkemKeySha3 === fresh.mlkemKeySha3 &&
    served.x25519PublicKey === fresh.x25519PublicKey
      ? served
      : fresh;
  const hash = cardHashHex(cardHash(card));
  const recorded = await cardHashAt(await snapshot(), owner.address);
  if (recorded && `0x${recorded}` !== hash.toLowerCase()) {
    live();
    await setCardOnChain(owner, hash);
  }
  const token = await hooks.token();
  if (card !== served) await api.put("/cards", { card }, { token });
  hooks.onStep("card", "done");

  // 5. name + card hash on the registry, signed here and sent by Mizuhiki's relay (no EVM window on this account)
  const onChain = await resolveOnChain(manifest.name);
  const mine = onChain.owner?.toLowerCase() === owner.evm.toLowerCase();
  if (!mine || onChain.cardHash.toLowerCase() !== hash.toLowerCase()) {
    live();
    hooks.onStep("name", "running");
    if (!mine) {
      const r = await registerName(
        owner,
        manifest.name,
        hash,
        (st, _tx, left) => {
          if (st === "wait" && left) hooks.onStep("name", "running", { note: `held for you, ${timeLeft(left)} to go` });
        },
        hooks.reservation?.(),
      );
      out.registerTx = r.registerTx;
      hooks.onStep("name", "done", { tx: r.registerTx });
    } else {
      hooks.onStep("name", "done", { tx: await setCardOnChain(owner, hash), note: "card updated" });
    }
  } else {
    hooks.onStep("name", "done", { note: "already yours" });
  }

  live();
  // 7. publish the signed page
  hooks.onStep("publish", "running");
  const existing = await api.get<{ page: { name: string; version: number } | null }>("/owner/page", {
    token: await hooks.token(),
  });
  if (existing.page?.name === manifest.name) {
    hooks.onStep("publish", "done", { note: "already published" });
    return out;
  }
  const final = hooks.beforePublish ? await hooks.beforePublish(manifest) : manifest;
  live();
  const record = signRecord({
    kind: "manifest",
    body: final,
    signer: owner.address,
    classical: keys.classical,
    pq: keys.pq,
  });
  await api.put("/pages", { record }, { token: await hooks.token() });
  out.published = final;
  hooks.onStep("publish", "done");
  return out;
}
