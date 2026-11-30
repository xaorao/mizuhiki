/**
 * Two QoreChain nodes, read directly and pinned to one block (ARCHITECTURE 8k). The reads that decide who a message
 * is sealed to, and what a guardian or a room member acts on, go from the browser to both public nodes' CometBFT RPC,
 * never through Mizuhiki's server: `abci_query` at one height both nodes have, for the PQC module's own queries and
 * for contract storage. Every answer must be byte for byte the same on both, at a block whose hash both report. A
 * disagreement refuses. A node that does not answer at all is named, and its partner is trusted alone only on the
 * person's yes (or, in the API process, with a warning in the log).
 */
import {
  encodeAbiParameters,
  hexToBigInt,
  hexToBytes,
  keccak256,
  pad,
  sha256,
  toHex,
  type Address,
  type Hex,
} from "viem";
import { ChainError } from "./errors";

export interface ChainNode {
  /** How messages and the receipt name it. */
  name: string;
  /** CometBFT RPC, which answers browsers (CORS `*`) and takes a height on every query. */
  rpc: string;
}

/**
 * The public testnet nodes. `rpc-testnet-2` is always node 465fb632… ("rpc2-ovh"); `rpc-testnet` answers from the
 * other machines ("rpc0-ovh", "rpc0-aws"), read from each node's `/status`. Both are run by QoreChain.
 */
export const NODES: readonly ChainNode[] = [
  { name: "node 1", rpc: "https://rpc-testnet.qore.host" },
  { name: "node 2", rpc: "https://rpc-testnet-2.qore.host" },
];

/** What a read established, for the person's receipt. */
export interface NodeCheck {
  /** How many nodes answered and agreed. */
  nodes: 1 | 2;
  /** The block every answer was read at. */
  height: bigint;
  /** The node that did not answer, when only one did. */
  missing?: string;
}

/** The farthest apart the two nodes' latest blocks may be: honest nodes are 0 to 1 block apart (measured). */
export const MAX_HEAD_SKEW = 5n;
/** With one node only, its latest block must be this recent by this device's clock. */
const ONE_NODE_MAX_AGE_MS = 15 * 60_000;
const REQUEST_TIMEOUT_MS = 6_000;

export const disagree = () =>
  new ChainError(
    "REFUSED",
    "QoreChain's two public nodes give different answers about this account, so nothing was sealed. Try again in a minute.",
    { detail: "NODES_DISAGREE" },
  );
const unreachable = () =>
  new ChainError("NETWORK", "Neither QoreChain node answered, so nothing was sealed. Try again in a moment.", {
    detail: "NODES_UNREACHABLE",
  });
const oneNodeOnly = (missing: string) =>
  new ChainError(
    "NETWORK",
    `Only one of QoreChain's two public nodes answered (${missing} did not), so nothing could be checked against the other. Nothing was sealed. Try again in a moment.`,
    { detail: "ONE_NODE" },
  );

/** QoreChain's two nodes gave different answers (or one misbehaved): a reason to wait, not proof of a forgery. */
export const isNodesDisagree = (e: unknown): boolean => e instanceof ChainError && e.detail === "NODES_DISAGREE";

/** A node that could not be reached at all, as opposed to one that answered. */
class Unreachable extends Error {}
/** This program has too many reads waiting for a node: local congestion, not the node's fault. */
class Busy extends Error {}
const busy = () =>
  new ChainError(
    "NETWORK",
    "This page is asking QoreChain a lot right now, so nothing was read. Try again in a moment.",
    { detail: "BUSY" },
  );
/** A failure as the callers should see it: busy here, a node not answering, or a node misbehaving. */
const asChainError = (e: unknown) =>
  e instanceof Busy ? busy() : e instanceof Unreachable ? unreachable() : disagree();

/**
 * Requests to a node are batched: every call made in the same moment goes in one JSON-RPC batch POST (CometBFT
 * answers batches; both nodes accept the CORS preflight), so a screen's reads cost a few requests, not hundreds, and
 * stay well under any rate limit on the public endpoints.
 */
