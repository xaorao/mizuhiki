/**
 * @name to a recipient a sender may seal to, by the same checks the app makes (ARCHITECTURE 8k and 8q), in order:
 *  1. our server serves the page (signed manifest, the recipient card, the account it says owns the name);
 *  2. QoreChain says that account owns the name, on both nodes at one block, and the page's ML-DSA-87 signature
 *     checks against the key QoreChain has registered for it (`verifyPage`);
 *  3. the page is not older than the floor its owner recorded on QoreChain (a removed reader cannot come back);
 *  4. the card's signature checks against the owner's ML-DSA-87 key and its sealing key against the ML-KEM-1024 key,
 *     both read from QoreChain's own queries on both nodes at one block (`resolveOwnerChecked`);
 *  5. the readers the owner's page adds (an accountant's pass) come from that same checked page.
 * Nothing the server says decides who a message is sealed to: each of its answers is compared with the chain's.
 */
import {
  addressRecipient,
  pageFloor,
  resolveOwnerChecked,
  setOneNodeConsent,
  type NodeCheck,
  type ReaderCard,
} from "@mizuhiki/chain";
import { DEFAULT_SITE } from "./api";
import { parseAddress } from "@qorechain/qoresign";
import {
  nameProblem,
  passReaders,
  type Block,
  type Manifest,
  type RecipientCard,
  type SealRecipient,
} from "@mizuhiki/core";
import type { SendApi } from "./api";
import { ApiError, SendError, asSendError } from "./errors";
import { CHAIN_READS, verifyPage, type PageChainReads, type ServedPage } from "./page";

/** What resolving asks of QoreChain; the real reads by default. Tests give it fixed answers. */
export interface ChainReads extends PageChainReads {
  /** The highest page version the owner has recorded on QoreChain as the oldest a sender may still seal by. */
  pageFloor(owner: string): Promise<{ version: number }>;
  /** The owner as a sealing recipient, from the card and both nodes' keys, and how they were checked. */
  resolveOwner(address: string, card: RecipientCard): Promise<{ recipient: SealRecipient; check: NodeCheck }>;
  /**
   * Any QoreChain address as a recipient (W7.3, W8.2): its card if it has one, else the reader card it signed, else
   * its ML-KEM-1024 key alone.
   */
  addressRecipient(
    address: string,
    card: RecipientCard | null,
    reader: { card: ReaderCard; sites: readonly string[] } | null,
  ): Promise<{ recipient: SealRecipient; mode: "hybrid" | "mlkem" | "reader"; check: NodeCheck }>;
}

export const CHAIN: ChainReads = {
  ...CHAIN_READS,
  pageFloor: (owner) => pageFloor(owner),
  resolveOwner: (address, card) => resolveOwnerChecked(address, card),
  addressRecipient: (address, card, reader) => addressRecipient(address, card, {}, reader),
};

type MessageBlock = Extract<Block, { type: "message" }>;

/** A page whose owner takes sealed messages, with everything needed to seal to them. */
export interface Recipient {
  name: string;
  address: string;
  displayName: string;
  /** The owner's sealing key, checked against QoreChain. */
  owner: SealRecipient;
  /** Readers the owner's page adds for messages sent now (an accountant's pass). */
  extraReaders: SealRecipient[];
  /** How the owner's keys were read: how many nodes agreed, and at which block. */
  keyCheck: NodeCheck;
  /** The version of the signed page that was checked. */
  pageVersion: number;
  /** What the owner's message block allows. */
  limits: { allowFiles: boolean; maxFileMB: number; greeting: string };
  /** When this was checked (ms since 1970, this machine's clock). */
  checkedAt: number;
  /**
   * "page": an @name's page owner, checked through their signed page. "address": a QoreChain address given directly
   * (W7.3), with no page to check: sealed to its card, or with no card to its ML-KEM-1024 key alone (`mode`).
   */
  via?: "page" | "address";
  mode?: "hybrid" | "mlkem" | "reader";
}

/** A `qor1…` or `0x…` QoreChain address, or null if `raw` is not one. */
export function parseRecipientAddress(raw: string): string | null {
  const t = raw.trim();
  // A name may start with "0x" or "qor1" too; names are at most 30 characters and addresses 42, so only something
  // longer than any name is read as an address.
  if (!/^(qor1|0x)/i.test(t) || t.length <= 30) return null;
  try {
    return parseAddress(/^0x/i.test(t) ? t : t.toLowerCase()).bech32;
  } catch {
    throw new SendError("usage", `“${t}” is not a QoreChain address. Nothing was sent.`);
  }
}

/**
 * A QoreChain address as a recipient (W7.3): read on both nodes, its card used only when it is the one the account
 * recorded on the registry, else sealed to the ML-KEM-1024 key the address registered. No page, so no page readers.
 */
