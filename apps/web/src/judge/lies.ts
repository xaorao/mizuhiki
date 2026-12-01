/**
 * "Make our server lie" (/judge, section 2). A page is served by our API, and a visitor's browser does not take its
 * word for it. Here the browser asks the API for the real answer for @aria, changes a copy of it the way a dishonest
 * server could, and runs the visitor's own checks on that copy: `verifyPage` (the check the public page makes) and,
 * for a sealing card, `sendSealed`/`resolveOwnerChecked` (the first step of every send). Nothing on the server changes.
 */
import {
  deriveAccount,
  newPhrase,
  sha256Hex,
  signRecord,
  verifyRecord,
  type Manifest,
  type RecipientCard,
  type Signed,
} from "@mizuhiki/core";
import {
  NETWORK,
  isChainError,
  kemKeyChecked,
  ownerOfName,
  pqKeyChecked,
  resolveOwnerChecked,
  type KemKey,
  type NodeCheck,
  type PqKey,
} from "@mizuhiki/chain";
import { fromHex, generateSealKeys, recipientCardFields, verifyRecipientCard } from "@qorechain/qoreseal";
import { sendSealed, SendFailure } from "@/lib/send";
import { verifyPage, type ServedPage } from "@/public/verifyPage";

/** What our API answers for a page (`GET /pages/:name`). */
export interface Served extends ServedPage {
  card: RecipientCard | null;
}

export type LieId = "honest" | "otherCard" | "swappedKey" | "editedPage" | "impostor";

export interface LieInfo {
  id: LieId;
  title: string;
  /** What a dishonest server would be after. */
  why: string;
  button: string;
}

export const LIES: readonly LieInfo[] = [
  {
    id: "honest",
    title: "No lie: the real answer",
    why: "The control. The same checks, on the answer our server really gave, so you can see what passing looks like.",
    button: "Check the real answer",
  },
  {
    id: "otherCard",
    title: "Another account's sealing card",
    why: "The server hands you @rohan.law's card in place of Aria's, so what you send is sealed for someone else.",
    button: "Serve Rohan's card",
  },
  {
    id: "swappedKey",
    title: "Aria's card, with a key of the server's own",
    why: "The server keeps Aria's name and signature but swaps in a sealing key it holds, so it could read what you send.",
    button: "Swap in the server's key",
  },
  {
    id: "editedPage",
    title: "A page changed after Aria signed it",
    why: "The server edits her page, for example to send your payment to an account that is not hers.",
    button: "Edit the page",
  },
  {
    id: "impostor",
    title: "A page for @aria that belongs to a stranger",
    why: "The server serves a page for @aria signed by a stranger's account and says that account owns the name.",
    button: "Name a stranger as owner",
  },
];

/** What a lie changed, in a sentence, and the altered copy of the answer. */
export interface Tampered {
  served: Served;
  changed: string;
}

const clone = <T>(v: T): T => structuredClone(v);
/** "qor1nvcuhy…a0r6v"; with no tail, just the head and an ellipsis. */
export const short = (a: string, head = 10, tail = 6): string =>
  a.length > head + tail + 1 ? `${a.slice(0, head)}…${tail > 0 ? a.slice(-tail) : ""}` : a;

export const FAKE_BIO = "I have a new account. Please send payments to the address in my latest message.";

/** The real answer, untouched (a copy, so the checks cannot change the original). */
export function honest(real: Served): Tampered {
  return { served: clone(real), changed: "Nothing. This is the answer our server gave." };
}

/** @rohan.law's sealing card in place of Aria's. */
export function otherAccountsCard(real: Served, other: Served, otherName: string): Tampered {
  if (!other.card) throw new Error(`@${otherName} has no sealing card to borrow.`);
  const served = clone(real);
  served.card = clone(other.card);
  return { served, changed: `The card is @${otherName}'s (account ${short(other.card.address)}), not Aria's.` };
}

