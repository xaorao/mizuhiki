/**
 * Two fake CometBFT nodes for xvmEvents tests: they answer `status` and `tx_search` over JSON-RPC POST exactly as the
 * public nodes do (shapes taken from the real answers saved in test/vectors/xvm-tx-search-commit.json), from a list of
 * transactions the test builds. A node can be made to disagree, to be down, or to answer with an error.
 */
import { TxBody, TxRaw } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import { qorechainTypes } from "@qorechain/sdk";
import { bytesToHex, hexToBytes, sha256, type Address, type Hex } from "viem";

interface Codec {
  fromPartial(v: Record<string, unknown>): Record<string, unknown>;
  encode(v: Record<string, unknown>): { finish(): Uint8Array };
}
const crossVm = (qorechainTypes as unknown as { crossvm: { MsgCrossVMCall: Codec } }).crossvm.MsgCrossVMCall;

export const SENDER = "qor1szl40n4ty089rg9wcg0tgrhmeeyjeywjgr4y6c";

export interface Attr {
  key: string;
  value: string;
  index: boolean;
}
export interface Ev {
  type: string;
  attributes: Attr[];
}
export interface Tx {
  hash: string;
  height: bigint;
  index: number;
  code: number;
  bytes: Uint8Array;
  events: Ev[];
}

const ev = (type: string, a: Record<string, string>): Ev => ({
  type,
  attributes: Object.entries(a).map(([key, value]) => ({ key, value, index: true })),
});

export interface Msg {
  /** The target as the sender wrote it (the chain keeps it as written). */
  to: string;
  data: Hex;
  sender?: string;
  /** The response event's status; `null` leaves the response out. */
  status?: string | null;
  async?: boolean;
  /** The body's message type (default MsgCrossVMCall). */
  typeUrl?: string;
  /** Request attributes that differ from the body (a nested request names another sender). */
  eventSender?: string;
  targetVm?: string;
}

let counter = 0;

/** A native transaction of cross-VM calls, with the events the chain writes for them. */
export function nativeTx(o: { height: bigint; index: number; code?: number; msgs: Msg[]; memo?: string }): Tx {
  const messages = o.msgs.map((m) => {
    if (m.typeUrl && m.typeUrl !== "/qorechain.crossvm.v1.MsgCrossVMCall")
      return { typeUrl: m.typeUrl, value: new Uint8Array([1, 2, 3]) };
    const value = crossVm
      .encode(
        crossVm.fromPartial({
          sender: m.sender ?? SENDER,
          sourceVm: "cosmwasm",
          targetVm: "evm",
          targetContract: m.to,
          payload: hexToBytes(m.data),
          funds: [],
          async: m.async ?? false,
        }),
      )
      .finish();
    return { typeUrl: "/qorechain.crossvm.v1.MsgCrossVMCall", value };
  });
  const bodyBytes = TxBody.encode(TxBody.fromPartial({ messages, memo: o.memo ?? `n${String(counter++)}` })).finish();
  const bytes = TxRaw.encode(
    TxRaw.fromPartial({ bodyBytes, authInfoBytes: new Uint8Array(), signatures: [] }),
  ).finish();
  const events: Ev[] = [];
  o.msgs.forEach((m, i) => {
    const id = `${o.height.toString(16)}${String(o.index)}${String(i)}`.padStart(32, "0");
    events.push(
      ev("message", {
        action: "/qorechain.crossvm.v1.MsgCrossVMCall",
        sender: SENDER,
        module: "crossvm",
        msg_index: String(i),
      }),
      ev("crossvm_request", {
        message_id: id,
        source_vm: "native",
        target_vm: m.targetVm ?? "evm",
        target_contract: m.to,
        sender: m.eventSender ?? m.sender ?? SENDER,
        msg_index: String(i),
      }),
    );
    if (m.status !== null)
      events.push(ev("crossvm_response", { message_id: id, status: m.status ?? "executed", msg_index: String(i) }));
  });
  return {
    hash: sha256(bytes).slice(2).toUpperCase(),
    height: o.height,
    index: o.index,
    code: o.code ?? 0,
    bytes,
    events: o.code ? [] : events,
  };
}

/** An EVM-lane transaction as CometBFT holds it: the `ethereum_tx` event names its Ethereum hash. */
export function evmTx(o: { height: bigint; index: number; ethHash: Hex }): Tx {
  const bytes = new Uint8Array([9, 9, 9, ...hexToBytes(o.ethHash)]);
  return {
    hash: sha256(bytes).slice(2).toUpperCase(),
    height: o.height,
    index: o.index,
    code: 0,
    bytes,
    events: [ev("ethereum_tx", { ethereumTxHash: o.ethHash.toLowerCase(), txIndex: "0" })],
  };
}

