import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeAbiParameters, keccak256, type Hex } from "viem";
import {
  MAX_HEAD_SKEW,
  NODE_BUDGET,
  addressOf,
  bitsOf,
  decodeStorageValue,
  encodeStorageRequest,
  mapSlot,
  noteWriteBlock,
  plusSlot,
  resetNodeState,
  setOneNodeConsent,
  takeSnapshot,
  weakest,
  type ChainNode,
} from "../src/nodes";
import { isChainError } from "../src/errors";

// Two fake CometBFT nodes behind the real code (fetch, routed by host): /status, /blockchain and /abci_query.
const nodes: ChainNode[] = [
  { name: "node 1", rpc: "https://one.test" },
  { name: "node 2", rpc: "https://two.test" },
];
const CONTRACT = "0x00000000000000000000000000000000000000aa";
const SLOT: Hex = `0x${"11".repeat(32)}`;

interface FakeNode {
  head: () => bigint;
  time?: string;
  /** "down": the host cannot be reached; "garbage": it answers, but not with a head. */
  state?: "up" | "down" | "garbage" | "limited";
  hashAt?: (h: bigint) => string;
  /** The storage word this node holds at a height. */
  word: (h: bigint) => string;
  /** Fails queries (after answering its head). */
  failQueries?: boolean;
  /** Answers every batch with nulls in place of answers. */
  nulls?: boolean;
  blockTime?: (h: bigint) => string;
}
let fakes: Record<string, FakeNode>;
const queried: { host: string; height: string }[] = [];
/** Requests per batch POST, to see reads made together go together. */
const batches: number[] = [];
/** POSTs that reached each fake host. */
const posts = new Map<string, number>();

const storageAnswer = (word: string) => {
  const s = new TextEncoder().encode(word);
  return btoa(String.fromCharCode(0x0a, s.length, ...s));
};