export async function resolveAddress(api: SendApi, rawAddress: string, opts: ResolveOptions = {}): Promise<Recipient> {
  const address = parseRecipientAddress(rawAddress);
  if (!address) throw new SendError("usage", `“${rawAddress}” is not a QoreChain address. Nothing was sent.`);
  const chain = opts.chain ?? CHAIN;
  if (opts.onOneNode) setOneNodeConsent(opts.onOneNode);
  try {
    let card: RecipientCard | null = null;
    try {
      card = (
        await api.get<{ card: RecipientCard | null }>(
          `/cards/${address}?missing=ok`,
          opts.signal ? { signal: opts.signal } : {},
        )
      ).card;
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) throw e;
    }
    // No Mizuhiki card: the reader card the address signed at /open, if it made one (W8.2), checked by addressRecipient.
    let reader: ReaderCard | null = null;
    if (!card)
      reader = (
        await api.get<{ card: ReaderCard | null }>(
          `/reader-cards/${address}?missing=ok`,
          opts.signal ? { signal: opts.signal } : {},
        )
      ).card;
    const r = await chain.addressRecipient(
      address,
      card,
      reader ? { card: reader, sites: opts.sites ?? [new URL(DEFAULT_SITE).host] } : null,
    );
    return {
      name: "",
      address,
      displayName: `${address.slice(0, 10)}…${address.slice(-6)}`,
      owner: r.recipient,
      extraReaders: [],
      keyCheck: r.check,
      pageVersion: 0,
      // With a reader card its holder opens everything at /open, files included; otherwise the envelope alone is
      // collected (at /open, or in a Mizuhiki inbox): no file pieces.
      limits:
        r.mode === "reader"
          ? { allowFiles: true, maxFileMB: READER_MAX_FILE_MB, greeting: "" }
          : { allowFiles: false, maxFileMB: 0, greeting: "" },
      checkedAt: Date.now(),
      via: "address",
      mode: r.mode,
    };
  } catch (e) {
    throw asSendError(e, "This address could not be checked on QoreChain. Nothing was sent.");
  }
}

/** The largest file sent to a reader card: opened in the holder's browser at /open, so kept to what a phone holds. */
export const READER_MAX_FILE_MB = 100;

export interface ResolveOptions {
  chain?: ChainReads;
  /** The site hosts a reader card may name (the site this sender was pointed at); default the public site. */
  sites?: readonly string[];
  signal?: AbortSignal;
  /** Readers for items sent at this moment (default now). */
  at?: Date;
  /**
   * Whether to go on when only one of QoreChain's two public nodes answers. Called with the node that did not;
   * resolve to true to accept (the receipt then says it was checked on one node). Default: refuse.
   */
  onOneNode?: (q: { missing: string }) => Promise<boolean>;
}

/** `@aria`, `aria` or `ARIA`, as the name a page can have. Anything that could not be a name is refused, not tidied. */
export function parseName(raw: string): string {
  const n = raw.trim().replace(/^@/, "").toLowerCase();
  const p = nameProblem(n);
  if (p)
    throw new SendError(
      "usage",
      `“${raw.trim()}” cannot be a Mizuhiki name: ${p.message.replace(/\.$/, "")}. Nothing was sent.`,
    );
  return n;
}

type Loose = Record<string, unknown> | null | undefined;
const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null;

/** Whether what the server sent has the shape of a served page (what verifyPage then reads). */
function isServedPage(x: unknown): x is ServedPage & { card?: RecipientCard | null } {
  if (!isObject(x)) return false;
  const record: Loose = isObject(x.record) ? x.record : undefined;
  const registry: Loose = isObject(x.registry) ? x.registry : undefined;
  return (
    record?.kind === "manifest" &&
    isObject(record.body) &&
    typeof record.signer === "string" &&
    typeof registry?.owner === "string"
  );
}

/** A page as our server serves it (GET /pages/:name): what `resolveServed` checks. */
export type Served = ServedPage & { card?: RecipientCard | null };

/** Asks our server for the page called `name`. A page it has none of, or has moved, is "not found"; nothing is checked yet. */
export async function fetchPage(api: SendApi, rawName: string, signal?: AbortSignal): Promise<Served> {
  const name = parseName(rawName);
  let served: unknown;
  try {
    served = await api.get<unknown>(`/pages/${encodeURIComponent(name)}`, signal ? { signal } : {});
  } catch (e) {
    if (e instanceof ApiError && e.status === 404)
      throw new SendError("not-found", `There is no Mizuhiki page called @${name}. Nothing was sent.`, "nothing", {
        cause: e,
      });
    if (e instanceof ApiError && e.status === 410)
      throw new SendError("not-found", `@${name} no longer points at that page. Nothing was sent.`, "nothing", {
        cause: e,
      });
    throw asSendError(e, "Mizuhiki could not be reached. Nothing was sent.");
  }
  if (!isServedPage(served))
    throw new SendError(
      "refused",
      `Mizuhiki's server sent something that is not a page for @${name}, so nothing was sent.`,
    );
  return served;
}