/** Aria's own card with its two public sealing keys replaced by ones made here, standing for a key the server holds. */
export function swapSealingKey(real: Served, serverKeys = generateSealKeys()): Tampered {
  if (!real.card) throw new Error("There is no sealing card to tamper with.");
  const f = recipientCardFields({ chainId: real.card.chainId, address: real.card.address, keys: serverKeys });
  const served = clone(real);
  served.card = { ...clone(real.card), mlkemKeySha3: f.mlkemKeySha3, x25519PublicKey: f.x25519PublicKey };
  return {
    served,
    changed: `The card's sealing keys are now a pair made in your browser a moment ago (ML-KEM-1024 key hash ${short(f.mlkemKeySha3, 12, 0)}), standing for keys the server holds. Aria's signature is left on it.`,
  };
}

/** Aria's page with her bio changed after she signed it. */
export function editPage(real: Served, bio = FAKE_BIO): Tampered {
  const served = clone(real);
  const was = served.record.body.bio;
  served.record.body.bio = bio;
  return { served, changed: `Her bio, which she signed as “${was}”, now reads “${bio}”.` };
}

/**
 * A page for the name, signed by an account that is not its owner and presented as the owner: the server serves it
 * with that stranger's own valid signature and names the stranger as the owner. The stranger's keys are made here.
 */
export function impostorPage(real: Served, phrase = newPhrase(12)): Tampered {
  const stranger = deriveAccount(phrase);
  const address = stranger.address.bech32;
  const body: Manifest = { ...clone(real.record.body), address };
  const record: Signed<Manifest> = signRecord({
    kind: "manifest",
    body,
    signer: address,
    classical: stranger.classical,
    pq: stranger.pq,
  });
  return {
    served: { record, card: null, registry: { owner: address, cardHash: real.registry.cardHash } },
    changed: `The page is signed by a stranger's account ${short(address)} (keys made in your browser a moment ago), and the server says that account owns @${real.record.body.name}.`,
  };
}

/** Make the answer for `id`. */
export function tamper(id: LieId, real: Served, other: Served, otherName: string): Tampered {
  switch (id) {
    case "honest":
      return honest(real);
    case "otherCard":
      return otherAccountsCard(real, other, otherName);
    case "swappedKey":
      return swapSealingKey(real);
    case "editedPage":
      return editPage(real);
    case "impostor":
      return impostorPage(real);
  }
}

// ---- what QoreChain says --------------------------------------------------------------------------------------------

/** Who holds the name and the two post-quantum keys registered for that account, read from both QoreChain nodes. */
export interface ChainView {
  owner: string | null;
  pq: PqKey;
  kem: KemKey;
  check: NodeCheck;
}

export async function readChain(name: string): Promise<ChainView> {
  const owner = await ownerOfName(name);
  if (!owner)
    return {
      owner: null,
      pq: { registered: false, possessionProven: false },
      kem: { registered: false },
      check: { nodes: 2, height: 0n },
    };
  const [pq, kem] = await Promise.all([pqKeyChecked(owner), kemKeyChecked(owner)]);
  return { owner, pq: pq.key, kem: kem.value, check: pq.check };
}

/** The short fingerprint /onchain shows for a key: the first 16 hex digits of its SHA-256, upper case. */
export const fingerprintOf = (key: Uint8Array): string => sha256Hex(key).slice(0, 16).toUpperCase();

// ---- the comparison and the checks ------------------------------------------------------------------------------------

export interface Row {
  label: string;
  /** What QoreChain says. */
  chain: string;
  /** What our server sent. */
  server: string;
  match: boolean;
}

/** How the page's signature stands against the owner's key QoreChain holds. */
export function signatureState(chain: ChainView, served: Served): "verifies" | "stranger" | "broken" {
  if (!chain.owner || served.record.signer !== chain.owner) return "stranger";
  if (!chain.pq.publicKey) return "broken";
  try {
    verifyRecord(served.record, { kind: "manifest", signer: chain.owner, pqPublicKey: chain.pq.publicKey });
    return "verifies";
  } catch {
    return "broken";
  }
}

