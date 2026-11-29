import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryAccountInfoResponse } from "cosmjs-types/cosmos/auth/v1beta1/query";
import { accountInfo, balanceOf, getTx } from "../src/rest";
import { NODES, resetNodeState } from "../src/nodes";
import { isUnreachable } from "../src/errors";

const ADDR = "qor1rc4djqytss4540lpgllxvanr90ktxl6vxgf054";

// ---- REST: a refusal or an outage is not an answer. Only 200, 404 and 400 are; nothing else may read as 0.
const answering = (status: number, body: unknown, headers: Record<string, string> = {}) => {
  let calls = 0;
  const fetch = () => {
    calls++;
    return Promise.resolve(new Response(JSON.stringify(body), { status, headers }));
  };
  return { o: { rest: "https://rest.test", fetch: fetch as typeof globalThis.fetch }, calls: () => calls };
};

describe("REST answers and refusals", () => {
  it("a balance of 0 is 0", async () => {
    expect(await balanceOf(ADDR, "uqor", answering(200, { balance: { denom: "uqor", amount: "0" } }).o)).toBe(0n);
  });

  it("429 from the public hosts' limit is a clear failure, asked once, never a balance of 0", async () => {
    const lim = answering(429, "error code: 1015", { "retry-after": "35" });
    const e = await balanceOf(ADDR, "uqor", lim.o).catch((x: unknown) => x);
    expect(isUnreachable(e)).toBe(true);
    expect((e as Error).message).toMatch(/limiting requests from this network/);
    expect(lim.calls()).toBe(1); // asking again inside the block would only extend it
  });

  it("403 and 5xx are tried again and then fail as 'could not reach', never as an answer", async () => {
    for (const status of [403, 500, 502]) {
      const r = answering(status, { message: "no" });
      expect(isUnreachable(await balanceOf(ADDR, "uqor", r.o).catch((x: unknown) => x))).toBe(true);
      expect(r.calls()).toBe(3);
    }
  }, 30_000);

  it("a transaction is found by a tx.hash search (200, empty until committed), never by the 404 route", async () => {
    const H = "AB".repeat(32);
    const urls: string[] = [];
    const pending = {
      rest: "https://rest.test",
      fetch: ((u: string) => {
        urls.push(u);
        return Promise.resolve(new Response(JSON.stringify({ tx_responses: [], total: "0" }), { status: 200 }));
      }) as unknown as typeof globalThis.fetch,
    };
    expect(await getTx(H, pending)).toBeUndefined();
    expect(decodeURIComponent(urls[0] ?? "")).toContain(`/cosmos/tx/v1beta1/txs?query=tx.hash='${H}'`);
    const tx = { txhash: H, height: "9", code: 0 };
    const found = answering(200, { tx_responses: [tx], total: "1" });
    expect((await getTx(`0x${H.toLowerCase()}`, found.o))?.height).toBe("9");
    // A search that answers with some other transaction is not this one.
    expect(await getTx(H, answering(200, { tx_responses: [{ ...tx, txhash: "CD".repeat(32) }] }).o)).toBeUndefined();
  });
});

// ---- the account read: both nodes' ABCI at their latest block.
type Node = { state: "found"; seq: bigint } | { state: "missing" } | { state: "down" } | { state: "refused" };
let nodes: Node[] = [];
const encoded = (seq: bigint) =>
  Buffer.from(
    QueryAccountInfoResponse.encode({
      info: { address: ADDR, accountNumber: 15853n, sequence: seq },
    }).finish(),
  ).toString("base64");

beforeEach(() => {
  resetNodeState();
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const n = nodes[NODES.findIndex((x) => x.rpc === url)];
      if (!n || n.state === "down") return Promise.reject(new TypeError("fetch failed"));
      const qs = [JSON.parse(typeof init?.body === "string" ? init.body : "[]") as { id: number; method: string }]
        .flat()
        .map((q) => ({
          jsonrpc: "2.0",
          id: q.id,
          result: {
            response:
              n.state === "found"
                ? { code: 0, log: "", value: encoded(n.seq), height: "100" }
                : n.state === "missing"
                  ? {
                      code: 22,
                      log: `rpc error: code = NotFound desc = account ${ADDR} not found`,
                      value: null,
                      height: "100",
                    }
                  : { code: 1, log: "internal", value: null, height: "100" },
          },
        }));
      return Promise.resolve(new Response(JSON.stringify(qs.length === 1 ? qs[0] : qs), { status: 200 }));
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

describe("accountInfo over both nodes", () => {
  it("takes the newest sequence when one node is a block behind after a send", async () => {
    nodes = [
      { state: "found", seq: 729n },
      { state: "found", seq: 730n },
    ];
    expect(await accountInfo(ADDR)).toEqual({ exists: true, accountNumber: 15853n, sequence: 730n });
  });

  it("a brand-new account is 'does not exist' (NotFound inside a 200), not a failure", async () => {
    nodes = [{ state: "missing" }, { state: "missing" }];
    expect((await accountInfo(ADDR)).exists).toBe(false);
  });

  it("a node that has not seen the account yet does not hide it", async () => {
    nodes = [{ state: "missing" }, { state: "found", seq: 1n }];
    expect(await accountInfo(ADDR)).toMatchObject({ exists: true, sequence: 1n });
  });

  it("one node down: the other's answer is used; both down: could not reach", async () => {
    nodes = [{ state: "down" }, { state: "found", seq: 5n }];
    expect((await accountInfo(ADDR)).sequence).toBe(5n);
    nodes = [{ state: "down" }, { state: "down" }];
    expect(isUnreachable(await accountInfo(ADDR).catch((x: unknown) => x))).toBe(true);
  });

  it("a refused query is a failure, never 'does not exist'", async () => {
    nodes = [{ state: "refused" }, { state: "refused" }];
    await expect(accountInfo(ADDR)).rejects.toThrow(/Could not read this account/);
  });
});
