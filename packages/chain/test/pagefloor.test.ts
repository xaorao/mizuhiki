import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toHex, type Address, type Hex } from "viem";
import { pageFloor, PAGE_FLOOR_SCOPE } from "../src/pagefloor";
import { ANCHOR_SLOTS, noteKey } from "../src/notes";
import { NODES, mapSlot, noteWriteBlock, plusSlot, resetNodeState } from "../src/nodes";

// The page floor (pagefloor.ts) on fake nodes: entries 1, 2, 3... read in order until the first missing one, the
// highest recorded page version wins, and an owner with no entries has floor 0.
const OWNER: Address = "0x1111111111111111111111111111111111111111";
const NOW = new Date().toISOString();
let entries: number[] = []; // the page version in each recorded entry, in order
const words = new Map<string, Hex>();
const word = (n: bigint): Hex => toHex(n, { size: 32 });
const storageValue = (w: Hex) => {
  const b = new TextEncoder().encode(w);
  return Buffer.from([0x0a, b.length, ...b]).toString("base64");
};

beforeEach(() => {
  resetNodeState();
  noteWriteBlock(0n);
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!NODES.some((n) => n.rpc === url)) return Promise.reject(new TypeError("fetch failed"));
      words.clear();
      entries.forEach((v, i) => {
        const base = mapSlot(
          "address",
          OWNER,
          mapSlot("bytes32", noteKey(OWNER, PAGE_FLOOR_SCOPE, BigInt(i + 1)), ANCHOR_SLOTS.anchors),
        );
        words.set(base.toLowerCase(), word(1_800_000_000n | (100n << 64n))); // at, blockNumber
        words.set(plusSlot(base, 1n).toLowerCase(), word(BigInt(v))); // kind: the page version
      });
      const asked = [
        JSON.parse(typeof init?.body === "string" ? init.body : "[]") as {
          id: number;
          method: string;
          params: Record<string, string>;
        },
      ].flat();
      const out = asked.map((q) => {
        if (q.method === "status")
          return { id: q.id, result: { sync_info: { latest_block_height: "100", latest_block_time: NOW } } };
        if (q.method === "blockchain")
          return { id: q.id, result: { block_metas: [{ block_id: { hash: "H" }, header: { time: NOW } }] } };
        const text = Buffer.from(q.params["data"] ?? "", "hex").toString("utf8");
        const slot = (/0x[0-9a-fA-F]{64}/.exec(text)?.[0] ?? "").toLowerCase();
        const value = storageValue(words.get(slot) ?? word(0n));
        return { id: q.id, result: { response: { code: 0, value, height: "100" } } };
      });
      return Promise.resolve(new Response(JSON.stringify(out.length === 1 ? out[0] : out), { status: 200 }));
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

describe("page floor", () => {
  it("an owner who never revoked anything has floor 0", async () => {
    entries = [];
    expect(await pageFloor(OWNER)).toEqual({ version: 0, entries: 0 });
  });

  it("is the highest version among the entries, read in order to the first gap", async () => {
    entries = [5, 9, 7];
    expect(await pageFloor(OWNER)).toEqual({ version: 9, entries: 3 });
  });

  it("reads past one batch of eight", async () => {
    entries = Array.from({ length: 11 }, (_, i) => i + 1);
    expect(await pageFloor(OWNER)).toEqual({ version: 11, entries: 11 });
  });
});
