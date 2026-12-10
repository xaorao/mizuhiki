/**
 * A small world for the offline tests: a real owner (keys derived from a fresh phrase), a really signed page and card,
 * stand-ins for QoreChain's answers, and an in-memory Mizuhiki API that enforces what the real drop route does (the
 * proof-of-work stamp, the envelope header, the hash). Nothing here is mocked in the code under test: signatures,
 * card checks, sealing, file encryption and the stamp are the real ones.
 */
import { signRecipientCard } from "@qorechain/qoreseal";
import {
  CHAIN_ID,
  DEFAULT_THEME,
  checkPow,
  deriveAccount,
  deriveScopedSealKey,
  envelopeFacts,
  fromBase64Url,
  newId,
  newPhrase,
  publicRecipient,
  recipientFromCard,
  sha256Hex,
  signRecord,
  toHex,
  type AccountKeys,
  type Block,
  type Manifest,
  type RecipientCard,
  type SealKeyPair,
  type Signed,
} from "@mizuhiki/core";
import { ChainError, verifyReaderCard, type NodeCheck, type ReaderCard } from "@mizuhiki/chain";
import { ApiError, type ChainReads, type SendApi } from "../src";

export interface Owner {
  acct: AccountKeys;
  address: string;
  name: string;
  card: RecipientCard;
}

export function makeOwner(name = "aria"): Owner {
  const acct = deriveAccount(newPhrase());
  const address = acct.address.bech32;
  const card = signRecipientCard({
    chainId: CHAIN_ID,
    address,
    keys: acct.seal,
    classicalKey: acct.classical,
    pqKey: acct.pq,
  });
  return { acct, address, name, card };
}

export function messageBlock(extra: Partial<Extract<Block, { type: "message" }>> = {}): Block {
  return {
    id: newId(),
    type: "message",
    on: true,
    archived: false,
    title: "Send me something private",
    subtitle: "",
    greeting: "Hi, send me anything private here.",
    allowFiles: true,
    maxFileMB: 5,
    ...extra,
  };
}

export function manifestOf(o: Owner, version: number, extra: Partial<Manifest> = {}): Manifest {
  return {
    v: 1,
    name: o.name,
    address: o.address,
    displayName: "Aria Kapoor",
    bio: "",
    socials: [],
    goal: "creator",
    theme: DEFAULT_THEME,
    blocks: [messageBlock()],
    periodKeys: [],
    version,
    updatedAt: new Date().toISOString(),
    ...extra,
  };
}

export function signPage(o: Owner, body: Manifest): Signed<Manifest> {
  return signRecord({ kind: "manifest", body, signer: o.address, classical: o.acct.classical, pq: o.acct.pq });
}

/** An accountant's pass key for messages, published on the owner's page. */
export function passKey(index: number): { keys: SealKeyPair; entry: Manifest["periodKeys"][number] } {
  const keys = deriveScopedSealKey(newPhrase(), index);
  const r = publicRecipient(keys);
  if (!r.x25519PublicKey) throw new Error("a pass key has an X25519 half");
  return {
    keys,
    entry: {
      label: "Accountant",
      index,
      mlkem: toHex(r.mlkemPublicKey),
      x25519: toHex(r.x25519PublicKey),
      kinds: ["messages"],
      from: "2020-01-01T00:00:00.000Z",
      until: "2100-01-01T00:00:00.000Z",
    },
  };
}

export const CHECK: NodeCheck = { nodes: 2, height: 1_234_567n };

export interface FakeChain extends ChainReads {
  floor: { version: number };
  /** Names the chain says belong to which address. */
  names: Map<string, string>;
  registered: { publicKey: Uint8Array; possessionProven: boolean } | null;
  check: NodeCheck;
}

/** QoreChain's answers about `o`: the name, the ML-DSA-87 key, the ML-KEM-1024 key, the page floor. */
export function chainFor(o: Owner): FakeChain {
  const c: FakeChain = {
    floor: { version: 0 },
    names: new Map([[o.name, o.address]]),
    registered: { publicKey: o.acct.pq.publicKey, possessionProven: true },
    check: CHECK,
    assertOwnsName: (name, owner) => {
      if (c.names.get(name) !== owner) return Promise.reject(new Error("QoreChain says this name is someone else's."));
      return Promise.resolve();
    },
    pqKey: () =>
      Promise.resolve(
        c.registered ? { registered: true, ...c.registered } : { registered: false, possessionProven: false },
      ),
    pageFloor: () => Promise.resolve(c.floor),
    // The card checks, as the real chain read does after it has the keys: its signature against the ML-DSA-87 key and
    // its sealing key against the ML-KEM-1024 key.
    resolveOwner: (address, card) => {
      try {
        return Promise.resolve({
          recipient: recipientFromCard({
            card,
            address,
            pqPublicKey: o.acct.pq.publicKey,
            mlkemPublicKey: o.acct.seal.mlkemPublicKey,
          }),
          check: c.check,
        });
      } catch {
        // The words the real read (resolveOwnerChecked) refuses with.
        return Promise.reject(
          new ChainError("REFUSED", "This page's sealing key does not match the key on QoreChain. Nothing was sent."),
        );
      }
    },
    // Any address (W7.3, W8.2): its card when it has one, else its reader card checked against its ML-DSA-87 key, else
    // its ML-KEM-1024 key alone; refused without keys.
    addressRecipient: async (address, card, reader) => {
      if (card) return { ...(await c.resolveOwner(address, card)), mode: "hybrid" as const };
      if (address !== o.address || !c.registered)
        throw new ChainError("REFUSED", "This address has no post-quantum key on QoreChain yet. Nothing was sent.");
      if (reader)
        return {
          recipient: verifyReaderCard({
            card: reader.card,
            address,
            pqPublicKey: o.acct.pq.publicKey,
            sites: reader.sites,
          }),
          mode: "reader" as const,
          check: c.check,
        };
      return { recipient: { mlkemPublicKey: o.acct.seal.mlkemPublicKey }, mode: "mlkem" as const, check: c.check };
    },
  };
  return c;
}