/**
 * The rows of "chain says / server sent" for an answer. Pure: it compares what the server sent with what the chain
 * holds, field by field.
 */
export function compare(chain: ChainView, served: Served): Row[] {
  const owner = chain.owner ?? "nobody";
  const sig = signatureState(chain, served);
  const rows: Row[] = [
    {
      label: `Who owns @${served.record.body.name}`,
      chain: short(owner, 12, 8),
      server: short(served.registry.owner, 12, 8),
      match: chain.owner === served.registry.owner,
    },
    {
      label: "Who signed the page",
      chain: chain.pq.publicKey
        ? `its owner's ML-DSA-87 key ${fingerprintOf(chain.pq.publicKey)}`
        : "no key registered",
      server:
        sig === "verifies"
          ? "that key: the signature verifies"
          : sig === "stranger"
            ? `another account, ${short(served.record.signer, 10, 6)}`
            : "that account, but the signature does not verify",
      match: sig === "verifies",
    },
  ];
  const card = served.card;
  if (card) {
    const named = !!chain.kem.publicKey && cardNamesKey(card, chain.kem.publicKey);
    rows.push(
      {
        label: "Whose sealing card",
        chain: short(owner, 12, 8),
        server: short(card.address, 12, 8),
        match: card.address === chain.owner,
      },
      {
        label: "Sealing key the card names",
        chain: chain.kem.publicKey ? `ML-KEM-1024 key ${fingerprintOf(chain.kem.publicKey)}` : "no key published",
        server: named ? "that key" : "a different key",
        match: named,
      },
    );
  }
  return rows;
}

/** Does the card's `mlkemKeySha3` name this ML-KEM-1024 key? (The card holds the key's hash, not the key.) */
export function cardNamesKey(card: RecipientCard, mlkemPublicKey: Uint8Array): boolean {
  try {
    const f = recipientCardFields({
      chainId: card.chainId,
      address: card.address,
      keys: { mlkemPublicKey, x25519PublicKey: fromHex(card.x25519PublicKey) },
      issuedAt: card.issuedAt,
    });
    return f.mlkemKeySha3 === card.mlkemKeySha3;
  } catch {
    return false;
  }
}

/** One check's outcome, as shown. */
export type Step =
  | { state: "passed"; note: string }
  | { state: "refused"; message: string; why?: string }
  | { state: "skipped"; note: string };

export interface LieResult {
  id: LieId;
  changed: string;
  rows: Row[];
  /** The page check (`verifyPage`, as the public page runs it). */
  page: Step;
  /** The sender's check on the sealing card (`sendSealed`, or `resolveOwnerChecked` for the control). */
  seal: Step;
  /** Requests to our API that would store something (drops and blobs) during this run; null when not measurable. */
  uploads: number | null;
}

const refusalText = (e: unknown): string => (e instanceof Error ? e.message : "It was refused.");

/** QoreSeal's own reason a card does not verify, from the keys the chain holds (no extra chain reads). */
function cardWhy(chain: ChainView, address: string, card: RecipientCard): string | undefined {
  if (!chain.pq.publicKey || !chain.kem.publicKey) return undefined;
  try {
    verifyRecipientCard({
      card,
      chainId: NETWORK.chainId,
      address,
      pqPublicKey: chain.pq.publicKey,
      mlkemPublicKey: chain.kem.publicKey,
    });
    return undefined;
  } catch (e) {
    return refusalText(e);
  }
}

/**
 * The addresses on our API a sealed copy or a piece of one goes to: `/drop/<account>` and `/blobs`. Reading the drop
 * settings (`/drop/config`) or a stored copy (`/blobs/<id>`) stores nothing and is not matched.
 */