const MAX_BATCH = 10; // both nodes refuse more (CometBFT max_request_batch_size), and without a CORS header
interface Pending {
  id: number;
  method: string;
  params: Record<string, string | boolean>;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
  /** Already answered, refused or past its deadline: not worth sending. */
  settled: () => boolean;
  /** Set once it leaves in a POST. */
  sent: boolean;
  /** No longer waiting: stop counting it against the queue. */
  leave: () => void;
}
const queues = new Map<string, Pending[]>();
let nextId = 1;

/**
 * Every read settles within this long, waiting for its turn included: a slow node, a long queue or a node that never
 * answers becomes "not reachable" in good time, never a request that waits forever.
 */
const RPC_DEADLINE_MS = 30_000;
/**
 * Reads waiting for one node's budget beyond this are refused at once (busy), so a queue cannot grow: at the steady
 * rate this is about the deadline's worth of batches.
 */
const MAX_WAITING_READS = 1200;

function rpc<T>(node: ChainNode, method: string, params: Record<string, string | boolean>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const b = bucketOf(node);
    if (b.waitingReads >= MAX_WAITING_READS) {
      reject(new Busy("too many reads are waiting for this node"));
      return;
    }
    // Counted from the moment it is asked for until it leaves in a POST or settles, whichever comes first.
    b.waitingReads++;
    let counted = true;
    const leave = () => {
      if (!counted) return;
      counted = false;
      b.waitingReads--;
    };
    let settled = false;
    const p: Pending = {
      id: nextId++,
      method,
      params,
      resolve: () => undefined,
      reject: () => undefined,
      settled: () => settled,
      sent: false,
      leave,
    };
    // Past the deadline while still waiting here, the read was never sent: busy. Sent and unanswered: the node.
    const timer = setTimeout(() => {
      leave();
      settled = true;
      reject(p.sent ? new Unreachable("the node did not answer in time") : new Busy("waited too long for a turn"));
    }, RPC_DEADLINE_MS);
    const done =
      <A>(f: (a: A) => void) =>
      (a: A) => {
        clearTimeout(timer);
        leave();
        if (settled) return;
        settled = true;
        f(a);
      };
    p.resolve = done(resolve as (v: unknown) => void);
    p.reject = done(reject);
    let q = queues.get(node.rpc);
    if (!q) {
      q = [];
      queues.set(node.rpc, q);
      setTimeout(() => flush(node), 0);
    }
    q.push(p);
  });
}

function flush(node: ChainNode): void {
  const all = queues.get(node.rpc) ?? [];
  queues.delete(node.rpc);
  for (let i = 0; i < all.length; i += MAX_BATCH) {
    const batch = all.slice(i, i + MAX_BATCH);
    // send() settles every request itself; this catch only keeps a bug there from becoming an unhandled rejection.
    send(node, batch).catch((e: unknown) => {
      for (const p of batch) p.reject(e);
    });
  }
}

/**
 * QoreChain's public testnet hosts accept 1,200 requests per 60 seconds from one address, then block it for 60 seconds
 * (docs.qorechain.io, Networks, "Limits on the public endpoints"). One program stays well inside that by itself: at most
 * 240 requests a minute to each node, in bursts of up to 60, so a page, a second tab and the EVM reads still fit. A
 * request over the budget waits its turn rather than being sent. A node that answers 429 is left alone until its block
 * ends (a browser cannot read that answer, which lacks CORS headers, and sees the node as unreachable instead).
 */
export const NODE_BUDGET = { burst: 60, perSecond: 4 } as const;
interface Bucket {
  tokens: number;
  at: number;
  tail: Promise<void>;
  blockedUntil: number;
  /** Reads waiting for their turn. */
  waitingReads: number;
}
const buckets = new Map<string, Bucket>();

