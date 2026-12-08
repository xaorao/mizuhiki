/**
 * The two-node reads (ARCHITECTURE 8k) against the live testnet: what the browser now reads from contract storage
 * and the PQC module on both nodes at one block must equal what the contracts' own view functions and the
 * key-status precompile say. Real names, rooms, capsules and accounts, found from the contracts' events.
 */
import { describe, expect, it } from "vitest";
import { fetchKemKey } from "@qorechain/qoreseal/network";
import { parseAddress } from "@qorechain/qoresign";
import { deriveAccount, newPhrase } from "@mizuhiki/core";
import { hexToBytes, hexToString, parseAbi, type Address, type Hex } from "viem";
import {
  CONTRACTS,
  NETWORK,
  accountInfo,
  committedTx,
  getTx,
  NODES,
  anchorBookAbi,
  capsuleVaultAbi,
  cardHashOnChain,
  chainNow,
  kemKeyChecked,
  lastCheckInOf,
  mizuhikiRegistryAbi,
  pqKeyChecked,
  publicClient,
  readAnchors,
  readCapsule,
  readRoom,
  resolveOnChain,
  roleOnChain,
  scanContractEvents,
  snapshot,
  timedFetch,
} from "@mizuhiki/chain";

const pub = publicClient();
const reg = { address: CONTRACTS.registry, abi: mizuhikiRegistryAbi } as const;
const vault = { address: CONTRACTS.vault, abi: capsuleVaultAbi } as const;
const SPAN = 250_000n; // recent blocks searched for real rooms and capsules

/** Recent events, in ranges the RPC accepts. */
/** The first registry's own anchor view and event (the current registry has no anchors). */
const FIRST_REGISTRY = parseAbi([
  "function anchorOf(bytes32 contentHash) view returns (address by, uint64 at, uint64 blockNumber, bytes32 kind)",
  "event Anchored(bytes32 indexed contentHash, address indexed by, bytes32 indexed kind, uint64 at)",
]);

/** Up to six matches, searching back from `until` in chunks. */
async function recentBefore<T>(until: bigint, get: (from: bigint, to: bigint) => Promise<T[]>): Promise<T[]> {
  const out: T[] = [];
  for (let to = until; to > until - SPAN && out.length < 6; to -= 10_000n) out.push(...(await get(to - 9_999n, to)));
  return out;
}

/** Our contracts' events of one kind, from real logs and from native cross-VM calls alike (ARCHITECTURE 8s). */
const eventsOf = (address: Address, eventName: string) => async (from: bigint, to: bigint) =>
  (await scanContractEvents({ contracts: [address], fromBlock: from, toBlock: to, eventName })).events;

async function recent<T>(get: (from: bigint, to: bigint) => Promise<T[]>): Promise<T[]> {
  const head = await pub.getBlockNumber();
  const out: T[] = [];
  for (let to = head; to > head - SPAN && out.length < 6; to -= 10_000n) out.push(...(await get(to - 9_999n, to)));
  return out;
}

