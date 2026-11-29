import { QueryAccountInfoResponse } from "cosmjs-types/cosmos/auth/v1beta1/query";
import { ChainError, isChainError } from "./errors";
import { latestAnswers } from "./nodes";
import { encodeAddressRequest } from "./pqcproto";
import { chainRest } from "./config";

export type Fetch = typeof globalThis.fetch;

export interface RestOpts {
  rest?: string;
  fetch?: Fetch;
  signal?: AbortSignal;
}

/** How long one read waits for QoreChain before it counts as unreachable (a hung node otherwise hangs the screen). */
export const READ_TIMEOUT_MS = 15_000;

/** fetch with a time limit, for reads and simulations only: a broadcast is never cut short, its outcome would be unknown. */
export const timedFetch: Fetch = (u, i) => {
  const limit = AbortSignal.timeout(READ_TIMEOUT_MS);
  return globalThis.fetch(u, { ...i, signal: i?.signal ? AbortSignal.any([i.signal, limit]) : limit });
};

const f = (o: RestOpts): Fetch => o.fetch ?? timedFetch;

/** GET JSON with bounded retries on network errors and 5xx (reads are safe to retry). */
export async function getJson(
  path: string,
  o: RestOpts = {},
  attempts = 3,
): Promise<{ status: number; body: unknown }> {
  const url = `${o.rest ?? chainRest()}${path}`;
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await f(o)(url, o.signal ? { signal: o.signal } : {});
      // Only these are answers: found, not found (a brand-new account), or a request the node judged malformed. A
      // refusal (403, or 429 when the public hosts are limiting this address) or an outage is not an answer, and is
      // never read as "no account" or "a balance of 0".
      if (res.ok || res.status === 404 || res.status === 400) {
        const body: unknown = await res.json().catch(() => ({}));
        return { status: res.status, body };
      }
      if (res.status === 429)
        throw new ChainError(
          "NETWORK",
          "QoreChain is limiting requests from this network for a minute. Nothing was changed. Try again shortly.",
          { detail: `HTTP 429 ${path}` },
        );
      last = new Error(`HTTP ${String(res.status)}`);
    } catch (e) {
      if (isChainError(e)) throw e;
      if (o.signal?.aborted) throw e;
      last = e;
    }
    await new Promise((r) => setTimeout(r, 400 * 2 ** i));
  }
  throw new ChainError("NETWORK", "Could not reach QoreChain. Check your connection and try again.", {
    detail: String(last),
  });
}

export interface AccountInfo {
  exists: boolean;
  accountNumber: bigint;
  sequence: bigint;
}

/**
 * An account's number and next sequence, asked of both QoreChain testnet nodes (NODES) at their latest block. The
 * `rest` option of the calls that use it does not apply here: this read always goes to those two nodes (CometBFT `abci_query`
 * for `cosmos.auth.v1beta1.Query/AccountInfo`, decoded with the cosmjs-types codec). Not REST: REST answers a brand-new
 * account with a 404, which every browser logs as a failed request; here "not found" is code 22 inside a 200. The
 * newest sequence wins, so a node a block behind after a send does not hand back a used one.
 */
export async function accountInfo(address: string): Promise<AccountInfo> {
  const answers = await latestAnswers(ACCOUNT_INFO, encodeAddressRequest(address));
  let best: AccountInfo | null = null;
  for (const a of answers) {
    if (a.code !== 0) continue;
    const info = QueryAccountInfoResponse.decode(a.value).info;
    if (!info) continue;
    const next = { exists: true, accountNumber: info.accountNumber, sequence: info.sequence };
    if (!best || next.sequence > best.sequence) best = next;
  }
  if (best) return best;
  if (answers.some((a) => a.code === NOT_FOUND || /NotFound/.test(a.log)))
    return { exists: false, accountNumber: 0n, sequence: 0n };
  throw new ChainError("NETWORK", "Could not read this account from QoreChain. Nothing was sent.", {
    detail: answers.map((a) => `${a.node}: ${String(a.code)} ${a.log}`).join("; "),
  });
}
const ACCOUNT_INFO = "/cosmos.auth.v1beta1.Query/AccountInfo";
const NOT_FOUND = 22;

export async function balanceOf(address: string, denom: string, o: RestOpts = {}): Promise<bigint> {
  const { body: raw } = await getJson(
    `/cosmos/bank/v1beta1/balances/${address}/by_denom?denom=${encodeURIComponent(denom)}`,
    o,
  );
  const body = raw as { balance?: { amount: string } };
  return BigInt(body.balance?.amount ?? "0");
}

