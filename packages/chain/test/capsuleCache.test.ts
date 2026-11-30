import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toHex, type Hex } from "viem";
import { configureFinishedCapsules, readCapsule, readCapsuleStatus, resetCapsuleMemory } from "../src/capsules";
import { NODES, mapSlot, noteWriteBlock, plusSlot, resetNodeState, setOneNodeConsent } from "../src/nodes";

// The two capsule memories in capsules.ts, on fake nodes. A finished capsule (released or cancelled, final in
// CapsuleVault) is not read again; a live one is reused only for the caller's maxAgeMs, never after this program wrote
// anything, and never when only one node answered.
const OWNER = 0x1111111111111111111111111111111111111111n;
const word = (n: bigint): Hex => toHex(n, { size: 32 });
const capsuleWords = (status: number): Map<string, Hex> => {
  const m = new Map<string, Hex>();
  return m.set("w0", word(OWNER | (1n << 160n) | (BigInt(status) << 168n) | (1n << 176n)));
};
/** One block time for both fake nodes: two different clocks would be a disagreement, which is not under test here. */
const NOW = new Date().toISOString();
let status = 1; // armed
let node2Down = false;
let storageReads = 0;
let id: Hex = "0x01";

const answer = (slot: string): Hex => {
  const base = mapSlot("bytes32", id, 1n).toLowerCase();
  if (slot === base) return capsuleWords(status).get("w0") ?? word(0n);
  if (slot === plusSlot(base as Hex, 1n).toLowerCase()) return word(3600n); // wait 1 h
  return word(0n); // the rest, and no guardians
};
const storageValue = (w: Hex) => {
  const b = new TextEncoder().encode(w);
  return Buffer.from([0x0a, b.length, ...b]).toString("base64");
};

/** Reads within one snapshot's life share that block's answers; wait it out to see a read reach the nodes. */
const nextBlock = () => new Promise((r) => setTimeout(r, 1600));