describe("two-node reads equal the contracts' own answers", () => {
  it("the nodes are the two separate machines the docs name", async () => {
    const ids = await Promise.all(
      NODES.map(async (n) => {
        const r = (await (await fetch(`${n.rpc}/status`)).json()) as { result: { node_info: { id: string } } };
        return r.result.node_info.id;
      }),
    );
    expect(ids[1]).toBe("465fb632598acdd8a813b1176cb72d73b1f71d69");
    expect(ids[0]).not.toBe(ids[1]);
  });

  it("names: owner and card hash, for real names", async () => {
    const claimed = await recent(eventsOf(reg.address, "NameClaimed"));
    const names = ["aria", "leaf.kettle", ...claimed.map((e) => (e.args as { name?: string }).name ?? "")]
      .filter(Boolean)
      .slice(0, 6);
    names.push(`nobody-${Date.now().toString(36)}`); // a name nobody holds
    for (const name of names) {
      const [owner, cardHash] = await pub.readContract({ ...reg, functionName: "resolve", args: [name] });
      const ours = await resolveOnChain(name);
      expect(ours.owner ?? "0x0000000000000000000000000000000000000000").toBe(owner);
      expect(ours.cardHash).toBe(cardHash);
    }
  }, 300_000);

  it("rooms and roles, for real rooms", async () => {
    const created = await recent(eventsOf(reg.address, "RoomCreated"));
    expect(created.length).toBeGreaterThan(0);
    for (const e of created.slice(0, 4)) {
      const { roomId, owner } = e.args as { roomId: Hex; owner: Address };
      const [o, epoch, membershipHash, distributionHash, closed] = await pub.readContract({
        ...reg,
        functionName: "rooms",
        args: [roomId],
      });
      expect(await readRoom(roomId)).toEqual({ owner: o, epoch, membershipHash, distributionHash, closed });
      const role = await pub.readContract({ ...reg, functionName: "roleOf", args: [roomId, owner] });
      expect(await roleOnChain(roomId, owner)).toBe(role);
      expect(await cardHashOnChain(owner)).toBe(
        await pub.readContract({ ...reg, functionName: "cardHashOf", args: [owner] }),
      );
    }
  }, 300_000);

  it("capsules, guardians, check-ins and when they open, for real capsules", async () => {
    const created = await recent(eventsOf(vault.address, "CapsuleCreated"));
    expect(created.length).toBeGreaterThan(0);
    for (const e of created.slice(0, 5)) {
      const { id } = e.args as { id: Hex };
      const [[c, guardians], opensAt] = await Promise.all([
        pub.readContract({ ...vault, functionName: "capsule", args: [id] }),
        pub.readContract({ ...vault, functionName: "opensAt", args: [id] }),
      ]);
      const ours = await readCapsule(id);
      expect({
        owner: ours.owner,
        mode: ours.mode,
        threshold: ours.threshold,
        releaseAt: ours.releaseAt,
        waitSeconds: ours.waitSeconds,
        quietSeconds: ours.quietSeconds,
        accessSeconds: ours.accessSeconds,
        createdAt: ours.createdAt,
        requestedAt: ours.requestedAt,
        releasedAt: ours.releasedAt,
        planHash: ours.planHash,
        guardians: ours.guardians,
        opensAt: ours.opensAt,
      }).toEqual({
        owner: c.owner,
        mode: c.mode,
        threshold: c.threshold,
        releaseAt: c.releaseAt,
        waitSeconds: c.waitSeconds,
        quietSeconds: c.quietSeconds,
        accessSeconds: c.accessSeconds,
        createdAt: c.createdAt,
        requestedAt: c.requestedAt,
        releasedAt: c.releasedAt,
        planHash: c.planHash,
        guardians: [...guardians],
        opensAt,
      });
      expect(ours.status).toBe(["none", "armed", "requested", "released", "cancelled"][c.status]);
      expect(await lastCheckInOf(c.owner)).toBe(
        await pub.readContract({ ...vault, functionName: "lastCheckIn", args: [c.owner] }),
      );
    }
  }, 300_000);

  it("an account's number and sequence over both nodes equal REST's; a brand-new account does not exist", async () => {
    const dev = "qor1szl40n4ty089rg9wcg0tgrhmeeyjeywjgr4y6c"; // the deployer, which sends often
    const ours = await accountInfo(dev);
    const rest = (await (await timedFetch(`${NETWORK.rest}/cosmos/auth/v1beta1/account_info/${dev}`)).json()) as {
      info: { account_number: string; sequence: string };
    };
    expect(ours.exists).toBe(true);
    expect(ours.accountNumber).toBe(BigInt(rest.info.account_number));
    // A send can land between the two reads; the sequence only ever grows.
    expect(ours.sequence).toBeGreaterThanOrEqual(BigInt(rest.info.sequence) - 1n);
    expect((await accountInfo(deriveAccount(newPhrase(24)).address.bech32)).exists).toBe(false);
    const both = await committedTx("FB32F67622C7F7B37CDD58FB068341AAD092856387FCD02716A7063AA3BC95DE");
    expect(both?.height).toBe(10411894n);
    expect(both?.code).toBe(0);
    expect(await committedTx("00".repeat(32))).toBeNull();
    const tx = await getTx("FB32F67622C7F7B37CDD58FB068341AAD092856387FCD02716A7063AA3BC95DE");
    expect(tx?.height).toBe("10411894");
    expect(await getTx("00".repeat(32))).toBeUndefined();
  }, 60_000);

  it("anchors read from storage on both nodes equal every anchor contract's own anchorOf, for real anchors", async () => {
    // Both AnchorBooks: the current one, and the first release's (read for proofs made there; ARCHITECTURE 8l).
    for (const address of [CONTRACTS.anchorBook, CONTRACTS.v1.anchorBook]) {
      const book = { address, abi: anchorBookAbi } as const;
      const until = address === CONTRACTS.anchorBook ? await pub.getBlockNumber() : CONTRACTS.v1.until;
      const found = await recentBefore(until, eventsOf(book.address, "Anchored"));
      if (address === CONTRACTS.v1.anchorBook) expect(found.length).toBeGreaterThan(0);
      for (const e of found.slice(0, 3)) {
        const { contentHash, by } = e.args as { contentHash: Hex; by: Address };
        const [at, blockNumber, kind] = await pub.readContract({
          ...book,
          functionName: "anchorOf",
          args: [contentHash, by],
        });
        const mine = (await readAnchors(contentHash.slice(2))).find(
          (x) => x.address.toLowerCase() === address.toLowerCase() && x.by.toLowerCase() === by.toLowerCase(),
        );
        expect(mine && { at: BigInt(mine.at.getTime() / 1000), blockNumber: mine.blockNumber }).toEqual({
          at,
          blockNumber,
        });
        expect(mine?.kind).toBe(hexToString(kind, { size: 32 }).replace(/\0+$/, ""));
        const count = await pub.readContract({ ...book, functionName: "anchorCount", args: [contentHash] });
        const all = await readAnchors(contentHash.slice(2));
        expect(all.filter((x) => x.address.toLowerCase() === address.toLowerCase())).toHaveLength(Number(count));
      }
    }
    // The first registry: anchors made before AnchorBook existed, all before the first AnchorBook's deployment.
    const legacy = { address: CONTRACTS.firstRegistry, abi: FIRST_REGISTRY } as const;
    const firstBook = (await pub.getTransactionReceipt({ hash: CONTRACTS.v1.anchorBookTx })).blockNumber;
    const old: { args: unknown }[] = [];
    for (let from = CONTRACTS.v1.deployBlock; from < firstBook && old.length < 3; from += 10_000n)
      old.push(
        ...(await pub.getContractEvents({ ...legacy, eventName: "Anchored", fromBlock: from, toBlock: from + 9_999n })),
      );
    expect(old.length).toBeGreaterThan(0);
    for (const e of old.slice(0, 3)) {
      const { contentHash } = e.args as { contentHash: Hex };
      const [by, at, blockNumber] = await pub.readContract({
        ...legacy,
        functionName: "anchorOf",
        args: [contentHash],
      });
      const ours = (await readAnchors(contentHash.slice(2))).find((x) => x.contract === "registry");
      expect(ours && { by: ours.by, at: BigInt(ours.at.getTime() / 1000), blockNumber: ours.blockNumber }).toEqual({
        by,
        at,
        blockNumber,
      });
    }
  }, 600_000);

  it("the chain's clock is the agreed block's time, the same as that block's EVM timestamp", async () => {
    const snap = await snapshot();
    const block = await pub.getBlock({ blockNumber: snap.height });
    expect(snap.time).toBe(block.timestamp);
    expect(await chainNow()).toBeGreaterThanOrEqual(snap.time);
  }, 60_000);

  it("ML-DSA-87 and ML-KEM-1024 keys equal the precompile and the REST registry", async () => {
    const { owner } = await resolveOnChain("aria");
    if (!owner) throw new Error("@aria has no owner on testnet");
    const bech = parseAddress(owner).bech32;
    const [registered, alg, key, proven] = await pub.readContract({
      address: "0x0000000000000000000000000000000000000a02",
      abi: [
        {
          type: "function",
          name: "pqcKeyStatus",
          stateMutability: "view",
          inputs: [{ type: "address" }],
          outputs: [{ type: "bool" }, { type: "uint8" }, { type: "bytes" }, { type: "bool" }],
        },
      ] as const,
      functionName: "pqcKeyStatus",
      args: [owner],
    });
    const pq = await pqKeyChecked(bech);
    expect([registered, alg]).toEqual([true, 1]);
    expect(pq.key).toEqual({ registered: true, publicKey: hexToBytes(key), possessionProven: proven });
    expect(pq.check.nodes).toBe(2);
    const kem = await kemKeyChecked(bech);
    const rest = await fetchKemKey({ rest: NETWORK.rest, fetch: timedFetch, address: bech });
    expect(kem.value.publicKey).toEqual(rest.publicKey);
    expect(kem.value.registeredHeight).toBe(rest.registeredHeight);
  }, 120_000);
});