function bucketOf(node: ChainNode): Bucket {
  let b = buckets.get(node.rpc);
  if (!b) {
    b = { tokens: NODE_BUDGET.burst, at: Date.now(), tail: Promise.resolve(), blockedUntil: 0, waitingReads: 0 };
    buckets.set(node.rpc, b);
  }
  return b;
}

/**
 * Wait for this node's budget to allow one more request (requests leave in the order they asked). A batch whose reads
 * have all given up by its turn, or while it waits, leaves the line without spending a token: a burst of reads that
 * timed out must not hold up the reads that come after it.
 */
function admit(node: ChainNode, dead: () => boolean): Promise<void> {
  const b = bucketOf(node);
  const turn = b.tail.then(async () => {
    for (;;) {
      if (dead()) return;
      const now = Date.now();
      b.tokens = Math.min(NODE_BUDGET.burst, b.tokens + ((now - b.at) / 1000) * NODE_BUDGET.perSecond);
      b.at = now;
      if (b.tokens >= 1) break;
      await new Promise((r) => setTimeout(r, Math.ceil(((1 - b.tokens) / NODE_BUDGET.perSecond) * 1000)));
    }
    b.tokens -= 1;
  });
  b.tail = turn;
  return turn;
}

/** Forget every budget, cached snapshot and noted write (tests: each case starts from a fresh program). */
export function resetNodeState(): void {
  buckets.clear();
  lastWriteBlock = 0n;
  caches.ask = undefined;
  caches.never = undefined;
}

async function send(node: ChainNode, queued: Pending[]): Promise<void> {
  let batch = queued;
  const fail = (e: unknown) => {
    for (const p of batch) p.reject(e);
  };
  const b = bucketOf(node);
  if (Date.now() < b.blockedUntil) {
    fail(new Unreachable("the node is limiting this address for a moment"));
    return;
  }
  // Reads that gave up while waiting (their deadline passed) are not sent, and use no budget; with none left, nothing is.
  const dead = () => batch.every((p) => p.settled());
  await admit(node, dead);
  if (dead()) return;
  const live = batch.filter((p) => !p.settled());
  if (live.length === 0) return;
  for (const p of live) {
    p.sent = true;
    p.leave();
  }
  batch = live;
  let res: Response;
  try {
    res = await globalThis.fetch(node.rpc, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(batch.map((p) => ({ jsonrpc: "2.0", id: p.id, method: p.method, params: p.params }))),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (e) {
    fail(new Unreachable((e as Error).message));
    return;
  }
  // A proxy's refusal or outage page is the node not being reachable, not an answer.
  if (!res.ok) {
    if (res.status === 429) {
      const after = Number(res.headers.get("retry-after"));
      b.blockedUntil = Date.now() + (Number.isFinite(after) && after > 0 ? Math.min(after, 120) : 60) * 1000;
    }
    fail(new Unreachable(`HTTP ${String(res.status)}`));
    return;
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    fail(new Unreachable("not JSON"));
    return;
  }
  // CometBFT answers a batch of one with a bare object rather than a list of one. Anything that is not an answer
  // object (null, a number, a string) is ignored, so its request counts as unanswered: refused, never hung.
  const items: unknown[] = Array.isArray(body) ? body : [body];
  const byId = new Map<number, { result?: unknown; error?: unknown }>();
  for (const item of items) {
    if (typeof item !== "object" || item === null) continue;
    const a = item as { id?: unknown; result?: unknown; error?: unknown };
    if (typeof a.id === "number") byId.set(a.id, a);
  }
  for (const p of batch) {
    const a = byId.get(p.id);
    if (!a) p.reject(new Error("the node left a request unanswered"));
    else if (a.result === undefined) p.reject(new Error(`the node answered with an error: ${JSON.stringify(a.error)}`));
    else p.resolve(a.result);
  }
}

/** Ask once, and once more after a pause. */
async function twice<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    if (e instanceof Busy) throw e; // asking again would only add to the queue
    await new Promise((r) => setTimeout(r, 1500));
    return f();
  }
}