beforeEach(() => {
  queried.length = 0;
  batches.length = 0;
  posts.clear();
  resetNodeState();
  setOneNodeConsent(undefined);
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const f = fakes[url.host];
      if (!f || f.state === "down") return Promise.reject(new TypeError("fetch failed"));
      posts.set(url.host, (posts.get(url.host) ?? 0) + 1);
      if (f.state === "limited")
        return Promise.resolve(new Response("error code: 1015", { status: 429, headers: { "retry-after": "35" } }));
      const batch = JSON.parse(typeof init?.body === "string" ? init.body : "[]") as {
        id: number;
        method: string;
        params: Record<string, string>;
      }[];
      batches.push(batch.length);
      const answer = (q: (typeof batch)[number]): unknown => {
        if (f.state === "garbage") return { error: "no" };
        if (q.method === "status")
          return {
            result: {
              sync_info: {
                latest_block_height: f.head().toString(),
                latest_block_time: f.time ?? new Date().toISOString(),
              },
            },
          };
        if (q.method === "blockchain") {
          const h = BigInt(q.params["minHeight"] ?? "0");
          return {
            result: {
              block_metas: [
                {
                  block_id: { hash: f.hashAt?.(h) ?? `HASH${h.toString()}` },
                  header: { time: f.blockTime?.(h) ?? "2026-11-29T14:48:42.304451991Z" },
                },
              ],
            },
          };
        }
        if (q.method === "abci_query") {
          const height = q.params["height"] ?? "";
          queried.push({ host: url.host, height });
          if (f.failQueries) return { result: { response: { code: 1, log: "no", value: null, height: "0" } } };
          return { result: { response: { code: 0, value: storageAnswer(f.word(BigInt(height))), height } } };
        }
        return { error: "unknown method" };
      };
      const out = f.nulls
        ? batch.map(() => null)
        : batch.map((q) => ({ jsonrpc: "2.0", id: q.id, ...(answer(q) as object) }));
      // CometBFT answers a batch of one with the bare object.
      return Promise.resolve(new Response(JSON.stringify(out.length === 1 ? out[0] : out), { status: 200 }));
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const WORD = `0x${"00".repeat(12)}${"ab".repeat(20)}`;
const at = (h: bigint) => () => h;
const read = async () => {
  const s = await takeSnapshot(nodes);
  return { value: await s.storage(CONTRACT, SLOT), check: s.check };
};
const detail = async () => ((await read().catch((x: unknown) => x)) as { detail?: string }).detail;

describe("takeSnapshot: both nodes at one block", () => {
  it("reads both nodes at the lower of their heads, after both report the same block hash there", async () => {
    fakes = { "one.test": { head: at(105n), word: () => WORD }, "two.test": { head: at(104n), word: () => WORD } };
    expect(await read()).toEqual({
      value: `0x${"00".repeat(12)}${"ab".repeat(20)}`,
      check: { nodes: 2, height: 104n },
    });
    expect(queried).toEqual([
      { host: "one.test", height: "104" },
      { host: "two.test", height: "104" },
    ]);
  });

  it("refuses different answers at the same block", async () => {
    fakes = {
      "one.test": { head: at(100n), word: () => WORD },
      "two.test": { head: at(100n), word: () => `0x${"00".repeat(12)}${"cd".repeat(20)}` },
    };
    const e = await read().catch((x: unknown) => x);
    expect(isChainError(e, "REFUSED")).toBe(true);
    expect((e as { detail?: string }).detail).toBe("NODES_DISAGREE");
  });

  it("refuses a node that claims an old (or far) head, instead of reading the honest node at that height", async () => {
    // The attack: the liar says "block 10" so the honest node, asked at 10, has nothing and drops out.
    fakes = { "one.test": { head: at(10n), word: () => WORD }, "two.test": { head: at(1000n), word: () => WORD } };
    expect(await detail()).toBe("NODES_DISAGREE");
    expect(queried).toEqual([]);
    fakes = {
      "one.test": { head: at(1000n + MAX_HEAD_SKEW), word: () => WORD },
      "two.test": { head: at(1000n), word: () => WORD },
    };
    expect((await read()).check).toEqual({ nodes: 2, height: 1000n });
  });

  it("refuses nodes on different blocks at the same height", async () => {
    fakes = {
      "one.test": { head: at(100n), word: () => WORD },
      "two.test": { head: at(100n), word: () => WORD, hashAt: () => "FORK" },
    };
    expect(await detail()).toBe("NODES_DISAGREE");
  });

  it("a node that gave its head but fails the query is refused, never treated as down", async () => {
    fakes = {
      "one.test": { head: at(100n), word: () => WORD },
      "two.test": { head: at(100n), word: () => WORD, failQueries: true },
    };
    expect(await detail()).toBe("NODES_DISAGREE");
  }, 20_000);

  it("a node that answers, but not with a head, is refused, never treated as down", async () => {
    fakes = {
      "one.test": { head: at(100n), word: () => WORD },
      "two.test": { head: at(100n), word: () => WORD, state: "garbage" },
    };
    expect(await detail()).toBe("NODES_DISAGREE");
  }, 20_000);

  it("one node unreachable: refused unless the person says yes, then read on the one node and named", async () => {
    fakes = {
      "one.test": { head: at(100n), word: () => WORD },
      "two.test": { head: at(100n), word: () => WORD, state: "down" },
    };
    const e = await read().catch((x: unknown) => x);
    expect(isChainError(e, "NETWORK")).toBe(true);
    expect((e as { detail?: string }).detail).toBe("ONE_NODE");
    const asked: string[] = [];
    setOneNodeConsent((q) => {
      asked.push(q.missing);
      return Promise.resolve(false);
    });
    expect(await detail()).toBe("ONE_NODE");
    setOneNodeConsent(() => Promise.resolve(true));
    expect((await read()).check).toEqual({ nodes: 1, height: 100n, missing: "node 2" });
    expect(asked).toEqual(["node 2"]);
  }, 30_000);

  it("with one node, a stale node is refused even on a yes", async () => {
    fakes = {
      "one.test": { head: at(100n), word: () => WORD, time: new Date(Date.now() - 3600_000).toISOString() },
      "two.test": { head: at(100n), word: () => WORD, state: "down" },
    };
    setOneNodeConsent(() => Promise.resolve(true));
    expect(await detail()).toBe("STALE_NODE");
  }, 20_000);

  it("neither node reachable: refused as unreachable", async () => {
    fakes = {
      "one.test": { head: at(1n), word: () => WORD, state: "down" },
      "two.test": { head: at(1n), word: () => WORD, state: "down" },
    };
    expect(await detail()).toBe("NODES_UNREACHABLE");
  }, 20_000);

  it("after a write, waits until both nodes have its block", async () => {
    let calls = 0;
    const climbing = () => 100n + BigInt(Math.floor(calls++ / 2));
    fakes = { "one.test": { head: climbing, word: () => WORD }, "two.test": { head: climbing, word: () => WORD } };
    noteWriteBlock(102n);
    expect((await read()).check.height).toBeGreaterThanOrEqual(102n);
  }, 20_000);
});

describe("answers that are not answers", () => {
  it("a batch answered with null items is refused, not left hanging", async () => {
    fakes = { "one.test": { head: at(100n), word: () => WORD }, "two.test": { head: at(100n), word: () => WORD } };
    const snap = await takeSnapshot(nodes);
    fakes["two.test"] = { head: at(100n), word: () => WORD, nulls: true };
    const t0 = Date.now();
    const e = await snap.storage(CONTRACT, SLOT).catch((x: unknown) => x);
    expect((e as { detail?: string }).detail).toBe("NODES_DISAGREE");
    expect(Date.now() - t0).toBeLessThan(5000);
  }, 20_000);

  it("a head with no readable block time is a misbehaving node, refused", async () => {
    fakes = {
      "one.test": { head: at(100n), word: () => WORD },
      "two.test": { head: at(100n), word: () => WORD, time: "not a time" },
    };
    expect(await detail()).toBe("NODES_DISAGREE");
  });

  it("a write the nodes never reach (within the believable range) refuses instead of reading the older block", async () => {
    fakes = { "one.test": { head: at(100n), word: () => WORD }, "two.test": { head: at(100n), word: () => WORD } };
    noteWriteBlock(104n); // ahead of both heads, but close enough to be believed
    const e = await read().catch((x: unknown) => x);
    expect((e as { detail?: string }).detail).toBe("BEHIND_WRITE");
  }, 30_000);
});

describe("batching", () => {
  it("reads made together go to each node in few requests, and the same question is asked once per block", async () => {
    fakes = { "one.test": { head: at(100n), word: () => WORD }, "two.test": { head: at(100n), word: () => WORD } };
    const snap = await takeSnapshot(nodes);
    batches.length = 0;
    queried.length = 0;
    const slots = Array.from({ length: 12 }, (_, i): Hex => `0x${i.toString(16).padStart(64, "0")}`);
    await Promise.all([...slots, ...slots].map((sl) => snap.storage(CONTRACT, sl)));
    // Twelve distinct reads per node, in batches of at most ten (the most the public nodes accept).
    expect([...batches].sort((x, y) => x - y)).toEqual([2, 2, 10, 10]);
    expect(queried).toHaveLength(24);
  });
  it("a single read is answered as CometBFT answers a batch of one, a bare object", async () => {
    fakes = { "one.test": { head: at(100n), word: () => WORD }, "two.test": { head: at(100n), word: () => WORD } };
    const snap = await takeSnapshot(nodes);
    batches.length = 0;
    expect(await snap.storage(CONTRACT, SLOT)).toBe(WORD);
    expect(batches).toEqual([1, 1]);
  });
});

describe("staying inside the public nodes' limit", () => {
  it("sends no more than the burst at once; the rest wait their turn at the steady rate", async () => {
    fakes = { "one.test": { head: at(100n), word: () => WORD }, "two.test": { head: at(100n), word: () => WORD } };
    const snap = await takeSnapshot(nodes); // two requests per node so far: the head and the block
    const t0 = Date.now();
    // One read at a time, so each is its own request: the burst is spent, then requests leave at the steady rate.
    for (let i = 0; i < NODE_BUDGET.burst; i++) await snap.storage(CONTRACT, `0x${i.toString(16).padStart(64, "0")}`);
    expect(posts.get("one.test")).toBe(NODE_BUDGET.burst + 2);
    expect(Date.now() - t0).toBeGreaterThanOrEqual((2 / NODE_BUDGET.perSecond) * 1000 - 50);
  }, 20_000);

  it("a node answering 429 is left alone until its block ends, and counts as not answering", async () => {
    fakes = {
      "one.test": { head: at(100n), word: () => WORD },
      "two.test": { head: at(100n), word: () => WORD, state: "limited" },
    };
    expect(await detail()).toBe("ONE_NODE");
    const sent = posts.get("two.test") ?? 0;
    expect(await detail()).toBe("ONE_NODE");
    expect(posts.get("two.test")).toBe(sent); // not asked again while it is limiting this address
  }, 20_000);
});

describe("a queue that cannot grow", () => {
  it("reads past the waiting limit are refused at once as busy, never as a node down or lying", async () => {
    fakes = { "one.test": { head: at(100n), word: () => WORD }, "two.test": { head: at(100n), word: () => WORD } };
    const snap = await takeSnapshot(nodes);
    const slots = Array.from({ length: 1300 }, (_, i): Hex => `0x${i.toString(16).padStart(64, "0")}`);
    const results = await Promise.all(
      slots.map((sl) =>
        snap.storage(CONTRACT, sl).then(
          () => "ok",
          (e: unknown) => (e as { detail?: string }).detail,
        ),
      ),
    );
    expect(results.filter((r) => r === "BUSY").length).toBeGreaterThan(0);
    expect(results.every((r) => r === "ok" || r === "BUSY")).toBe(true);
  }, 120_000);
});

describe("reads that gave up", () => {
  it("a burst that timed out does not hold up the reads after it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      fakes = { "one.test": { head: at(100n), word: () => WORD }, "two.test": { head: at(100n), word: () => WORD } };
      const snap = await takeSnapshot(nodes);
      // 400 single reads, each flushed on its own so each is its own batch: far more than the budget sends in 30 s.
      const burst: Promise<string | undefined>[] = [];
      for (let i = 0; i < 400; i++) {
        burst.push(
          snap.storage(CONTRACT, `0x${i.toString(16).padStart(64, "0")}`).then(
            () => "ok",
            (e: unknown) => (e as { detail?: string }).detail,
          ),
        );
        await vi.advanceTimersByTimeAsync(0);
      }
      await vi.advanceTimersByTimeAsync(31_000); // past the deadline: what was still waiting has given up
      const sentBefore = posts.get("one.test") ?? 0;
      // A fresh read now goes out at once: the dead batches ahead of it leave the line without a token.
      const fresh = snap.storage(CONTRACT, `0x${"f".repeat(64)}`);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await fresh).toBe(WORD);
      expect((posts.get("one.test") ?? 0) - sentBefore).toBeLessThan(5);
      const results = await Promise.all(burst);
      expect(results.every((r) => r === "ok" || r === "BUSY" || r === "NODES_DISAGREE")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  }, 120_000);
});

describe("work nobody is watching, the chain's clock, and the read-after-write wait", () => {
  it("with oneNode 'never', one node down refuses without asking, even after a yes elsewhere", async () => {
    fakes = {
      "one.test": { head: at(100n), word: () => WORD },
      "two.test": { head: at(100n), word: () => WORD, state: "down" },
    };
    let asked = 0;
    setOneNodeConsent(() => {
      asked++;
      return Promise.resolve(true);
    });
    const e = await takeSnapshot(nodes, "never").catch((x: unknown) => x);
    expect((e as { detail?: string }).detail).toBe("ONE_NODE");
    expect(asked).toBe(0);
  }, 20_000);

  it("the chain's time is the agreed block's own time, and must match on both nodes", async () => {
    fakes = { "one.test": { head: at(100n), word: () => WORD }, "two.test": { head: at(100n), word: () => WORD } };
    expect((await takeSnapshot(nodes)).time).toBe(BigInt(Date.parse("2026-11-29T14:48:42Z") / 1000));
    fakes = {
      "one.test": { head: at(100n), word: () => WORD },
      "two.test": { head: at(100n), word: () => WORD, blockTime: () => "2027-01-01T00:00:00Z" },
    };
    expect(await detail()).toBe("NODES_DISAGREE");
  });

  it("a written block far beyond both nodes' heads is not waited for", async () => {
    fakes = { "one.test": { head: at(100n), word: () => WORD }, "two.test": { head: at(100n), word: () => WORD } };
    noteWriteBlock(10_000_000n); // as a lying EVM node's receipt might report
    expect((await read()).check.height).toBe(100n);
    noteWriteBlock(106n); // just past the skew a relay could claim: not believed either
    const t0 = Date.now();
    expect((await read()).check.height).toBe(100n);
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});

describe("storage helpers", () => {
  it("map slots follow Solidity: keccak256(abi.encode(key, slot))", () => {
    const key: Hex = `0x${"22".repeat(32)}`;
    expect(mapSlot("bytes32", key, 1n)).toBe(
      keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [key, 1n])),
    );
    expect(plusSlot(`0x${"00".repeat(31)}ff`, 1n)).toBe(`0x${"00".repeat(30)}0100`);
  });
  it("packed fields are read from the least significant end", () => {
    // owner (bytes 0-19) = 0xab…ab, epoch (bytes 20-27) = 7
    const word: Hex = `0x${"00".repeat(4)}0000000000000007${"ab".repeat(20)}`;
    expect(addressOf(word)).toBe(`0x${"ab".repeat(20)}`);
    expect(bitsOf(word, 20, 8)).toBe(7n);
  });
  it("the storage request and answer encode as the EVM module's protobuf", () => {
    const req = encodeStorageRequest(CONTRACT, SLOT);
    expect(req[0]).toBe(0x0a);
    expect(new TextDecoder().decode(req.slice(2, 2 + 42))).toBe(CONTRACT);
    const ans = Uint8Array.from(atob(storageAnswer("0x05")), (c) => c.charCodeAt(0));
    expect(decodeStorageValue(ans)).toBe(`0x${"00".repeat(31)}05`);
    expect(decodeStorageValue(new Uint8Array())).toBe(`0x${"00".repeat(32)}`);
    expect(() => decodeStorageValue(Uint8Array.of(0x0a, 2, 0x7a, 0x7a))).toThrow();
  });
  it("a recipient's check is only as strong as its weakest read", () => {
    expect(weakest({ nodes: 2, height: 9n }, { nodes: 1, height: 9n, missing: "node 2" })).toEqual({
      nodes: 1,
      height: 9n,
      missing: "node 2",
    });
    expect(weakest({ nodes: 2, height: 9n }, { nodes: 2, height: 8n })).toEqual({ nodes: 2, height: 8n });
  });
});