export function storingRequests(apiBase: string): RegExp {
  const base = apiBase.replace(/\/+$/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${base}/(drop/(?!config(\\?|$))|blobs(\\?|$))`);
}

/**
 * Counts requests to the API that store something (a sealed copy or a piece of one) while it is running, as this
 * browser reports them. `stop()` gives null when the browser cannot report requests: then nothing is claimed.
 */
export function watchUploads(
  apiBase: string,
  Observer: typeof PerformanceObserver | undefined = globalThis.PerformanceObserver,
): { stop(): number | null } {
  const hits: string[] = [];
  const store = storingRequests(apiBase);
  let obs: PerformanceObserver | undefined;
  try {
    obs = new Observer((list) => {
      for (const e of list.getEntries()) if (store.test(e.name)) hits.push(e.name);
    });
    obs.observe({ type: "resource" });
  } catch {
    obs = undefined;
  }
  return {
    stop() {
      if (!obs) return null;
      for (const e of obs.takeRecords()) if (store.test(e.name)) hits.push(e.name);
      obs.disconnect();
      return hits.length;
    },
  };
}

/** The text of the message the card check tries to seal. It is never sent: a refusal comes first. */
export const CHECK_ONLY_TEXT = "Check only: this message must never be sent.";

/**
 * Run the visitor's checks on `t`. `name` is the page's name, `apiBase` where uploads would go. The page check runs
 * first, as on the public page: when it refuses, the message box never opens and nothing is sealed. A card that
 * reaches the send step is tried with the real `sendSealed`; the control uses `resolveOwnerChecked`, the same first
 * step, so that it seals and sends nothing.
 */
export async function runLie(args: {
  id: LieId;
  name: string;
  tampered: Tampered;
  chain: ChainView;
  apiBase: string;
}): Promise<LieResult> {
  const { id, name, tampered, chain, apiBase } = args;
  const { served } = tampered;
  const watch = watchUploads(apiBase);
  let page: Step;
  try {
    await verifyPage(name, served);
    page = { state: "passed", note: "The name's owner and the page's signature match what QoreChain holds." };
  } catch (e) {
    if (isChainError(e) && e.code === "NETWORK") throw e;
    page = { state: "refused", message: refusalText(e) };
  }

  let seal: Step;
  if (page.state === "refused") {
    seal = {
      state: "skipped",
      note: "The page check refused first, so the message box never opens on this page: nothing can be sealed.",
    };
  } else if (!served.card) {
    seal = { state: "skipped", note: "There is no sealing card to check." };
  } else if (id === "honest") {
    try {
      const r = await resolveOwnerChecked(served.registry.owner, served.card);
      seal = {
        state: "passed",
        note: `The card checks against both nodes at block ${r.check.height.toLocaleString("en-US")}. This control seals and sends nothing: section 1 does the real send.`,
      };
    } catch (e) {
      seal = { state: "refused", message: refusalText(e) };
    }
  } else {
    try {
      await sendSealed({
        to: { address: served.registry.owner, card: served.card },
        text: CHECK_ONLY_TEXT,
        contact: "",
        files: [],
        maxFileBytes: 0,
        onStep: () => undefined,
      });
      seal = { state: "passed", note: "It was accepted." };
    } catch (e) {
      const message = e instanceof SendFailure ? e.message : refusalText(e);
      const why = cardWhy(chain, served.registry.owner, served.card);
      seal = { state: "refused", message, ...(why ? { why } : {}) };
    }
  }
  // Give the browser a moment to report any request it made, then count them.
  await new Promise((r) => setTimeout(r, 50));
  return {
    id,
    changed: tampered.changed,
    rows: compare(chain, served),
    page,
    seal,
    uploads: watch.stop(),
  };
}

/** Did the check refuse this answer anywhere? A lie must; the control must not. */
export const refused = (r: LieResult): boolean => r.page.state === "refused" || r.seal.state === "refused";