/** The page's owner as a recipient: fetch the page, then check it against QoreChain (`resolveServed`). */
export async function resolveRecipient(api: SendApi, rawName: string, opts: ResolveOptions = {}): Promise<Recipient> {
  return resolveServed(api, rawName, await fetchPage(api, rawName, opts.signal), opts);
}

/**
 * Checks a page our server served against QoreChain and returns its owner as a recipient (steps 2 to 5 above). The app's
 * own pages hand it what their server fetched; everything else goes through `resolveRecipient`.
 */
export async function resolveServed(
  api: SendApi,
  rawName: string,
  served: Served,
  opts: ResolveOptions = {},
): Promise<Recipient> {
  const chain = opts.chain ?? CHAIN;
  const name = parseName(rawName);
  const reqOpts = opts.signal ? { signal: opts.signal } : {};
  if (opts.onOneNode) setOneNodeConsent(opts.onOneNode);
  try {
    if (!isServedPage(served))
      throw new SendError(
        "refused",
        `Mizuhiki's server sent something that is not a page for @${name}, so nothing was sent.`,
      );

    // 2 to 4 each ask QoreChain something the others do not wait for, so they go out together (on a phone the nodes'
    // answers come in rounds, and one after another these were seven of them). What is reported is what would have been
    // if they had run in order: the page's own check first, then the floor, then the card and the keys.
    const address = served.registry.owner;
    const cardOf = async (): Promise<RecipientCard> => {
      if (served.card) return served.card;
      try {
        return (await api.get<{ card: RecipientCard }>(`/cards/${address}`, reqOpts)).card;
      } catch (e) {
        if (e instanceof ApiError && e.status === 404)
          throw new SendError(
            "refused",
            `@${name} has not set up sealing yet, so nothing can be sealed to them. Nothing was sent.`,
            "nothing",
            { cause: e },
          );
        throw e;
      }
    };
    const [verified, floor, keys] = await Promise.allSettled([
      verifyPage(name, served, chain),
      chain.pageFloor(address),
      cardOf().then((card) => chain.resolveOwner(address, card)),
    ]);

    // 2. The name and the signature, against QoreChain.
    if (verified.status === "rejected") {
      const e: unknown = verified.reason;
      if (e instanceof Error && !(e as { code?: unknown }).code && e.name === "Error")
        throw new SendError("refused", `${e.message} Nothing was sent.`, "nothing", { cause: e });
      throw e;
    }
    const manifest: Manifest = verified.value;

    // 3. Not older than the floor the owner recorded.
    if (floor.status === "rejected") throw floor.reason;
    if (manifest.version < floor.value.version)
      throw new SendError(
        "retry",
        "Mizuhiki's server sent an older copy of this page than the one its owner last recorded on QoreChain, so nothing was sent. Try again in a minute.",
      );

    // 4. The card and the keys.
    if (keys.status === "rejected") throw keys.reason;
    const { recipient, check } = keys.value;

    // The owner's message block says whether they take messages and files here at all.
    const blocks: Block[] = Array.isArray(manifest.blocks) ? manifest.blocks : [];
    const block = blocks.find((b): b is MessageBlock => b.type === "message" && b.on && !b.archived);
    if (!block)
      throw new SendError("not-found", `@${name} does not take private messages on their page. Nothing was sent.`);

    // 5. The readers the page adds, from the page just checked.
    let extraReaders: SealRecipient[];
    try {
      extraReaders = passReaders(manifest, "messages", opts.at ?? new Date());
    } catch (e) {
      throw new SendError(
        "refused",
        "This page lists a reader this program cannot read, so nothing was sealed. Nothing was sent.",
        "nothing",
        { cause: e },
      );
    }

    return {
      name,
      address,
      displayName: manifest.displayName || name,
      owner: recipient,
      extraReaders,
      keyCheck: check,
      pageVersion: manifest.version,
      limits: { allowFiles: block.allowFiles, maxFileMB: block.maxFileMB, greeting: block.greeting },
      checkedAt: Date.now(),
    };
  } catch (e) {
    throw asSendError(e, "This could not be checked against QoreChain. Nothing was sent.");
  } finally {
    if (opts.onOneNode) setOneNodeConsent(undefined);
  }
}