interface Head {
  height: bigint;
  time: number;
}
async function headOf(node: ChainNode): Promise<Head> {
  const s = await rpc<{ sync_info: { latest_block_height: string; latest_block_time: string } }>(node, "status", {});
  const time = Date.parse(s.sync_info.latest_block_time);
  // A head with no readable time is not a head: the caller treats this node as misbehaving.
  if (!Number.isFinite(time)) throw new Error("the node gave no readable block time");
  return { height: BigInt(s.sync_info.latest_block_height), time };
}
async function blockAt(node: ChainNode, height: bigint): Promise<{ hash: string; time: string }> {
  const h = height.toString();
  const r = await rpc<{ block_metas: { block_id: { hash: string }; header: { time: string } }[] }>(node, "blockchain", {
    minHeight: h,
    maxHeight: h,
  });
  const meta = r.block_metas[0];
  if (!meta?.block_id.hash || !meta.header.time) throw new Error("no block at that height");
  return { hash: meta.block_id.hash, time: meta.header.time };
}

/** Asks the person whether to go on with one node; resolves true only on a clear yes. Unset: refuse. */
let askOneNode: ((q: { missing: string }) => Promise<boolean>) | undefined;
export function setOneNodeConsent(ask: ((q: { missing: string }) => Promise<boolean>) | undefined): void {
  askOneNode = ask;
}

/**
 * The block of the last transaction this program sent and saw mined: reads wait for both nodes to reach it, so a
 * read straight after a write never shows the state from before it.
 */
let lastWriteBlock = 0n;
export function noteWriteBlock(block: bigint): void {
  if (block > lastWriteBlock) lastWriteBlock = block;
  caches.ask = undefined;
  caches.never = undefined;
  writes++;
}

let writes = 0;
/** Counts this program's own writes, so a short-lived read cache can tell it is out of date (capsules.ts). */
export const writeSerial = (): number => writes;

export interface Snapshot {
  height: bigint;
  /** The block's own time, in seconds, as both nodes report it with the same block hash: the chain's clock. */
  time: bigint;
  check: NodeCheck;
  /** A module query at this block on every node read; answers must be identical. */
  abci(path: string, data: Uint8Array): Promise<Uint8Array>;
  /** A contract storage word at this block. */
  storage(contract: Address, slot: Hex): Promise<Hex>;
  /** A contract's runtime code at this block (empty: no contract there). */
  code(contract: Address): Promise<Hex>;
}

const hexOf = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function abciAt(node: ChainNode, path: string, data: Uint8Array, height: bigint): Promise<Uint8Array> {
  const r = await rpc<{ response: { code: number; log?: string; value: string | null; height: string } }>(
    node,
    "abci_query",
    { path, data: hexOf(data), height: height.toString(), prove: false },
  );
  if (r.response.code !== 0) throw new Error(`query refused (${String(r.response.code)}): ${r.response.log ?? ""}`);
  if (BigInt(r.response.height) !== height) throw new Error("the node answered at another height");
  return r.response.value ? b64(r.response.value) : new Uint8Array();
}

/** Protobuf for the EVM module's storage query: QueryStorageRequest { address = 1; key = 2 } (strings). */
function varint(n: number): number[] {
  const out: number[] = [];
  let v = n;
  while (v > 0x7f) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return out;
}
function protoString(field: number, s: string): number[] {
  const b = new TextEncoder().encode(s);
  return [(field << 3) | 2, ...varint(b.length), ...b];
}
/**
 * QueryCodeResponse { code = 1 } (bytes), the answer to the EVM module's code query, QueryCodeRequest { address = 1 }.
 * Checked on testnet: both nodes answer the same bytes, and they equal eth_getCode for the same contract.
 */
export function decodeCodeValue(b: Uint8Array): Hex {
  if (b.length === 0) return "0x";
  if (b[0] !== 0x0a) throw new Error("unexpected code answer");
  let len = 0;
  let shift = 0;
  let i = 1;
  for (; i < b.length; i++) {
    const byte = b[i] ?? 0;
    len += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) break;
    shift += 7;
  }
  if (i + 1 + len !== b.length) throw new Error("unexpected code answer");
  return `0x${hexOf(b.slice(i + 1))}`;
}