beforeEach(() => {
  noteWriteBlock(0n); // forget the last test's snapshot
  resetNodeState();
  setOneNodeConsent(undefined);
  storageReads = 0;
  node2Down = false;
  status = 1;
  id = toHex(BigInt(Math.floor(Math.random() * 2 ** 48)), { size: 32 }); // a fresh capsule for each test
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const n = NODES.findIndex((x) => x.rpc === url);
      if (n < 0 || (n === 1 && node2Down)) return Promise.reject(new TypeError("fetch failed"));
      const asked = [
        JSON.parse(typeof init?.body === "string" ? init.body : "[]") as {
          id: number;
          method: string;
          params: Record<string, string>;
        },
      ].flat();
      const out = asked.map((q) => {
        if (q.method === "status")
          return {
            id: q.id,
            result: {
              sync_info: { latest_block_height: "100", latest_block_time: NOW },
            },
          };
        if (q.method === "blockchain")
          return {
            id: q.id,
            result: { block_metas: [{ block_id: { hash: "H100" }, header: { time: NOW } }] },
          };
        storageReads++;
        const text = Buffer.from(q.params["data"] ?? "", "hex").toString("utf8");
        const slot = (/0x[0-9a-fA-F]{64}/.exec(text)?.[0] ?? "").toLowerCase();
        return { id: q.id, result: { response: { code: 0, value: storageValue(answer(slot)), height: "100" } } };
      });
      return Promise.resolve(new Response(JSON.stringify(out.length === 1 ? out[0] : out), { status: 200 }));
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

describe("capsule reads: what is remembered, and for how long", () => {
  it("a live capsule is read again unless the caller allows a recent read", async () => {
    expect((await readCapsule(id)).status).toBe("armed");
    const once = storageReads;
    expect(once).toBeGreaterThan(0);
    await nextBlock();
    await readCapsule(id); // no maxAgeMs: always read
    expect(storageReads).toBe(2 * once);
    await nextBlock();
    await readCapsule(id, { maxAgeMs: 15_000 }); // a screen: the read just made is reused
    expect(storageReads).toBe(2 * once);
  }, 20_000);

  it("this program's own write makes a remembered live read out of date", async () => {
    await readCapsule(id);
    const once = storageReads;
    noteWriteBlock(100n);
    await readCapsule(id, { maxAgeMs: 15_000 });
    expect(storageReads).toBe(2 * once);
  });

  it("a read older than maxAgeMs is not reused", async () => {
    await readCapsule(id);
    const once = storageReads;
    await nextBlock();
    await readCapsule(id, { maxAgeMs: 1000 });
    expect(storageReads).toBe(2 * once);
  }, 20_000);

  it("released (final) is never read again, even without maxAgeMs", async () => {
    status = 3;
    expect((await readCapsule(id)).status).toBe("released");
    const once = storageReads;
    status = 1; // the chain cannot do this; a later answer is not even asked for
    expect((await readCapsule(id)).status).toBe("released");
    expect(storageReads).toBe(once);
  });

  it("a read made on one node, by the person's choice, is not remembered", async () => {
    node2Down = true;
    setOneNodeConsent(() => Promise.resolve(true));
    status = 4; // cancelled, but seen on one node only
    expect((await readCapsule(id)).status).toBe("cancelled");
    const once = storageReads;
    await nextBlock();
    await readCapsule(id, { maxAgeMs: 15_000 });
    expect(storageReads).toBe(2 * once);
  }, 20_000);

  it("a list's status read asks for the record's first three words and the vault's outage word only, and gives the same timings", async () => {
    storageReads = 0;
    const full = await readCapsule(id);
    const fullReads = storageReads;
    await nextBlock();
    storageReads = 0;
    const st = await readCapsuleStatus(id);
    expect(storageReads).toBe(2 * 4); // three words and pqcOutageAt, on each of the two nodes
    expect(storageReads).toBeLessThan(fullReads);
    expect(st).toMatchObject({ status: full.status, waitSeconds: full.waitSeconds, opensAt: full.opensAt });
    expect("guardians" in st).toBe(false);
  });

  it("screens asking for the same capsule at the same moment share one read", async () => {
    await Promise.all([readCapsule(id, { maxAgeMs: 15_000 }), readCapsule(id, { maxAgeMs: 15_000 })]);
    const shared = storageReads;
    await nextBlock();
    storageReads = 0;
    await readCapsule(id); // a single read of the same capsule, for comparison
    expect(shared).toBe(storageReads);
  }, 20_000);

  it("a finished capsule kept in the device's storage is not read again after a reload, and a damaged entry is", async () => {
    const kept = new Map<string, string>();
    configureFinishedCapsules({ get: (k) => kept.get(k) ?? null, set: (k, v) => kept.set(k, v) });
    try {
      status = 3; // released
      const first = await readCapsule(id);
      expect(kept.size).toBe(1);
      resetCapsuleMemory(); // a new page load
      await nextBlock();
      storageReads = 0;
      expect(await readCapsuleStatus(id)).toEqual(first);
      expect(storageReads).toBe(0);
      // A read that acts (no maxAgeMs: handing over, opening) never takes a kept entry: it asks both nodes.
      await readCapsule(id);
      expect(storageReads).toBeGreaterThan(0);
      // An entry missing a field (tampered, or from another format) is not used.
      resetCapsuleMemory();
      for (const [k, v] of kept) kept.set(k, v.replace(/"planHash":"[^"]*",/, ""));
      await nextBlock();
      storageReads = 0;
      await readCapsuleStatus(id);
      expect(storageReads).toBeGreaterThan(0);
      for (const k of kept.keys()) kept.set(k, "not json");
      resetCapsuleMemory();
      await nextBlock();
      expect((await readCapsule(id)).status).toBe("released");
      expect(storageReads).toBeGreaterThan(0);
    } finally {
      configureFinishedCapsules(null);
    }
  }, 20_000);
});