export interface FakeApi extends SendApi {
  /** Sealed envelopes the server holds, by hash. */
  envelopes: Map<string, Uint8Array>;
  /** Uploaded file pieces, by hash. */
  blobs: Map<string, Uint8Array>;
  calls: string[];
  page: { record: Signed<Manifest>; card: RecipientCard | null; registry: { owner: string; cardHash: string } } | null;
  cards: Map<string, RecipientCard>;
  /** Reader cards (W8.2), by address. */
  readerCards: Map<string, ReaderCard>;
  powBits: number;
  /** Make the next drop fail with this. */
  failDrop?: ApiError | undefined;
  /** Answer the next drop with a different hash. */
  wrongHash?: boolean | undefined;
}

export function apiFor(o: Owner, record: Signed<Manifest>, powBits = 8): FakeApi {
  const api: FakeApi = {
    envelopes: new Map(),
    blobs: new Map(),
    calls: [],
    page: { record, card: o.card, registry: { owner: o.address, cardHash: "00" } },
    cards: new Map([[o.address, o.card]]),
    readerCards: new Map(),
    powBits,
    get: (path) => {
      api.calls.push(`GET ${path}`);
      const page = /^\/pages\/(.+)$/.exec(path);
      if (page) {
        if (!api.page || decodeURIComponent(page[1] ?? "") !== api.page.record.body.name)
          return Promise.reject(new ApiError(404, "NOT_FOUND", "This page isn't available.", "nothing-changed"));
        return Promise.resolve(api.page as never);
      }
      const card = /^\/cards\/([^?]+)(\?missing=ok)?$/.exec(path);
      if (card) {
        const c = api.cards.get(card[1] ?? "");
        if (!c && card[2]) return Promise.resolve({ card: null } as never);
        if (!c)
          return Promise.reject(
            new ApiError(404, "NO_CARD", "This account has not published a sealing card yet.", "nothing-changed"),
          );
        return Promise.resolve({ card: c } as never);
      }
      const rc = /^\/reader-cards\/([^?]+)\?missing=ok$/.exec(path);
      if (rc) return Promise.resolve({ card: api.readerCards.get(rc[1] ?? "") ?? null } as never);
      if (path === "/drop/config")
        return Promise.resolve({ powBits: api.powBits, chunkBytes: 4 * 1024 * 1024, maxChunks: 600 } as never);
      return Promise.reject(new ApiError(404, "NOT_FOUND", "no such route", "nothing-changed"));
    },
    put: (path, body) => {
      api.calls.push(`PUT ${path}`);
      const hash = sha256Hex(body);
      api.blobs.set(hash, body);
      return Promise.resolve({ hash } as never);
    },
    post: (path, body) => {
      api.calls.push(`POST ${path}`);
      const to = /^\/drop\/(.+)$/.exec(path)?.[1];
      const b = body as {
        envelope: string;
        kind: string;
        chunks: string[];
        pow: { minute: number; nonce: number; bits: number };
      };
      if (api.failDrop) {
        const e = api.failDrop;
        api.failDrop = undefined;
        return Promise.reject(e);
      }
      if (!to || to !== o.address)
        return Promise.reject(
          new ApiError(
            404,
            "NO_ACCOUNT",
            "This person does not have a Mizuhiki account. Nothing was stored.",
            "nothing-stored",
          ),
        );
      const bytes = fromBase64Url(b.envelope);
      const facts = envelopeFacts(bytes);
      const hash = sha256Hex(bytes);
      if (!checkPow(b.pow, to, hash, api.powBits))
        return Promise.reject(
          new ApiError(
            429,
            "POW",
            "Your browser's anti-spam check did not pass. Try sending again. Nothing was stored.",
            "nothing-stored",
          ),
        );
      for (const c of b.chunks)
        if (!api.blobs.has(c))
          return Promise.reject(
            new ApiError(
              409,
              "MISSING_PARTS",
              "Some sealed pieces of your files did not arrive. Send again. Nothing was delivered.",
              "nothing-stored",
            ),
          );
      api.envelopes.set(hash, bytes);
      return Promise.resolve({
        hash: api.wrongHash ? "0".repeat(64) : hash,
        expiresAt: new Date(Date.now() + 30 * 86400_000).toISOString(),
        readers: facts.readers,
      } as never);
    },
  };
  return api;
}

/** An owner, a page at `version`, QoreChain's answers and an API: the usual start. */
export function setup(version = 3, extra: Partial<Manifest> = {}) {
  const owner = makeOwner();
  const body = manifestOf(owner, version, extra);
  const record = signPage(owner, body);
  const chain = chainFor(owner);
  const api = apiFor(owner, record);
  return { owner, body, record, chain, api };
}