/** QueryStorageResponse { value = 1 } (a 0x string). */
export function decodeStorageValue(b: Uint8Array): Hex {
  if (b.length === 0) return pad("0x0");
  if (b[0] !== 0x0a) throw new Error("unexpected storage answer");
  let len = 0;
  let shift = 0;
  let i = 1;
  for (; i < b.length; i++) {
    const byte = b[i] ?? 0;
    len |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) break;
    shift += 7;
  }
  const s = new TextDecoder().decode(b.slice(i + 1, i + 1 + len));
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(s)) throw new Error("unexpected storage value");
  return pad(s.toLowerCase() as Hex, { size: 32 });
}
export const encodeStorageRequest = (contract: Address, slot: Hex): Uint8Array =>
  new Uint8Array([...protoString(1, contract), ...protoString(2, slot)]);

/**
 * How a read may go when one node cannot be reached: "ask" the person (the default), or "never", for work nobody is
 * watching (a guardian's background hand-over pass), which then waits for both nodes instead.
 */
export interface ReadOpts {
  oneNode?: "ask" | "never";
}

const caches: Record<"ask" | "never", { at: number; snap: Promise<Snapshot> } | undefined> = {
  ask: undefined,
  never: undefined,
};
const CACHE_MS = 1500;

/** A pinned view of the chain on both nodes, shared for a moment so one screen's reads cost one set of requests. */
export function snapshot(opts: ReadOpts = {}): Promise<Snapshot> {
  const mode = opts.oneNode ?? "ask";
  const now = Date.now();
  const hit = caches[mode];
  if (hit && now - hit.at < CACHE_MS) return hit.snap;
  const snap = takeSnapshot(NODES, mode);
  caches[mode] = { at: now, snap };
  snap.catch(() => {
    if (caches[mode]?.snap === snap) caches[mode] = undefined;
  });
  return snap;
}