const wire = (t: Tx) => ({
  hash: t.hash,
  height: t.height.toString(),
  index: t.index,
  tx_result: {
    code: t.code,
    data: "",
    log: "",
    info: "",
    gas_wanted: "1",
    gas_used: "1",
    events: t.events,
    codespace: "",
  },
  tx: btoa(String.fromCharCode(...t.bytes)),
});

export interface FakeNode {
  url: string;
  txs: Tx[];
  head: bigint;
  /** The head's time (ms); default now. */
  headTime?: number;
  down?: boolean;
  /** Replace the answer to a tx_search (to make this node disagree). */
  tamper?: (txs: ReturnType<typeof wire>[]) => ReturnType<typeof wire>[];
  /** Answer every request with a JSON-RPC error. */
  error?: boolean;
  /** Every request seen, as `method query?` */
  seen: string[];
}

export const fakeNode = (url: string, txs: Tx[], head: bigint): FakeNode => ({ url, txs, head, seen: [] });

const matchCrossvm =
  /^crossvm_request\.target_contract='([^']+)'(?: AND tx\.height>=(\d+))?(?: AND tx\.height<=(\d+))?$/;
const matchEth = /^ethereum_tx\.ethereumTxHash='(0x[0-9a-f]+)'$/;

function answer(n: FakeNode, method: string, params: Record<string, unknown>): unknown {
  if (method === "status")
    return {
      sync_info: {
        latest_block_height: n.head.toString(),
        latest_block_time: new Date(n.headTime ?? Date.now()).toISOString(),
      },
    };
  if (method !== "tx_search") throw new Error(`unexpected ${method}`);
  const query = String(params["query"]);
  const page = Number(params["page"] ?? "1");
  const per = Number(params["per_page"] ?? "30");
  let hits: Tx[];
  const c = matchCrossvm.exec(query);
  const e = matchEth.exec(query);
  if (c) {
    const [, target, lo, hi] = c;
    hits = n.txs.filter(
      (t) =>
        t.events.some(
          (x) =>
            x.type === "crossvm_request" && x.attributes.some((a) => a.key === "target_contract" && a.value === target),
        ) &&
        (lo === undefined || t.height >= BigInt(lo)) &&
        (hi === undefined || t.height <= BigInt(hi)),
    );
  } else if (e) {
    const [, h] = e;
    hits = n.txs.filter((t) =>
      t.events.some(
        (x) => x.type === "ethereum_tx" && x.attributes.some((a) => a.key === "ethereumTxHash" && a.value === h),
      ),
    );
  } else throw new Error(`unexpected query ${query}`);
  hits.sort((a, b) => (a.height === b.height ? a.index - b.index : a.height < b.height ? -1 : 1));
  const pages = Math.max(1, Math.ceil(hits.length / per));
  if (page < 1 || page > pages)
    throw new Error(`page should be within [1, ${String(pages)}] range, given ${String(page)}`);
  let txs = hits.slice((page - 1) * per, page * per).map(wire);
  if (n.tamper) txs = n.tamper(txs);
  return { txs, total_count: String(hits.length) };
}

/** A `fetch` that serves the given nodes by URL. */
export function fakeFetch(...nodes: FakeNode[]): typeof globalThis.fetch {
  return (url: string | URL | Request, init?: RequestInit) => {
    const u = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    const n = nodes.find((x) => x.url === u);
    if (!n || n.down) return Promise.reject(new TypeError("fetch failed"));
    const body = JSON.parse(init?.body as string) as { id: number; method: string; params: Record<string, unknown> };
    const q = body.params["query"];
    n.seen.push(`${body.method} ${typeof q === "string" ? q : ""}`);
    if (n.error)
      return Promise.resolve(
        Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32603, message: "Internal error" } }),
      );
    try {
      return Promise.resolve(
        Response.json({ jsonrpc: "2.0", id: body.id, result: answer(n, body.method, body.params) }),
      );
    } catch (e) {
      return Promise.resolve(
        Response.json({
          jsonrpc: "2.0",
          id: body.id,
          error: { code: -32603, message: "Internal error", data: (e as Error).message },
        }),
      );
    }
  };
}

export const hexOfBytes = bytesToHex;
export type { Address };