export interface TxResponse {
  txhash: string;
  height: string;
  code: number;
  codespace?: string;
  raw_log?: string;
  gas_used: string;
  gas_wanted: string;
  timestamp: string;
  tx?: { body?: { memo?: string; messages?: Record<string, unknown>[] } };
  events?: { type: string; attributes: { key: string; value: string }[] }[];
}

/**
 * A committed transaction by hash, or undefined while it is not committed. Asked as a search for `tx.hash`, which
 * answers 200 with an empty list until the transaction is in a block; the by-hash route answers 404 instead, which a
 * browser polling for its own send would log as a failed request every second. Both give the identical tx_response.
 */
export async function getTx(hash: string, o: RestOpts = {}): Promise<TxResponse | undefined> {
  const want = hash.replace(/^0x/, "").toUpperCase();
  if (!/^[0-9A-F]{64}$/.test(want)) return undefined;
  const q = new URLSearchParams({ query: `tx.hash='${want}'`, limit: "1" });
  const { status, body: raw } = await getJson(`/cosmos/tx/v1beta1/txs?${q.toString()}`, o, 2);
  const body = raw as { tx_responses?: TxResponse[] };
  const tx = body.tx_responses?.[0];
  if (status !== 200 || !tx || tx.txhash.toUpperCase() !== want) return undefined;
  return tx;
}

/** Poll until committed. Throws NOT_COMMITTED (outcome unknown) after the deadline. */
export async function waitForTx(hash: string, o: RestOpts & { timeoutMs?: number } = {}): Promise<TxResponse> {
  const end = Date.now() + (o.timeoutMs ?? 60_000);
  while (Date.now() < end) {
    const tx = await getTx(hash, o).catch(() => undefined);
    if (tx) return tx;
    await new Promise((r) => setTimeout(r, 1200));
  }
  throw new ChainError("NOT_COMMITTED", "The network has not confirmed this step yet. It may still go through.", {
    moved: "unknown",
    txHash: hash,
  });
}

/** Search committed transactions by events (memos are not indexed; read them from the body). */
export async function searchTxs(
  query: string,
  o: RestOpts & { page?: number; limit?: number; orderBy?: "ORDER_BY_ASC" | "ORDER_BY_DESC" } = {},
): Promise<{ txs: TxResponse[]; total: number }> {
  const q = new URLSearchParams({
    query,
    page: String(o.page ?? 1),
    limit: String(o.limit ?? 50),
    order_by: o.orderBy ?? "ORDER_BY_DESC",
  });
  const { status, body: raw } = await getJson(`/cosmos/tx/v1beta1/txs?${q.toString()}`, o);
  const body = raw as { tx_responses?: TxResponse[]; total?: string; message?: string };
  if (status !== 200)
    throw new ChainError("NETWORK", "Could not search QoreChain transactions.", {
      detail: body.message ?? String(status),
    });
  return { txs: body.tx_responses ?? [], total: Number(body.total ?? 0) };
}

export async function latestBlock(o: RestOpts = {}): Promise<{ height: bigint; time: Date }> {
  const { body: raw } = await getJson(`/cosmos/base/tendermint/v1beta1/blocks/latest`, o);
  const body = raw as { block?: { header?: { height: string; time: string } } };
  const h = body.block?.header;
  if (!h) throw new ChainError("NETWORK", "Could not read the latest block. Check your connection and try again.");
  return { height: BigInt(h.height), time: new Date(h.time) };
}

export async function blockAt(height: bigint, o: RestOpts = {}): Promise<{ height: bigint; time: Date }> {
  const { body: raw } = await getJson(`/cosmos/base/tendermint/v1beta1/blocks/${height.toString()}`, o);
  const body = raw as { block?: { header?: { height: string; time: string } } };
  const h = body.block?.header;
  if (!h) throw new ChainError("NETWORK", "Could not read a block. Check your connection and try again.");
  return { height: BigInt(h.height), time: new Date(h.time) };
}

/** Average block time over the last `span` blocks, in seconds. */
export async function recentBlockSeconds(o: RestOpts = {}, span = 200n): Promise<number> {
  const now = await latestBlock(o);
  const then = await blockAt(now.height - span, o);
  return (now.time.getTime() - then.time.getTime()) / 1000 / Number(span);
}