/** A snapshot over the given nodes, never shared (tests, and anything that must not reuse a recent one). */
export async function takeSnapshot(nodes: readonly ChainNode[], mode: "ask" | "never" = "ask"): Promise<Snapshot> {
  for (let wait = 0; ; wait++) {
    const heads = await Promise.all(
      nodes.map((n) =>
        twice(() => headOf(n)).then(
          (h) => ({ node: n, head: h, unreachable: false, busy: false }),
          (e: unknown) => ({ node: n, head: null, unreachable: e instanceof Unreachable, busy: e instanceof Busy }),
        ),
      ),
    );
    // A node that answers, but not with a head, is misbehaving, not down: refuse rather than drop it.
    // Congestion here is nobody's fault: say so, rather than call a node down or lying.
    if (heads.some((h) => h.busy)) throw busy();
    if (heads.some((h) => !h.head && !h.unreachable)) throw disagree();
    const live = heads.flatMap((h) => (h.head ? [{ node: h.node, head: h.head }] : []));
    if (live.length === 0) throw unreachable();
    let height: bigint;
    let check: NodeCheck;
    if (live.length === nodes.length) {
      const hs = live.map((l) => l.head.height);
      const lo = hs.reduce((m, h) => (h < m ? h : m));
      const hi = hs.reduce((m, h) => (h > m ? h : m));
      if (hi - lo > MAX_HEAD_SKEW) throw disagree(); // one node is far behind, ahead, or lying about where it is
      height = lo;
      check = { nodes: 2, height };
    } else {
      const only = live[0];
      if (!only) throw unreachable();
      const missing = nodes.find((n) => n !== only.node)?.name ?? "the other node";
      if (mode === "never" || !askOneNode || !(await askOneNode({ missing }))) throw oneNodeOnly(missing);
      if (Math.abs(Date.now() - only.head.time) > ONE_NODE_MAX_AGE_MS)
        throw new ChainError(
          "NETWORK",
          "The one QoreChain node that answered has no recent block, so its answers cannot be used. Nothing was sealed.",
          { detail: "STALE_NODE" },
        );
      height = only.head.height;
      check = { nodes: 1, height, missing };
    }
    // Read after write: wait (about 10 s at most) until the nodes have the block of this program's last transaction.
    // That block number came from one EVM node's receipt, so it is believed only near the nodes' own heads. A wait that
    // runs out refuses: reading the block before the write would show the person a state their own change replaced.
    const top = live.reduce((m, l) => (l.head.height > m ? l.head.height : m), 0n);
    // A block number far beyond both heads (a lying relay or EVM node) is not waited for at all.
    if (lastWriteBlock > top + MAX_HEAD_SKEW) lastWriteBlock = 0n;
    if (height < lastWriteBlock) {
      if (wait < 20) {
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }
      throw new ChainError(
        "NETWORK",
        "QoreChain's nodes have not caught up with your last change yet, so nothing was read. Try again in a moment.",
        { detail: "BEHIND_WRITE" },
      );
    }
    const readers = live.map((l) => l.node);
    // Same chain: every node reports the same block, with the same hash and time, at this height.
    const blocks = await Promise.all(readers.map((n) => twice(() => blockAt(n, height)))).catch((e: unknown) => {
      throw e instanceof Busy ? busy() : disagree();
    });
    const block = blocks[0];
    if (!block || blocks.some((b) => b.hash !== block.hash || b.time !== block.time)) throw disagree();
    const time = BigInt(Math.floor(Date.parse(block.time) / 1000));
    const answered = new Map<string, Promise<Uint8Array>>();
    const ask = async (path: string, data: Uint8Array) => {
      // A node that gave its head must answer the query too: failing it now is not being "down".
      const answers = await Promise.all(readers.map((n) => twice(() => abciAt(n, path, data, height)))).catch(
        (e: unknown) => {
          throw e instanceof Busy ? busy() : disagree();
        },
      );
      const first = answers[0] ?? new Uint8Array();
      if (answers.some((a) => hexOf(a) !== hexOf(first))) throw disagree();
      return first;
    };
    // The same question at the same block always has the same answer: ask each node once per snapshot.
    const abci = (path: string, data: Uint8Array) => {
      const key = `${path} ${hexOf(data)}`;
      let p = answered.get(key);
      if (!p) {
        p = ask(path, data);
        answered.set(key, p);
        p.catch(() => answered.delete(key));
      }
      return p;
    };
    return {
      height,
      time,
      check,
      abci,
      storage: async (contract, slot) =>
        decodeStorageValue(await abci("/cosmos.evm.vm.v1.Query/Storage", encodeStorageRequest(contract, slot))),
      code: async (contract) =>
        decodeCodeValue(await abci("/cosmos.evm.vm.v1.Query/Code", new Uint8Array(protoString(1, contract)))),
    };
  }
}

/** A committed transaction as both nodes report it. */
export interface CommittedTx {
  hash: string;
  height: bigint;
  /** The transaction's result code (0: it succeeded). */
  code: number;
  /** The exact committed bytes (a TxRaw), which hash to `hash`. */
  bytes: Uint8Array;
  /** The block's own time, as both nodes report it with the same block hash. */
  time: Date;
}

/**
 * A committed transaction read on both nodes (CometBFT `tx`), for decisions that release something, such as handing
 * a buyer their product keys once QoreChain shows the payment. Both nodes must return the identical bytes, height and
 * result, the bytes must hash to the id asked for, and both must report the same block there. A node that has not seen
 * it yet means "not yet" (null), never "paid"; a node that cannot be reached means no decision now (it throws).
 */
export async function committedTx(hash: string): Promise<CommittedTx | null> {
  const want = hash.replace(/^0x/i, "").toUpperCase();
  if (!/^[0-9A-F]{64}$/.test(want)) return null;
  const answers = await Promise.all(
    NODES.map((n) =>
      // JSON-RPC takes the hash's bytes as base64 (the 0x form is for the URL form only); checked live 2026-11-29.
      rpc<{ hash: string; height: string; tx_result: { code: number }; tx: string }>(n, "tx", {
        hash: btoa(String.fromCharCode(...hexToBytes(`0x${want}`))),
        prove: false,
      }).catch((e: unknown) => {
        if (e instanceof Unreachable || e instanceof Busy) throw asChainError(e);
        if (/not found/i.test((e as Error).message)) return null;
        throw disagree();
      }),
    ),
  );
  const [a, b] = answers;
  if (!a || !b) return null;
  if (a.height !== b.height || a.tx !== b.tx || a.tx_result.code !== b.tx_result.code) throw disagree();
  const bytes = b64(a.tx);
  if (sha256(bytes).slice(2).toUpperCase() !== want) throw disagree();
  const height = BigInt(a.height);
  const [x, y] = await Promise.all(NODES.map((n) => twice(() => blockAt(n, height)))).catch((e: unknown) => {
    throw asChainError(e);
  });
  if (!x || !y || x.hash !== y.hash || x.time !== y.time) throw disagree();
  return { hash: want, height, code: a.tx_result.code, bytes, time: new Date(x.time) };
}

/** One node's answer to a query at its own latest block. */
export interface LatestAnswer {
  node: string;
  code: number;
  log: string;
  value: Uint8Array;
  height: bigint;
}

/**
 * One query at each node's latest block, for reads that decide nothing about anyone else: an account's own number and
 * sequence before it signs. Not pinned to a shared block (the newest answer is the useful one); a node that cannot be
 * reached is left out, and if neither answers this throws. A query the chain refuses (a missing account, code 22
 * "NotFound") comes back inside a 200, so a browser logs no failed request for it.
 */
export async function latestAnswers(path: string, data: Uint8Array): Promise<LatestAnswer[]> {
  const settled = await Promise.allSettled(
    NODES.map((n) =>
      rpc<{ response: { code: number; log?: string; value: string | null; height: string } }>(n, "abci_query", {
        path,
        data: hexOf(data),
        prove: false,
      }).then((r) => ({
        node: n.name,
        code: r.response.code,
        log: r.response.log ?? "",
        value: r.response.value ? b64(r.response.value) : new Uint8Array(),
        height: BigInt(r.response.height),
      })),
    ),
  );
  const answers = settled.flatMap((x) => (x.status === "fulfilled" ? [x.value] : []));
  if (answers.length === 0)
    throw settled.some((x) => x.status === "rejected" && x.reason instanceof Busy) ? busy() : unreachable();
  return answers;
}

/** The weaker of two checks: what can be said of a result built from more than one snapshot. */
export function weakest(a: NodeCheck, b: NodeCheck): NodeCheck {
  if (a.nodes === 1) return a;
  if (b.nodes === 1) return b;
  return a.height <= b.height ? a : b;
}

// ---- storage slots (Solidity layout, `forge inspect <Contract> storageLayout`) ------------------------------------

/** The slot of `mapping(key => ...)` declared at `slot`, for a key of `keyType`. */
export const mapSlot = (keyType: "bytes32" | "address", key: Hex, slot: bigint | Hex): Hex =>
  keccak256(
    encodeAbiParameters([{ type: keyType }, { type: "uint256" }], [
      key,
      typeof slot === "bigint" ? slot : hexToBigInt(slot),
    ] as never),
  );
export const plusSlot = (slot: Hex, n: bigint): Hex => toHex(hexToBigInt(slot) + n, { size: 32 });
/** `bytes` bytes of a storage word starting `fromByte` bytes from its least significant end (Solidity packing). */
export const bitsOf = (word: Hex, fromByte: number, bytes: number): bigint =>
  (hexToBigInt(word) >> BigInt(fromByte * 8)) & ((1n << BigInt(bytes * 8)) - 1n);
export const addressOf = (word: Hex, fromByte = 0): Address => toHex(bitsOf(word, fromByte, 20), { size: 20 });
