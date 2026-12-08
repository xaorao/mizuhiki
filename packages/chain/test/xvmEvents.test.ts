import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  concat,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  getAddress,
  keccak256,
  slice,
  toBytes,
  type Address,
  type Hex,
  type Log,
} from "viem";
import { anchorBookAbi, capsuleVaultAbi, mizuhikiRegistryAbi } from "../src/abi";
import { CONTRACTS } from "../src/deployment";
import { ChainError } from "../src/errors";
import { isNodesDisagree, setOneNodeConsent } from "../src/nodes";
import {
  MAX_SPAN,
  REBUILD_TABLE,
  XVM_DETAIL,
  contractEvents,
  eventsHorizon,
  evmStateReader,
  nativeCallsIn,
  rebuildBlockEvents,
  rebuildCallEvents,
  scanContractEvents,
  type ContractEvent,
  type ContractSet,
  type EvmSource,
  type FoundTx,
  type NativeCall,
  type StateReader,
} from "../src/xvmEvents";
import { T0, call, startAnvil, SIGNATURE, type Anvil, type Call, type Mined } from "./support/anvil";
import { evmTx, fakeFetch, fakeNode, nativeTx, type Tx } from "./support/fakeNodes";

// ---- the events as the indexer sees real logs vs as they are rebuilt -------------------------------------------------

const strip = (e: { eventName: string; args: Record<string, unknown> }) => ({ eventName: e.eventName, args: e.args });
const nativeOf = (m: Mined, i: number): NativeCall => {
  const c = m.calls[i];
  if (!c) throw new Error("no call");
  return { to: c.call.to, data: c.call.data, height: m.block, txHash: c.hash.slice(2).toUpperCase(), msgIndex: 0 };
};

// ====================================================================================================================
// 1. The table keeps up with the contracts
// ====================================================================================================================

describe("the rebuild table covers every write function and every event", () => {
  const kinds = {
    registry: mizuhikiRegistryAbi,
    vault: capsuleVaultAbi,
    anchorBook: anchorBookAbi,
  } as const;

  for (const [kind, abi] of Object.entries(kinds) as [
    keyof typeof kinds,
    readonly { type: string; name?: string; stateMutability?: string }[],
  ][]) {
    it(`${kind}: write functions`, () => {
      const writes = abi
        .filter((x) => x.type === "function" && x.stateMutability !== "view" && x.stateMutability !== "pure")
        .map((x) => x.name ?? "")
        .sort();
      expect(Object.keys(REBUILD_TABLE[kind]).sort()).toEqual(writes);
    });
    it(`${kind}: every event is rebuilt by some function, and the table names no event the contract lacks`, () => {
      const events = new Set(abi.filter((x) => x.type === "event").map((x) => x.name ?? ""));
      const tabled = new Set(Object.values(REBUILD_TABLE[kind]).flat());
      expect([...tabled].sort()).toEqual([...events].sort());
    });
  }
});

// ====================================================================================================================
// 2. The decisive test: every write function against real logs from a local chain
// ====================================================================================================================

describe("rebuilt events equal the real logs, call by call, on a local chain", () => {
  let chain: Anvil;
  let reader: StateReader;
  let t = T0;
  const seen = new Set<string>();

  const A = getAddress("0x00000000000000000000000000000000000000a1");
  const B = getAddress("0x00000000000000000000000000000000000000b2");
  const C = getAddress("0x00000000000000000000000000000000000000c3");
  const D = getAddress("0x00000000000000000000000000000000000000d4");
  const E = getAddress("0x00000000000000000000000000000000000000e5");
  const F = getAddress("0x00000000000000000000000000000000000000f6");
  const G = [1, 2, 3, 4].map((n) =>
    getAddress(`0x00000000000000000000000000000000000001${n.toString(16).padStart(2, "0")}`),
  );
  const g = (n: number): Address => G[n] ?? A;

  const DAY = 86_400n;
  const h32 = (s: string): Hex => keccak256(toBytes(s));
  const idOf = (owner: Address, tag: string): Hex => concat([owner, slice(h32(tag), 0, 12)]);
  const commitmentOf = (name: string, owner: Address, secret: Hex): Hex =>
    keccak256(
      encodeAbiParameters([{ type: "string" }, { type: "address" }, { type: "bytes32" }], [name, owner, secret]),
    );

  beforeAll(async () => {
    chain = await startAnvil();
    reader = evmStateReader(chain.client);
  }, 60_000);
  afterAll(async () => {
    await chain.stop();
  });

  const reg = (fn: string, args: unknown[]): Call => call.registry(chain.deployment, fn, args);
  const vault = (fn: string, args: unknown[]): Call => call.vault(chain.deployment, fn, args);
  const book = (fn: string, args: unknown[]): Call => call.anchorBook(chain.deployment, fn, args);

  /** The function a call made, and which of its events it emitted, as one key (for the coverage check at the end). */
  const keyOf = (c: Call, events: readonly { eventName: string; args: Record<string, unknown> }[]): string => {
    const abi =
      c.to === chain.deployment.registry
        ? mizuhikiRegistryAbi
        : c.to === chain.deployment.vault
          ? capsuleVaultAbi
          : anchorBookAbi;
    const fn = decodeFunctionData({ abi, data: c.data }).functionName;
    const reason = events.find((e) => e.eventName === "Released")?.args["reason"];
    const mode = events.find((e) => e.eventName === "CapsuleCreated")?.args["mode"];
    return `${fn}:${events.map((e) => e.eventName).join("+") || "-"}${typeof reason === "string" ? `:${reason}` : ""}${typeof mode === "number" ? `:mode${String(mode)}` : ""}`;
  };

  /**
   * Mine a block of `build(ts, deadline)`'s calls `dt` seconds after the last one, then rebuild every call that ran from
   * its calldata and the chain's state, and demand exactly the real logs. `expected[i]` is the event names call i must
   * have emitted, or "revert" for a call the contract refuses (it is mined, emits nothing and is not rebuilt).
   */
  async function step(
    build: (ts: bigint, deadline: bigint) => Call[],
    expected: (string[] | "revert")[],
    dt = 30n,
  ): Promise<Mined> {
    t += dt;
    const mined = await chain.mine(t, build(t, chain.deadline(t)));
    expect(mined.calls.length).toBe(expected.length);
    const ran: number[] = [];
    for (const [i, m] of mined.calls.entries()) {
      const want = expected[i];
      if (want === "revert") {
        expect(m.ok, `call ${String(i)} was expected to revert`).toBe(false);
      } else {
        expect(
          m.ok,
          `call ${String(i)} of the block at ${t.toString()} (block ${mined.block.toString()}) was expected to run: ${m.ok ? "" : await chain.revertOf(m.hash)}`,
        ).toBe(true);
        expect(
          m.events.map((e) => e.eventName),
          `real events of call ${String(i)}`,
        ).toEqual(want);
        ran.push(i);
      }
    }
    const calls = ran.map((i) => nativeOf(mined, i));
    const rebuilt = await rebuildBlockEvents(calls, reader, chain.deployment);
    ran.forEach((i, n) => {
      const real = mined.calls[i];
      const got = rebuilt[n];
      if (!real || !got) throw new Error("missing");
      expect(got.map(strip), `rebuilt events of call ${String(i)} (${keyOf(real.call, real.events)})`).toEqual(
        real.events.map(strip),
      );
      // Same contract, same block, native lane, the log positions of a message-0 call.
      got.forEach((e, k) => {
        expect(e.address).toBe(real.events[k]?.address);
        expect(e.blockNumber).toBe(mined.block);
        expect(e.lane).toBe("native");
        expect(e.logIndex).toBe(k);
        expect(e.transactionHash).toBe(real.hash.slice(2).toUpperCase());
      });
      seen.add(keyOf(real.call, real.events));
    });
    return mined;
  }

  // ---- names ------------------------------------------------------------------------------------------------------

  it("commit: a fresh commitment is logged, a live one is silent, an expired one is logged again", async () => {
    const c = h32("commit-1");
    await step(() => [reg("commit", [c])], [["Committed"]]);
    await step(() => [reg("commit", [c])], [[]]);
    await step(() => [reg("commit", [c])], [[]], 3_600n);
    await step(() => [reg("commit", [c])], [["Committed"]], DAY + 10n);
  });

  const secret = h32("secret");
  const nameCalls = {
    commit: (name: string, owner: Address) => reg("commit", [commitmentOf(name, owner, secret)]),
    claim: (name: string, owner: Address, primary: boolean, dl: bigint) =>
      reg("claimName", [owner, name, primary, secret, dl, SIGNATURE]),
  };

  it("claimName: the first name is primary on its own, a second is not, a third that asks for it is", async () => {
    await step(
      () => [nameCalls.commit("alice", A), nameCalls.commit("alice-2", A), nameCalls.commit("alice-3", A)],
      [["Committed"], ["Committed"], ["Committed"]],
    );
    await step((_, dl) => [nameCalls.claim("alice", A, false, dl)], [["NameClaimed", "PrimaryNameSet"]], 130n);
    await step((_, dl) => [nameCalls.claim("alice-2", A, false, dl)], [["NameClaimed"]]);
    await step((_, dl) => [nameCalls.claim("alice-3", A, true, dl)], [["NameClaimed", "PrimaryNameSet"]]);
  });

  it("setPrimaryName, releaseName (a primary name logs the primary cleared first; another name does not)", async () => {
    await step((_, dl) => [reg("setPrimaryName", [A, "alice", dl, SIGNATURE])], [["PrimaryNameSet"]]);
    await step((_, dl) => [reg("releaseName", [A, "alice-2", dl, SIGNATURE])], [["NameReleased"]]);
    await step((_, dl) => [reg("releaseName", [A, "alice", dl, SIGNATURE])], [["PrimaryNameSet", "NameReleased"]]);
  });

  it("setCard and register (primary only for an account that had none)", async () => {
    const card = h32("card-1");
    await step((_, dl) => [reg("setCard", [B, card, dl, SIGNATURE])], [["CardSet"]]);
    await step(() => [nameCalls.commit("bobby", C), nameCalls.commit("bobby-2", C)], [["Committed"], ["Committed"]]);
    await step(
      (_, dl) => [reg("register", [C, "bobby", card, secret, dl, SIGNATURE])],
      [["CardSet", "NameClaimed", "PrimaryNameSet"]],
      130n,
    );
    await step((_, dl) => [reg("register", [C, "bobby-2", card, secret, dl, SIGNATURE])], [["CardSet", "NameClaimed"]]);
  });

  // ---- rooms and publications -------------------------------------------------------------------------------------

  it("rooms: create, rotate, set role, transfer, close; and publish", async () => {
    const room = idOf(D, "room-1");
    const m = h32("members-1");
    const d = h32("dist-1");
    await step(
      (_, dl) => [reg("createRoom", [D, room, m, d, dl, SIGNATURE])],
      [["RoomCreated", "RoomRole", "RoomEpoch"]],
    );
    await step(
      (_, dl) => [reg("rotateRoom", [D, room, 2n, h32("members-2"), h32("dist-2"), h32("reason"), dl, SIGNATURE])],
      [["RoomEpoch"]],
    );
    await step((_, dl) => [reg("setRole", [D, room, E, 1, dl, SIGNATURE])], [["RoomRole"]]);
    await step((_, dl) => [reg("setRole", [D, room, F, 2, dl, SIGNATURE])], [["RoomRole"]]);
    await step((_, dl) => [reg("transferRoom", [D, room, E, dl, SIGNATURE])], [["RoomRole", "RoomRole"]]);
    await step((_, dl) => [reg("closeRoom", [E, room, dl, SIGNATURE])], [["RoomClosed"]]);
    await step(
      (_, dl) => [reg("publish", [A, h32("form"), h32("form-1"), h32("content"), true, dl, SIGNATURE])],
      [["Published"]],
    );
    await step(
      (_, dl) => [reg("publish", [A, h32("form"), h32("form-1"), h32("content-2"), false, dl, SIGNATURE])],
      [["Published"]],
    );
  });

  it("anchor", async () => {
    await step((_, dl) => [book("anchor", [A, h32("doc-1"), h32("kind"), dl, SIGNATURE])], [["Anchored"]]);
    await step((_, dl) => [book("anchor", [B, h32("doc-1"), h32("kind"), dl, SIGNATURE])], [["Anchored"]]);
    await step((_, dl) => [book("anchor", [A, h32("doc-1"), h32("kind"), dl, SIGNATURE])], ["revert"]);
  });

  // ---- capsules ---------------------------------------------------------------------------------------------------

  const create = (
    owner: Address,
    tag: string,
    mode: 0 | 1 | 2,
    guardians: Address[],
    times: { at?: bigint; wait?: bigint; quiet?: bigint },
    dl: bigint,
  ): Call =>
    vault("create", [
      owner,
      idOf(owner, tag),
      mode,
      guardians,
      1,
      times.at ?? 0n,
      times.wait ?? 0n,
      times.quiet ?? 0n,
      DAY,
      h32(`plan-${tag}`),
      dl,
      SIGNATURE,
    ]);

  it("create in each of the three modes, check in", async () => {
    await step(
      (ts, dl) => [create(A, "at-time", 0, [g(0), g(1)], { at: ts + 5_000n }, dl)],
      [["CapsuleCreated", "GuardiansSet"]],
    );
    await step(
      (_, dl) => [create(B, "after-wait", 1, [g(0), g(1)], { wait: 3_600n }, dl)],
      [["CapsuleCreated", "GuardiansSet"]],
    );
    await step((_, dl) => [create(C, "if-quiet", 2, [g(0)], { quiet: DAY }, dl)], [["CapsuleCreated", "GuardiansSet"]]);
    await step((_, dl) => [vault("checkIn", [C, dl, SIGNATURE])], [["CheckedIn"]]);
  });

  it("request, and setGuardians (RequestRejected only when the requester is no longer a guardian)", async () => {
    const id = idOf(B, "after-wait");
    await step((_, dl) => [vault("request", [g(0), id, dl, SIGNATURE])], [["ReleaseRequested"]]);
    await step(
      (_, dl) => [vault("setGuardians", [B, id, [g(0), g(2)], 1, h32("plan-b2"), dl, SIGNATURE])],
      [["GuardiansSet"]],
    );
    await step(
      (_, dl) => [vault("setGuardians", [B, id, [g(2), g(3)], 1, h32("plan-b3"), dl, SIGNATURE])],
      [["GuardiansSet", "RequestRejected"]],
    );
    await step(
      (_, dl) => [vault("setGuardians", [B, id, [g(2)], 1, h32("plan-b4"), dl, SIGNATURE])],
      [["GuardiansSet"]],
    );
  });

  it("reject, releaseNow, cancel", async () => {
    const id = idOf(B, "after-wait");
    await step((_, dl) => [vault("request", [g(2), id, dl, SIGNATURE])], [["ReleaseRequested"]]);
    await step((_, dl) => [vault("reject", [B, id, dl, SIGNATURE])], [["RequestRejected"]]);
    await step((_, dl) => [vault("request", [g(2), id, dl, SIGNATURE])], [["ReleaseRequested"]]);
    await step((_, dl) => [vault("releaseNow", [B, id, dl, SIGNATURE])], [["Released"]]);
    await step(
      (_, dl) => [create(D, "to-cancel", 1, [g(0)], { wait: 3_600n }, dl)],
      [["CapsuleCreated", "GuardiansSet"]],
    );
    await step((_, dl) => [vault("cancel", [D, idOf(D, "to-cancel"), dl, SIGNATURE])], [["Cancelled"]]);
  });

  it("finalize: Released with the reason of each mode", async () => {
    // at-time: opens at its releaseAt
    await step(() => [vault("finalize", [idOf(A, "at-time")])], ["revert"]);
    await step(() => [vault("finalize", [idOf(A, "at-time")])], [["Released"]], 6_000n);
    // after-wait: a guardian requests, the wait passes
    await step((_, dl) => [create(E, "wait-2", 1, [g(0)], { wait: 3_600n }, dl)], [["CapsuleCreated", "GuardiansSet"]]);
    await step((_, dl) => [vault("request", [g(0), idOf(E, "wait-2"), dl, SIGNATURE])], [["ReleaseRequested"]]);
    await step(() => [vault("finalize", [idOf(E, "wait-2")])], [["Released"]], 3_700n);
    // if-quiet: nothing checked in for the quiet period
    await step((_, dl) => [create(F, "quiet-2", 2, [g(1)], { quiet: DAY }, dl)], [["CapsuleCreated", "GuardiansSet"]]);
    await step(() => [vault("finalize", [idOf(F, "quiet-2")])], [["Released"]], DAY + 5n);
  });

  it("finalize and noteOutage while the post-quantum precompiles are silent: PqcOutage, nothing released", async () => {
    await step(
      (ts, dl) => [create(A, "outage-1", 0, [g(0)], { at: ts + 200n }, dl)],
      [["CapsuleCreated", "GuardiansSet"]],
    );
    await step(() => [vault("noteOutage", [])], ["revert"], 300n);
    await chain.setOutage(true);
    try {
      await step(() => [vault("finalize", [idOf(A, "outage-1")])], [["PqcOutage"]]);
      await step(() => [vault("noteOutage", [])], [["PqcOutage"]]);
      // Once an outage is recorded releases wait a day, so a second finalize is refused; noteOutage has no such wait.
      await step(
        () => [vault("noteOutage", []), vault("finalize", [idOf(A, "outage-1")]), vault("noteOutage", [])],
        [["PqcOutage"], "revert", ["PqcOutage"]],
      );
    } finally {
      await chain.setOutage(false);
    }
    // They answer again: the release still waits a day after the outage, then goes through.
    await step(() => [vault("finalize", [idOf(A, "outage-1")])], ["revert"], 120n);
    await step(() => [vault("finalize", [idOf(A, "outage-1")])], [["Released"]], DAY + 10n);
  });

  // ---- more than one call in a block -------------------------------------------------------------------------------

  describe("two or more of our calls in one block (the state before the block is only right for the first)", () => {
    it("commit twice: the second finds the first's commitment live", async () => {
      const c = h32("same-block-commit");
      await step(() => [reg("commit", [c]), reg("commit", [c])], [["Committed"], []]);
    });

    it("claim a name and commit the same commitment again: the claim consumed it, so the commit records it afresh", async () => {
      await step(() => [nameCalls.commit("dupe", A)], [["Committed"]]);
      await step(
        (_, dl) => [nameCalls.claim("dupe", A, false, dl), nameCalls.commit("dupe", A)],
        [["NameClaimed", "PrimaryNameSet"], ["Committed"]],
        130n,
      );
    });

    it("two names for one account in one block: only the first is primary", async () => {
      await step(() => [nameCalls.commit("twin-1", F), nameCalls.commit("twin-2", F)], [["Committed"], ["Committed"]]);
      await step(
        (_, dl) => [nameCalls.claim("twin-1", F, false, dl), nameCalls.claim("twin-2", F, false, dl)],
        [["NameClaimed", "PrimaryNameSet"], ["NameClaimed"]],
        130n,
      );
    });

    it("register then claim in one block, and claim then release of the primary", async () => {
      const card = h32("card-2");
      await step(
        () => [nameCalls.commit("reg-1", E), nameCalls.commit("reg-2", E), nameCalls.commit("rel-1", G[3] ?? A)],
        [["Committed"], ["Committed"], ["Committed"]],
      );
      await step(
        (_, dl) => [
          reg("register", [E, "reg-1", card, secret, dl, SIGNATURE]),
          nameCalls.claim("reg-2", E, false, dl),
          nameCalls.claim("rel-1", g(3), false, dl),
          reg("releaseName", [g(3), "rel-1", dl, SIGNATURE]),
        ],
        [
          ["CardSet", "NameClaimed", "PrimaryNameSet"],
          ["NameClaimed"],
          ["NameClaimed", "PrimaryNameSet"],
          ["PrimaryNameSet", "NameReleased"],
        ],
        130n,
      );
    });

    it("set the primary name, then release another, then release it, in one block", async () => {
      await step(() => [nameCalls.commit("seq-1", D), nameCalls.commit("seq-2", D)], [["Committed"], ["Committed"]]);
      await step(
        (_, dl) => [nameCalls.claim("seq-1", D, false, dl), nameCalls.claim("seq-2", D, false, dl)],
        [["NameClaimed", "PrimaryNameSet"], ["NameClaimed"]],
        130n,
      );
      await step(
        (_, dl) => [
          reg("setPrimaryName", [D, "seq-2", dl, SIGNATURE]),
          reg("releaseName", [D, "seq-1", dl, SIGNATURE]),
          reg("releaseName", [D, "seq-2", dl, SIGNATURE]),
        ],
        [["PrimaryNameSet"], ["NameReleased"], ["PrimaryNameSet", "NameReleased"]],
      );
    });

    it("create and request in one block, then request and setGuardians dropping the requester", async () => {
      const id = idOf(C, "same-block-1");
      await step(
        (_, dl) => [
          create(C, "same-block-1", 1, [g(0), g(1)], { wait: 7_200n }, dl),
          vault("request", [g(0), id, dl, SIGNATURE]),
        ],
        [["CapsuleCreated", "GuardiansSet"], ["ReleaseRequested"]],
      );
      await step(
        (_, dl) => [
          vault("setGuardians", [C, id, [g(1), g(2)], 1, h32("p1"), dl, SIGNATURE]),
          vault("request", [g(1), id, dl, SIGNATURE]),
          vault("setGuardians", [C, id, [g(2)], 1, h32("p2"), dl, SIGNATURE]),
        ],
        [["GuardiansSet", "RequestRejected"], ["ReleaseRequested"], ["GuardiansSet", "RequestRejected"]],
      );
      await step(
        (_, dl) => [
          vault("request", [g(2), id, dl, SIGNATURE]),
          vault("reject", [C, id, dl, SIGNATURE]),
          vault("request", [g(2), id, dl, SIGNATURE]),
          vault("releaseNow", [C, id, dl, SIGNATURE]),
        ],
        [["ReleaseRequested"], ["RequestRejected"], ["ReleaseRequested"], ["Released"]],
      );
    });

    it("finalize that records an outage, then the owner releases, in one block; and finalize that releases beside other capsules", async () => {
      await step(
        (ts, dl) => [
          create(B, "fin-1", 0, [g(0)], { at: ts + 200n }, dl),
          create(D, "fin-2", 0, [g(0)], { at: ts + 200n }, dl),
        ],
        [
          ["CapsuleCreated", "GuardiansSet"],
          ["CapsuleCreated", "GuardiansSet"],
        ],
      );
      await chain.setOutage(true);
      try {
        await step(
          (_, dl) => [
            vault("finalize", [idOf(B, "fin-1")]),
            vault("releaseNow", [B, idOf(B, "fin-1"), dl, SIGNATURE]),
            vault("finalize", [idOf(D, "fin-2")]),
          ],
          [["PqcOutage"], ["Released"], "revert"],
          300n,
        );
      } finally {
        await chain.setOutage(false);
      }
      await step(() => [vault("finalize", [idOf(D, "fin-2")])], [["Released"]], DAY + 10n);
    });

    it("a capsule created in one block and finalized in a later block together with another capsule's finalize", async () => {
      await step(
        (ts, dl) => [
          create(E, "fin-3", 0, [g(0)], { at: ts + 100n }, dl),
          create(F, "fin-4", 0, [g(1)], { at: ts + 100n }, dl),
        ],
        [
          ["CapsuleCreated", "GuardiansSet"],
          ["CapsuleCreated", "GuardiansSet"],
        ],
      );
      await step(
        () => [
          vault("finalize", [idOf(E, "fin-3")]),
          vault("finalize", [idOf(F, "fin-4")]),
          vault("finalize", [idOf(E, "fin-3")]),
        ],
        [["Released"], ["Released"], "revert"],
        200n,
      );
    });
  });

  it("every function and every branch of the contracts was exercised by the cases above", () => {
    const required = [
      "commit:Committed",
      "commit:-",
      "claimName:NameClaimed+PrimaryNameSet",
      "claimName:NameClaimed",
      "releaseName:PrimaryNameSet+NameReleased",
      "releaseName:NameReleased",
      "setPrimaryName:PrimaryNameSet",
      "setCard:CardSet",
      "register:CardSet+NameClaimed+PrimaryNameSet",
      "register:CardSet+NameClaimed",
      "createRoom:RoomCreated+RoomRole+RoomEpoch",
      "rotateRoom:RoomEpoch",
      "setRole:RoomRole",
      "transferRoom:RoomRole+RoomRole",
      "closeRoom:RoomClosed",
      "publish:Published",
      "anchor:Anchored",
      "create:CapsuleCreated+GuardiansSet:mode0",
      "create:CapsuleCreated+GuardiansSet:mode1",
      "create:CapsuleCreated+GuardiansSet:mode2",
      "setGuardians:GuardiansSet",
      "setGuardians:GuardiansSet+RequestRejected",
      "checkIn:CheckedIn",
      "reject:RequestRejected",
      "releaseNow:Released:0x6f776e6572000000000000000000000000000000000000000000000000000000",
      "cancel:Cancelled",
      "request:ReleaseRequested",
      "finalize:Released:0x74696d6500000000000000000000000000000000000000000000000000000000",
      "finalize:Released:0x7761697400000000000000000000000000000000000000000000000000000000",
      "finalize:Released:0x7175696574000000000000000000000000000000000000000000000000000000",
      "finalize:PqcOutage",
      "noteOutage:PqcOutage",
    ];
    expect(required.filter((k) => !seen.has(k))).toEqual([]);
  });
});

// ====================================================================================================================
// 3. A block whose calls the finder did not all find is refused, not rebuilt wrongly
// ====================================================================================================================

describe("the check against the chain's own state", () => {
  let chain: Anvil;
  let reader: StateReader;
  let t = T0;
  const A = getAddress("0x00000000000000000000000000000000000000a1");
  const secret = keccak256(toBytes("refusal-secret"));

  beforeAll(async () => {
    chain = await startAnvil();
    reader = evmStateReader(chain.client);
  }, 60_000);
  afterAll(async () => {
    await chain.stop();
  });

  const commitmentOf = (name: string): Hex =>
    keccak256(encodeAbiParameters([{ type: "string" }, { type: "address" }, { type: "bytes32" }], [name, A, secret]));
  const reg = (fn: string, args: unknown[]): Call => call.registry(chain.deployment, fn, args);

  it("refuses a block when a call that ran in it was left out, because the contracts' state would differ", async () => {
    t += 30n;
    await chain.mine(t, [reg("commit", [commitmentOf("first")]), reg("commit", [commitmentOf("second")])]);
    t += 130n;
    // Two claims in one block: the second sets the primary name (makePrimary), the first had already.
    const mined = await chain.mine(t, [
      reg("claimName", [A, "first", false, secret, chain.deadline(t), SIGNATURE]),
      reg("claimName", [A, "second", true, secret, chain.deadline(t), SIGNATURE]),
    ]);
    expect(mined.calls.map((c) => c.ok)).toEqual([true, true]);
    // Given both, the rebuild matches the logs.
    const both = await rebuildBlockEvents([nativeOf(mined, 0), nativeOf(mined, 1)], reader, chain.deployment);
    expect(both.map((x) => x.map(strip))).toEqual(mined.calls.map((c) => c.events.map(strip)));
    // Given only the first, its events are right but the block ended with the second's primary name: refused.
    const err = await rebuildBlockEvents([nativeOf(mined, 0)], reader, chain.deployment).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ChainError);
    expect((err as ChainError).detail).toBe(XVM_DETAIL.STATE_MISMATCH);
    // rebuildCallEvents without its block's other calls says the same.
    const alone = await rebuildCallEvents(nativeOf(mined, 0), reader, undefined, chain.deployment).catch(
      (e: unknown) => e,
    );
    expect((alone as ChainError).detail).toBe(XVM_DETAIL.STATE_MISMATCH);
    // With its block it gives exactly that call's events.
    const withBlock = await rebuildCallEvents(
      nativeOf(mined, 1),
      reader,
      [nativeOf(mined, 0), nativeOf(mined, 1)],
      chain.deployment,
    );
    expect(withBlock.map(strip)).toEqual(mined.calls[1]?.events.map(strip));
  });

  it("a call that is not among its block's calls is a caller error", async () => {
    const other: NativeCall = {
      to: chain.deployment.registry,
      data: "0x",
      height: 1n,
      txHash: "AB".repeat(32),
      msgIndex: 0,
    };
    await expect(rebuildCallEvents(other, reader, [], chain.deployment)).rejects.toBeInstanceOf(RangeError);
  });

  it("a view function that ran has no events and changes nothing; garbage calldata and foreign targets are refused", async () => {
    const view = call.registry(chain.deployment, "nonceOf", [A]);
    const ok = await rebuildCallEvents(
      { to: view.to, data: view.data, height: 2n, txHash: "CD".repeat(32), msgIndex: 0 },
      reader,
      undefined,
      chain.deployment,
    );
    expect(ok).toEqual([]);
    const junk = await rebuildCallEvents(
      { to: chain.deployment.registry, data: "0xdeadbeef", height: 2n, txHash: "CD".repeat(32), msgIndex: 0 },
      reader,
      undefined,
      chain.deployment,
    ).catch((e: unknown) => e);
    expect((junk as ChainError).detail).toBe(XVM_DETAIL.CANNOT_REBUILD);
    const foreign = await rebuildCallEvents(
      { to: A, data: view.data, height: 2n, txHash: "CD".repeat(32), msgIndex: 0 },
      reader,
      undefined,
      chain.deployment,
    ).catch((e: unknown) => e);
    expect((foreign as ChainError).detail).toBe(XVM_DETAIL.CANNOT_REBUILD);
  });

  it("a state read that fails is a network error, not wrong events", async () => {
    const down: StateReader = {
      timestamp: () => Promise.reject(new Error("block pruned")),
      view: () => Promise.reject(new Error("block pruned")),
    };
    const c = reg("commit", [commitmentOf("x")]);
    const err = await rebuildCallEvents(
      { to: c.to, data: c.data, height: 5n, txHash: "EF".repeat(32), msgIndex: 0 },
      down,
      undefined,
      chain.deployment,
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ChainError);
    expect((err as ChainError).code).toBe("NETWORK");
    expect((err as ChainError).detail).toContain(XVM_DETAIL.STATE_READ);
  });
});

// ====================================================================================================================
// 4. Random sequences: many calls per block, most of them touching the same few entities
// ====================================================================================================================

const DAYS = 86_400n;
const hash32 = (s: string): Hex => keccak256(toBytes(s));
const idFor = (owner: Address, tag: string): Hex => concat([owner, slice(hash32(tag), 0, 12)]);

/** mulberry32: a small seeded generator, so a failing sequence replays. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A planner of random calls over a few accounts, names, rooms and capsules, so calls collide: it keeps a loose record of
 * what it has asked for (never what the chain did), and many of its calls are refused by the contracts, which is part of
 * the point.
 */
function makePlanner(seed: number, d: ContractSet) {
  const owners = [1, 2, 3, 4].map((n) =>
    getAddress(`0x00000000000000000000000000000000000002${n.toString(16).padStart(2, "0")}`),
  );
  const guardians = [1, 2, 3, 4].map((n) =>
    getAddress(`0x00000000000000000000000000000000000003${n.toString(16).padStart(2, "0")}`),
  );
  const rnd = prng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T;
  const chance = (p: number): boolean => rnd() < p;
  const secret = hash32("fuzz-secret");
  const commitmentOf = (name: string, owner: Address): Hex =>
    keccak256(
      encodeAbiParameters([{ type: "string" }, { type: "address" }, { type: "bytes32" }], [name, owner, secret]),
    );
  const commits: { name: string; owner: Address }[] = [];
  const names: { name: string; owner: Address }[] = [];
  const rooms: { id: Hex; owner: Address }[] = [];
  const caps: { id: Hex; owner: Address; guardians: Address[] }[] = [];
  const requester = new Map<Hex, Address>();
  const card = () => hash32(`card-${String(Math.floor(rnd() * 3))}`);

  const one = (ts: bigint, dl: bigint): Call => {
    const owner = pick(owners);
    const roll = rnd();
    if (roll < 0.1) {
      const e = { name: `nm${String(Math.floor(rnd() * 8))}`, owner };
      commits.push(e);
      return call.registry(d, "commit", [commitmentOf(e.name, e.owner)]);
    }
    if (roll < 0.14 && commits.length > 0) {
      const e = pick(commits);
      return call.registry(d, "commit", [commitmentOf(e.name, e.owner)]);
    }
    if (roll < 0.26 && commits.length > 0) {
      const e = pick(commits);
      names.push(e);
      return call.registry(d, "claimName", [e.owner, e.name, chance(0.4), secret, dl, SIGNATURE]);
    }
    if (roll < 0.3 && commits.length > 0) {
      const e = pick(commits);
      names.push(e);
      return call.registry(d, "register", [e.owner, e.name, card(), secret, dl, SIGNATURE]);
    }
    if (roll < 0.36 && names.length > 0) {
      const e = pick(names);
      return call.registry(d, "releaseName", [e.owner, e.name, dl, SIGNATURE]);
    }
    if (roll < 0.4 && names.length > 0) {
      const e = pick(names);
      return call.registry(d, "setPrimaryName", [e.owner, e.name, dl, SIGNATURE]);
    }
    if (roll < 0.42) return call.registry(d, "setCard", [owner, card(), dl, SIGNATURE]);
    if (roll < 0.47) {
      const id = idFor(owner, `room${String(Math.floor(rnd() * 2))}`);
      rooms.push({ id, owner });
      return call.registry(d, "createRoom", [owner, id, hash32("m"), hash32("d"), dl, SIGNATURE]);
    }
    if (roll < 0.52 && rooms.length > 0) {
      const r = pick(rooms);
      const fn = pick(["rotateRoom", "setRole", "transferRoom", "closeRoom"]);
      if (fn === "rotateRoom")
        return call.registry(d, fn, [
          r.owner,
          r.id,
          BigInt(2 + Math.floor(rnd() * 3)),
          hash32("m2"),
          hash32("d2"),
          hash32("why"),
          dl,
          SIGNATURE,
        ]);
      if (fn === "setRole")
        return call.registry(d, fn, [r.owner, r.id, pick(owners), Math.floor(rnd() * 3), dl, SIGNATURE]);
      if (fn === "transferRoom") return call.registry(d, fn, [r.owner, r.id, pick(owners), dl, SIGNATURE]);
      return call.registry(d, fn, [r.owner, r.id, dl, SIGNATURE]);
    }
    if (roll < 0.55)
      return call.registry(d, "publish", [
        owner,
        hash32("k"),
        hash32(`i${String(Math.floor(rnd() * 2))}`),
        hash32("c"),
        chance(0.5),
        dl,
        SIGNATURE,
      ]);
    if (roll < 0.58)
      return call.anchorBook(d, "anchor", [
        owner,
        hash32(`doc${String(Math.floor(rnd() * 3))}`),
        hash32("kind"),
        dl,
        SIGNATURE,
      ]);
    if (roll < 0.66) {
      const id = idFor(owner, `cap${String(Math.floor(rnd() * 3))}`);
      const mode = pick([0, 1, 1, 2] as const);
      const gs = [...guardians].sort(() => rnd() - 0.5).slice(0, 1 + Math.floor(rnd() * 3));
      caps.push({ id, owner, guardians: gs });
      return call.vault(d, "create", [
        owner,
        id,
        mode,
        gs,
        1,
        mode === 0 ? ts + 100n + BigInt(Math.floor(rnd() * 8000)) : 0n,
        mode === 1 ? 3_600n + BigInt(Math.floor(rnd() * 3600)) : 0n,
        mode === 2 ? DAYS + BigInt(Math.floor(rnd() * 86_400)) : 0n,
        DAYS,
        hash32("plan"),
        dl,
        SIGNATURE,
      ]);
    }
    if (roll < 0.69) return call.vault(d, "checkIn", [owner, dl, SIGNATURE]);
    if (caps.length === 0) return call.vault(d, "noteOutage", []);
    const c = pick(caps);
    if (roll < 0.74) {
      const g = chance(0.85) ? pick(c.guardians) : pick(guardians);
      requester.set(c.id, g);
      return call.vault(d, "request", [g, c.id, dl, SIGNATURE]);
    }
    if (roll < 0.8) {
      const dropped = requester.get(c.id);
      let gs = [...guardians].sort(() => rnd() - 0.5).slice(0, 1 + Math.floor(rnd() * 3));
      if (dropped && chance(0.6)) gs = gs.filter((x) => x !== dropped);
      if (gs.length === 0) gs = [guardians.find((x) => x !== dropped) ?? owners[0] ?? dropped ?? c.owner];
      c.guardians = gs;
      return call.vault(d, "setGuardians", [
        c.owner,
        c.id,
        gs,
        1,
        hash32(`plan${String(Math.floor(rnd() * 3))}`),
        dl,
        SIGNATURE,
      ]);
    }
    if (roll < 0.83) return call.vault(d, "reject", [c.owner, c.id, dl, SIGNATURE]);
    if (roll < 0.84) return call.vault(d, "releaseNow", [c.owner, c.id, dl, SIGNATURE]);
    if (roll < 0.86) return call.vault(d, "cancel", [c.owner, c.id, dl, SIGNATURE]);
    if (roll < 0.97) return call.vault(d, "finalize", [c.id]);
    return call.vault(d, "noteOutage", []);
  };
  const step = () => pick([30n, 30n, 130n, 200n, 3_700n, 6_000n, DAYS + 10n]);
  return { rnd, pick, chance, one, step };
}

const SEEDS = [11, 2024, 77_031, 5, 918_273, 424_242];
const shapesSeen = new Map<string, number>();
const abiFor = (d: ContractSet, to: Address) =>
  to === d.registry ? mizuhikiRegistryAbi : to === d.vault ? capsuleVaultAbi : anchorBookAbi;

describe("random sequences of calls, several to a block, rebuild to exactly the real logs", () => {
  for (const seed of SEEDS) {
    it(`seed ${String(seed)}`, async () => {
      const chain = await startAnvil();
      try {
        const reader = evmStateReader(chain.client);
        const d = chain.deployment;
        const plan = makePlanner(seed, d);
        let t = T0;
        let total = 0;
        let busiest = 0;
        const shapes = new Set<string>();
        for (let b = 0; b < 160; b++) {
          t += plan.step();
          const silent = plan.chance(0.12);
          if (silent) await chain.setOutage(true);
          const mined = await chain.mine(
            t,
            Array.from({ length: 1 + Math.floor(plan.rnd() * 7) }, () => plan.one(t, chain.deadline(t))),
          );
          if (silent) await chain.setOutage(false);
          const ran = mined.calls.flatMap((m, i) => (m.ok ? [i] : []));
          busiest = Math.max(busiest, ran.length);
          const rebuilt = await rebuildBlockEvents(
            ran.map((i) => nativeOf(mined, i)),
            reader,
            d,
          );
          ran.forEach((i, n) => {
            const real = mined.calls[i];
            if (!real) throw new Error("missing");
            expect(
              rebuilt[n]?.map(strip),
              `seed ${String(seed)} block ${String(b)} (chain block ${mined.block.toString()}), call ${String(i)} of ${String(ran.length)} that ran`,
            ).toEqual(real.events.map(strip));
            const fn = decodeFunctionData({ abi: abiFor(d, real.call.to), data: real.call.data }).functionName;
            const key = `${fn}:${real.events.map((e) => e.eventName).join("+") || "-"}`;
            shapes.add(key);
            shapesSeen.set(key, (shapesSeen.get(key) ?? 0) + 1);
            total++;
          });
        }
        // The run must have been about something: many calls ran, several to a block, across many functions and branches.
        expect(total).toBeGreaterThan(150);
        expect(busiest).toBeGreaterThan(2);
        expect(shapes.size).toBeGreaterThan(10);
      } finally {
        await chain.stop();
      }
    }, 240_000);
  }

  it("between them the sequences ran every branch that depends on state", () => {
    const need = [
      "commit:Committed",
      "commit:-",
      "claimName:NameClaimed+PrimaryNameSet",
      "claimName:NameClaimed",
      "register:CardSet+NameClaimed+PrimaryNameSet",
      "register:CardSet+NameClaimed",
      "releaseName:PrimaryNameSet+NameReleased",
      "releaseName:NameReleased",
      "setPrimaryName:PrimaryNameSet",
      "setGuardians:GuardiansSet",
      "setGuardians:GuardiansSet+RequestRejected",
      "request:ReleaseRequested",
      "reject:RequestRejected",
      "releaseNow:Released",
      "cancel:Cancelled",
      "finalize:Released",
      "finalize:PqcOutage",
      "noteOutage:PqcOutage",
    ];
    expect(need.filter((k) => !shapesSeen.has(k))).toEqual([]);
  });
});

// ====================================================================================================================
// 5. The whole path: contractEvents over a local chain, some calls native and some EVM, in the same blocks
// ====================================================================================================================

interface Expected {
  blockNumber: bigint;
  eventName: string;
  args: Record<string, unknown>;
  lane: "evm" | "native";
  transactionHash: string;
  logIndex: number;
}
const summary = (e: ContractEvent): Expected => ({
  blockNumber: e.blockNumber,
  eventName: e.eventName,
  args: e.args,
  lane: e.lane,
  transactionHash: e.transactionHash,
  logIndex: e.logIndex,
});
const OWNER_0 = getAddress("0x0000000000000000000000000000000000000201");

/**
 * What QoreChain would show of a local chain whose calls went by two doors. A call by the EVM door keeps its real logs; a
 * call by the native door is a cross-VM message in a CometBFT transaction (several messages may share one) and its logs
 * are withheld from `getLogs`, as they are on QoreChain. `expected` is the one list a reader must get back, built from
 * the real logs of every call in the order the transactions sit in their block.
 */
class Lanes {
  readonly hidden = new Set<string>();
  readonly txs: Tx[] = [];
  readonly expected: Expected[] = [];
  nativeCalls = 0;
  evmCalls = 0;
  multiMessage = 0;
  mixedBlocks = 0;

  /** `plan[i]` is "evm" or a number: calls of the block that ran, in order; equal neighbouring numbers share a transaction. */
  present(
    mined: Mined,
    plan: readonly ("evm" | number)[],
    upperCaseTarget: (i: number) => boolean = () => false,
  ): void {
    const ran = mined.calls.filter((m) => m.ok);
    if (plan.length !== ran.length) throw new Error("a plan for every call that ran");
    let index = 0;
    const doors = new Set<string>();
    for (let i = 0; i < ran.length;) {
      const first = ran[i];
      const lane = plan[i];
      if (!first || lane === undefined) break;
      if (lane === "evm") {
        this.txs.push(evmTx({ height: mined.block, index, ethHash: first.hash }));
        for (const e of first.events) this.expected.push(summary(e));
        this.evmCalls++;
        doors.add("evm");
        i++;
      } else {
        let n = 1;
        while (plan[i + n] === lane) n++;
        const group = ran.slice(i, i + n);
        const tx = nativeTx({
          height: mined.block,
          index,
          msgs: group.map((m, k) => ({
            // The chain keeps the target as the sender wrote it.
            to: upperCaseTarget(i + k) ? getAddress(m.call.to) : m.call.to.toLowerCase(),
            data: m.call.data,
          })),
        });
        this.txs.push(tx);
        group.forEach((m, msgIndex) => {
          this.hidden.add(m.hash);
          m.events.forEach((e, k) =>
            this.expected.push({
              ...summary(e),
              lane: "native",
              transactionHash: tx.hash,
              logIndex: msgIndex * 1000 + k,
            }),
          );
        });
        if (n > 1) this.multiMessage++;
        this.nativeCalls += n;
        doors.add("native");
        i += n;
      }
      index++;
    }
    if (doors.size === 2) this.mixedBlocks++;
  }

  /** The sources for contractEvents over this chain. `tamper` may alter what the EVM endpoint's getLogs returns. */
  sources(chain: Anvil, tamper?: (logs: Log[]) => Log[]) {
    const evm = {
      getBlockNumber: () => chain.client.getBlockNumber({ cacheTime: 0 }),
      getBlock: (a: never) => chain.client.getBlock(a),
      readContract: (a: never) => chain.client.readContract(a),
      getTransaction: (a: never) => chain.client.getTransaction(a),
      getLogs: async (a: never) => {
        const logs = (await chain.client.getLogs(a)).filter((l) => !this.hidden.has(l.transactionHash));
        return tamper ? tamper(logs) : logs;
      },
    } as unknown as EvmSource;
    const n1 = fakeNode(nodes2[0]?.rpc ?? "", this.txs, 10_000_000n);
    const n2 = fakeNode(nodes2[1]?.rpc ?? "", this.txs, 10_000_000n);
    return { evm, nodes: nodes2, fetch: fakeFetch(n1, n2), deployment: chain.deployment, paceMs: 0, retryMs: 0 };
  }
}

describe("a block whose calls came by both doors", () => {
  let chain: Anvil;
  let t = T0;
  const A = getAddress("0x00000000000000000000000000000000000000a1");
  const B = getAddress("0x00000000000000000000000000000000000000b2");
  const G = [1, 2, 3].map((n) =>
    getAddress(`0x00000000000000000000000000000000000001${n.toString(16).padStart(2, "0")}`),
  );
  const secret = keccak256(toBytes("lanes-secret"));
  const commitmentOf = (name: string, owner: Address): Hex =>
    keccak256(
      encodeAbiParameters([{ type: "string" }, { type: "address" }, { type: "bytes32" }], [name, owner, secret]),
    );

  beforeAll(async () => {
    chain = await startAnvil();
  }, 60_000);
  afterAll(async () => {
    await chain.stop();
  });

  const reg = (fn: string, args: unknown[]): Call => call.registry(chain.deployment, fn, args);
  const vault = (fn: string, args: unknown[]): Call => call.vault(chain.deployment, fn, args);

  /** Mine `build`'s calls as one block, present them by the doors in `plan`, and read the whole chain back. */
  async function both(
    build: (ts: bigint, dl: bigint) => Call[],
    plan: ("evm" | number)[],
    dt = 30n,
    lanes = new Lanes(),
    tamper?: (logs: Log[]) => Log[],
  ) {
    t += dt;
    const mined = await chain.mine(t, build(t, chain.deadline(t)));
    expect(mined.calls.every((c) => c.ok)).toBe(true);
    lanes.present(mined, plan);
    const head = await chain.client.getBlockNumber({ cacheTime: 0 });
    const got = contractEvents({
      contracts: [chain.deployment.registry, chain.deployment.vault, chain.deployment.anchorBook],
      fromBlock: mined.block,
      toBlock: head,
      sources: lanes.sources(chain, tamper),
    });
    return { mined, lanes, got };
  }

  it("a native commit after an EVM commit of the same commitment is a no-op, and the other way round it is not", async () => {
    const c1 = keccak256(toBytes("lane-c1"));
    const c2 = keccak256(toBytes("lane-c2"));
    // EVM first: the native commit finds it live and logs nothing. Only the EVM log is read.
    let r = await both(() => [reg("commit", [c1]), reg("commit", [c1])], ["evm", 0]);
    expect((await r.got).map(summary)).toEqual(r.lanes.expected);
    expect((await r.got).map((e) => e.lane)).toEqual(["evm"]);
    // Native first: it records the commitment; the EVM one is the no-op and has no log.
    r = await both(() => [reg("commit", [c2]), reg("commit", [c2])], [0, "evm"]);
    expect((await r.got).map(summary)).toEqual(r.lanes.expected);
    expect((await r.got).map((e) => e.lane)).toEqual(["native"]);
  });

  it("names: the first of two claims in a block is primary whichever door it came by", async () => {
    await both(
      () => [reg("commit", [commitmentOf("lane-a1", A)]), reg("commit", [commitmentOf("lane-a2", A)])],
      [0, "evm"],
    );
    // EVM claim first (primary), native claim second (not).
    let r = await both(
      (_, dl) => [
        reg("claimName", [A, "lane-a1", false, secret, dl, SIGNATURE]),
        reg("claimName", [A, "lane-a2", false, secret, dl, SIGNATURE]),
      ],
      ["evm", 0],
      130n,
    );
    let got = await r.got;
    expect(got.map(summary)).toEqual(r.lanes.expected);
    expect(got.map((e) => [e.lane, e.eventName])).toEqual([
      ["evm", "NameClaimed"],
      ["evm", "PrimaryNameSet"],
      ["native", "NameClaimed"],
    ]);
    // A native release of the primary name and an EVM claim of another, in that order, then the other way round.
    await both(
      () => [reg("commit", [commitmentOf("lane-b1", B)]), reg("commit", [commitmentOf("lane-b2", B)])],
      ["evm", "evm"],
    );
    r = await both(
      (_, dl) => [
        reg("claimName", [B, "lane-b1", false, secret, dl, SIGNATURE]),
        reg("releaseName", [B, "lane-b1", dl, SIGNATURE]),
        reg("claimName", [B, "lane-b2", false, secret, dl, SIGNATURE]),
      ],
      [0, "evm", 1],
      130n,
    );
    got = await r.got;
    expect(got.map(summary)).toEqual(r.lanes.expected);
    expect(got.map((e) => [e.lane, e.eventName])).toEqual([
      ["native", "NameClaimed"],
      ["native", "PrimaryNameSet"],
      ["evm", "PrimaryNameSet"],
      ["evm", "NameReleased"],
      ["native", "NameClaimed"],
      ["native", "PrimaryNameSet"],
    ]);
  });

  it("capsules: a request by one door and a guardian change by the other; an outage by one door and a release by the other", async () => {
    const create = (
      ts: bigint,
      dl: bigint,
      owner: Address,
      tag: string,
      mode: number,
      extra: Partial<Record<"at" | "wait", bigint>>,
    ): Call =>
      vault("create", [
        owner,
        concat([owner, slice(keccak256(toBytes(tag)), 0, 12)]),
        mode,
        [G[0], G[1]],
        1,
        extra.at ?? 0n,
        extra.wait ?? 0n,
        0n,
        86_400n,
        keccak256(toBytes(`plan-${tag}`)),
        dl,
        SIGNATURE,
      ]);
    const idOf = (owner: Address, tag: string): Hex => concat([owner, slice(keccak256(toBytes(tag)), 0, 12)]);
    await both(
      (ts, dl) => [
        create(ts, dl, A, "lane-cap", 1, { wait: 3_600n }),
        create(ts, dl, B, "lane-due", 0, { at: ts + 100n }),
      ],
      [0, "evm"],
    );
    const id = idOf(A, "lane-cap");
    let r = await both(
      (_, dl) => [
        vault("request", [G[0], id, dl, SIGNATURE]),
        vault("setGuardians", [A, id, [G[1], G[2]], 1, keccak256(toBytes("p")), dl, SIGNATURE]),
      ],
      ["evm", 0],
    );
    let got = await r.got;
    expect(got.map(summary)).toEqual(r.lanes.expected);
    expect(got.map((e) => [e.lane, e.eventName])).toEqual([
      ["evm", "ReleaseRequested"],
      ["native", "GuardiansSet"],
      ["native", "RequestRejected"],
    ]);
    // The other way round: a native request, then an EVM setGuardians that drops the requester.
    r = await both(
      (_, dl) => [
        vault("request", [G[1], id, dl, SIGNATURE]),
        vault("setGuardians", [A, id, [G[2]], 1, keccak256(toBytes("q")), dl, SIGNATURE]),
      ],
      [0, "evm"],
    );
    got = await r.got;
    expect(got.map(summary)).toEqual(r.lanes.expected);
    expect(got.map((e) => [e.lane, e.eventName])).toEqual([
      ["native", "ReleaseRequested"],
      ["evm", "GuardiansSet"],
      ["evm", "RequestRejected"],
    ]);
    // A finalize that records an outage (native) and then the owner's release (EVM), while the precompiles are silent.
    await chain.setOutage(true);
    try {
      r = await both(
        (_, dl) => [
          vault("finalize", [idOf(B, "lane-due")]),
          vault("releaseNow", [B, idOf(B, "lane-due"), dl, SIGNATURE]),
        ],
        [0, "evm"],
        300n,
      );
    } finally {
      await chain.setOutage(false);
    }
    got = await r.got;
    expect(got.map(summary)).toEqual(r.lanes.expected);
    expect(got.map((e) => [e.lane, e.eventName])).toEqual([
      ["native", "PqcOutage"],
      ["evm", "Released"],
    ]);
  });

  it("an EVM transaction whose logs the replay does not reproduce makes the block refuse", async () => {
    const c = keccak256(toBytes("lane-tamper"));
    const r = await both(
      () => [reg("commit", [c]), reg("commit", [keccak256(toBytes("lane-tamper-2"))])],
      ["evm", 0],
      30n,
      new Lanes(),
      // The EVM endpoint reports a different time in the Committed log than the chain's own state gives.
      (logs) => logs.map((l) => ({ ...l, data: `0x${"00".repeat(31)}ff` as Hex })),
    );
    const err = await r.got.catch((e: unknown) => e);
    expect((err as ChainError).detail).toBe(XVM_DETAIL.STATE_MISMATCH);
  });

  it("an EVM transaction that reached our contract through another contract cannot be placed, and refuses", async () => {
    const c = keccak256(toBytes("lane-proxy"));
    t += 30n;
    const mined = await chain.mine(t, [reg("commit", [c]), reg("commit", [keccak256(toBytes("lane-proxy-2"))])]);
    const lanes = new Lanes();
    lanes.present(mined, ["evm", 0]);
    const src = lanes.sources(chain);
    // The transaction is reported as sent to some other address.
    const sources = {
      ...src,
      evm: {
        ...src.evm,
        getTransaction: async (a: never) => ({ ...(await chain.client.getTransaction(a)), to: A }),
      } as unknown as EvmSource,
    };
    const err = await contractEvents({
      contracts: [chain.deployment.registry],
      fromBlock: mined.block,
      toBlock: mined.block,
      sources,
    }).catch((e: unknown) => e);
    expect((err as ChainError).detail).toBe(XVM_DETAIL.CANNOT_REBUILD);
  });
});

describe("contractEvents merges real EVM logs with rebuilt native calls, in chain order", () => {
  for (const seed of [3, 808, 60_606]) {
    it(`seed ${String(seed)}: half the calls native (their logs withheld, as on QoreChain), half EVM, in the same blocks`, async () => {
      const chain = await startAnvil();
      try {
        const d = chain.deployment;
        const plan = makePlanner(seed, d);
        const lanes = new Lanes();
        let t = T0;
        for (let b = 0; b < 110; b++) {
          t += plan.step();
          const silent = plan.chance(0.1);
          if (silent) await chain.setOutage(true);
          const mined = await chain.mine(
            t,
            Array.from({ length: 1 + Math.floor(plan.rnd() * 6) }, () => plan.one(t, chain.deadline(t))),
          );
          if (silent) await chain.setOutage(false);
          const ran = mined.calls.filter((m) => m.ok);
          // Each call that ran goes by one door; neighbours on the native side may share one transaction.
          const doors: ("evm" | number)[] = [];
          let group = b * 100;
          for (let i = 0; i < ran.length; i++) {
            if (plan.chance(0.5)) doors.push("evm");
            else {
              if (doors[i - 1] === undefined || doors[i - 1] === "evm" || !plan.chance(0.6)) group++;
              doors.push(group);
            }
          }
          lanes.present(mined, doors, () => plan.chance(0.25));
        }
        expect(lanes.mixedBlocks).toBeGreaterThan(5);
        expect(lanes.multiMessage).toBeGreaterThan(3);
        expect(lanes.nativeCalls).toBeGreaterThan(40);
        expect(lanes.evmCalls).toBeGreaterThan(40);

        const head = await chain.client.getBlockNumber({ cacheTime: 0 });
        const sources = lanes.sources(chain);
        const contracts = [d.registry, d.vault, d.anchorBook];
        const expected = lanes.expected;

        const all = await contractEvents({ contracts, fromBlock: 1n, toBlock: head, sources });
        expect(all.map(summary)).toEqual(expected);
        expect(new Set(all.map((e) => e.lane))).toEqual(new Set(["evm", "native"]));
        // Native events carry the native hash (64 upper-case hex, no 0x) and EVM ones the 0x hash.
        for (const e of all)
          expect(e.transactionHash).toMatch(e.lane === "native" ? /^[0-9A-F]{64}$/ : /^0x[0-9a-f]{64}$/);

        // Filters: by event name, and by argument.
        const committed = await contractEvents({
          contracts,
          fromBlock: 1n,
          toBlock: head,
          eventName: "Committed",
          sources,
        });
        expect(committed.map(summary)).toEqual(expected.filter((e) => e.eventName === "Committed"));
        expect(committed.length).toBeGreaterThan(3);
        const probe = committed[0];
        if (!probe) throw new Error("no commitment");
        const byArg = await contractEvents({
          contracts,
          fromBlock: 1n,
          toBlock: head,
          eventName: "Committed",
          args: { commitment: String(probe.args["commitment"]).toUpperCase().replace("0X", "0x") },
          sources,
        });
        expect(byArg.length).toBeGreaterThan(0);
        expect(byArg.every((e) => e.args["commitment"] === probe.args["commitment"])).toBe(true);
        const byAddress = await contractEvents({
          contracts,
          fromBlock: 1n,
          toBlock: head,
          args: { owner: OWNER_0.toLowerCase() },
          sources,
        });
        expect(byAddress.length).toBeGreaterThan(0);
        expect(byAddress.every((e) => e.args["owner"] === OWNER_0)).toBe(true);
        expect(byAddress.map(summary)).toEqual(expected.filter((e) => e.args["owner"] === OWNER_0));
        // Only the contracts asked for.
        const onlyBook = await contractEvents({ contracts: [d.anchorBook], fromBlock: 1n, toBlock: head, sources });
        expect(onlyBook.length).toBeGreaterThan(0);
        expect(onlyBook.every((e) => e.address === d.anchorBook)).toBe(true);
        expect(onlyBook.map(summary)).toEqual(expected.filter((e) => e.eventName === "Anchored"));
        // A narrower range gives that slice of the same list.
        const mid = expected[Math.floor(expected.length / 2)]?.blockNumber ?? 1n;
        const slice2 = await contractEvents({ contracts, fromBlock: mid, toBlock: head, sources });
        expect(slice2.map(summary)).toEqual(expected.filter((e) => e.blockNumber >= mid));
      } finally {
        await chain.stop();
      }
    }, 240_000);
  }
});

// ====================================================================================================================
// 6. What the chain really served: the saved tx_search answer of the probe transaction
// ====================================================================================================================

/** Registry state as the probe saw it: the commitment did not exist before block 11506370 and was set in it. */
const PROBE = {
  height: 11_506_370n,
  time: 1_796_735_462n,
  commitment: "0x2f3034f7e9604a425f84e88365c7b694c437e78be855631c3be6e057f820a90e" as Hex,
  hash: "019A636528BDBEDCA0DE961F3CACAB56BA29CAA017EB085BDE61B9A685ED1FE0",
};
const probeEvm = (logs: unknown[] = []): EvmSource =>
  ({
    getBlockNumber: () => Promise.resolve(11_600_000n),
    getBlock: () => Promise.resolve({ timestamp: PROBE.time }),
    getLogs: () => Promise.resolve(logs),
    getTransaction: () => Promise.reject(new Error("no EVM transactions in this block")),
    readContract: (a: { functionName: string; blockNumber: bigint }) =>
      Promise.resolve(
        a.functionName === "MAX_COMMIT_AGE"
          ? 86_400n
          : a.functionName === "commitTime"
            ? a.blockNumber >= PROBE.height
              ? PROBE.time
              : 0n
            : 0n,
      ),
  }) as unknown as EvmSource;

/** A fetch that serves the saved answer for the registry's lower-case form and an empty answer for any other query. */
function probeFetch(
  opts: { head?: bigint; extra?: (method: string, params: Record<string, unknown>) => unknown } = {},
): typeof globalThis.fetch {
  const saved = JSON.parse(readFileSync(new URL("./vectors/xvm-tx-search-commit.json", import.meta.url), "utf8")) as {
    result: unknown;
  };
  return ((_url: string, init?: RequestInit) => {
    const body = JSON.parse(init?.body as string) as { id: number; method: string; params: Record<string, unknown> };
    let result: unknown;
    if (body.method === "status")
      result = {
        sync_info: {
          latest_block_height: String(opts.head ?? 11_600_000n),
          latest_block_time: new Date().toISOString(),
        },
      };
    else if (body.method === "tx_search")
      result = String(body.params["query"]).startsWith(
        `crossvm_request.target_contract='${CONTRACTS.registry.toLowerCase()}'`,
      )
        ? saved.result
        : { txs: [], total_count: "0" };
    else throw new Error(`unexpected ${body.method}`);
    return Promise.resolve(Response.json({ jsonrpc: "2.0", id: body.id, result }));
  }) as unknown as typeof globalThis.fetch;
}
const nodes2 = [
  { name: "node 1", rpc: "https://one.test" },
  { name: "node 2", rpc: "https://two.test" },
];

describe("the real tx_search answer of the probe transaction (testnet, block 11506370)", () => {
  it("is found on both nodes and rebuilt to the one event the contract emitted", async () => {
    const events = await contractEvents({
      contracts: [CONTRACTS.registry, CONTRACTS.vault, CONTRACTS.anchorBook],
      fromBlock: PROBE.height - 5n,
      toBlock: PROBE.height + 5n,
      sources: { evm: probeEvm(), nodes: nodes2, fetch: probeFetch(), paceMs: 0, retryMs: 0 },
    });
    expect(events).toEqual([
      {
        address: getAddress(CONTRACTS.registry),
        eventName: "Committed",
        args: { commitment: PROBE.commitment, at: PROBE.time },
        transactionHash: PROBE.hash,
        logIndex: 0,
        blockNumber: PROBE.height,
        lane: "native",
      },
    ]);
  });

  it("the saved transaction is exactly one cross-VM call to the registry's commit(bytes32)", () => {
    const saved = JSON.parse(readFileSync(new URL("./vectors/xvm-tx-search-commit.json", import.meta.url), "utf8")) as {
      result: {
        txs: {
          hash: string;
          height: string;
          index: number;
          tx: string;
          tx_result: { code: number; events: { type: string; attributes: { key: string; value: string }[] }[] };
        }[];
      };
    };
    const raw = saved.result.txs[0];
    if (!raw) throw new Error("no saved transaction");
    const tx: FoundTx = {
      hash: raw.hash,
      height: BigInt(raw.height),
      index: raw.index,
      code: raw.tx_result.code,
      bytes: Uint8Array.from(atob(raw.tx), (c) => c.charCodeAt(0)),
      events: raw.tx_result.events,
    };
    const calls = nativeCallsIn(tx, new Set([CONTRACTS.registry.toLowerCase() as Address]));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ height: PROBE.height, txHash: PROBE.hash, msgIndex: 0 });
    expect(decodeFunctionData({ abi: mizuhikiRegistryAbi, data: calls[0]?.data ?? "0x" })).toEqual({
      functionName: "commit",
      args: [PROBE.commitment],
    });
    // Asked for no registry, nothing is found in it.
    expect(nativeCallsIn(tx, new Set([CONTRACTS.vault.toLowerCase() as Address]))).toEqual([]);
  });

  it("a failed transaction, an unexecuted call, a nested request, a queued call and a foreign contract are not calls of ours", () => {
    const registry = CONTRACTS.registry.toLowerCase() as Address;
    const data = encodeFunctionData({ abi: mizuhikiRegistryAbi, functionName: "commit", args: [PROBE.commitment] });
    const ours = new Set<Address>([registry]);
    const good = nativeTx({ height: 10n, index: 0, msgs: [{ to: registry, data }] });
    expect(nativeCallsIn(good, ours)).toHaveLength(1);
    // Failed in the block (a refused call fails the whole transaction): nothing ran, whatever the events say.
    expect(nativeCallsIn({ ...good, code: 11 }, ours)).toEqual([]);
    // No response, or a response that is not `executed`.
    expect(
      nativeCallsIn(nativeTx({ height: 10n, index: 0, msgs: [{ to: registry, data, status: null }] }), ours),
    ).toEqual([]);
    expect(
      nativeCallsIn(nativeTx({ height: 10n, index: 0, msgs: [{ to: registry, data, status: "queued" }] }), ours),
    ).toEqual([]);
    // An async call has not run when its transaction commits.
    expect(
      nativeCallsIn(nativeTx({ height: 10n, index: 0, msgs: [{ to: registry, data, async: true }] }), ours),
    ).toEqual([]);
    // A request raised by a contract, not by the transaction's own message: another sender in the event.
    expect(
      nativeCallsIn(
        nativeTx({ height: 10n, index: 0, msgs: [{ to: registry, data, eventSender: "qor1othercontract" }] }),
        ours,
      ),
    ).toEqual([]);
    // The event names a message that is not a cross-VM call.
    expect(
      nativeCallsIn(
        nativeTx({ height: 10n, index: 0, msgs: [{ to: registry, data, typeUrl: "/cosmos.bank.v1beta1.MsgSend" }] }),
        ours,
      ),
    ).toEqual([]);
    // Another VM, and another contract.
    expect(
      nativeCallsIn(nativeTx({ height: 10n, index: 0, msgs: [{ to: registry, data, targetVm: "cosmwasm" }] }), ours),
    ).toEqual([]);
    expect(
      nativeCallsIn(
        nativeTx({ height: 10n, index: 0, msgs: [{ to: "0x00000000000000000000000000000000deadbeef", data }] }),
        ours,
      ),
    ).toEqual([]);
    // Two messages in one transaction, a foreign one between them: both of ours, in order, at their own indexes.
    const two = nativeTx({
      height: 10n,
      index: 3,
      msgs: [
        { to: registry, data },
        { to: "0x00000000000000000000000000000000deadbeef", data },
        { to: getAddress(registry), data },
      ],
    });
    expect(nativeCallsIn(two, ours).map((c) => c.msgIndex)).toEqual([0, 2]);
    expect(nativeCallsIn(two, ours).every((c) => c.txHash === two.hash && c.height === 10n)).toBe(true);
  });
});

// ====================================================================================================================
// 7. Two nodes: agreement, disagreement, one down, paging and windows
// ====================================================================================================================

const registryCommit = (i: number): { data: Hex; commitment: Hex } => {
  const commitment = keccak256(toBytes(`commit-${String(i)}`));
  return {
    commitment,
    data: encodeFunctionData({ abi: mizuhikiRegistryAbi, functionName: "commit", args: [commitment] }),
  };
};
const tsOf = (h: bigint): bigint => 1_800_000_000n + h * 2n;

/** An EVM stub for registry commits: `heights` says in which block each commitment was made. */
function commitChain(heights: Map<Hex, bigint>, head = 50_000_000n): EvmSource {
  return {
    getBlockNumber: () => Promise.resolve(head),
    getBlock: (a: { blockNumber: bigint }) => Promise.resolve({ timestamp: tsOf(a.blockNumber) }),
    getLogs: () => Promise.resolve([]),
    getTransaction: () => Promise.reject(new Error("none")),
    readContract: (a: { functionName: string; args?: readonly Hex[]; blockNumber: bigint }) => {
      if (a.functionName === "MAX_COMMIT_AGE") return Promise.resolve(86_400n);
      if (a.functionName !== "commitTime") return Promise.reject(new Error(`unexpected read ${a.functionName}`));
      const at = heights.get(a.args?.[0] ?? "0x");
      return Promise.resolve(at !== undefined && a.blockNumber >= at ? tsOf(at) : 0n);
    },
  } as unknown as EvmSource;
}

describe("two nodes, paging, windows", () => {
  const registry = CONTRACTS.registry;
  const make = (count: number, first = 10n, every = 1n): { txs: Tx[]; heights: Map<Hex, bigint> } => {
    const txs: Tx[] = [];
    const heights = new Map<Hex, bigint>();
    for (let i = 0; i < count; i++) {
      const { commitment, data } = registryCommit(i);
      const height = first + BigInt(i) * every;
      heights.set(commitment, height);
      txs.push(nativeTx({ height, index: 0, msgs: [{ to: registry.toLowerCase(), data }] }));
    }
    return { txs, heights };
  };
  const nodes = (txs: Tx[], head = 50_000_000n) => {
    const a = fakeNode(nodes2[0]?.rpc ?? "", txs, head);
    const b = fakeNode(nodes2[1]?.rpc ?? "", txs, head);
    return { a, b, fetch: fakeFetch(a, b) };
  };
  const ask = (
    n: ReturnType<typeof nodes>,
    heights: Map<Hex, bigint>,
    extra: Partial<Parameters<typeof contractEvents>[0]> = {},
  ) =>
    contractEvents({
      contracts: [registry],
      fromBlock: 1n,
      toBlock: 3_000_000n,
      sources: { evm: commitChain(heights), nodes: nodes2, fetch: n.fetch, paceMs: 0, retryMs: 0 },
      ...extra,
    });

  it("250 transactions come back over three pages, in order, once each", async () => {
    const { txs, heights } = make(250);
    const n = nodes(txs);
    const events = await ask(n, heights, { toBlock: 400_000n });
    expect(events).toHaveLength(250);
    expect(events.map((e) => e.blockNumber)).toEqual(txs.map((t) => t.height));
    expect(events.every((e, i) => e.eventName === "Committed" && e.args["at"] === tsOf(txs[i]?.height ?? 0n))).toBe(
      true,
    );
    // Both nodes were asked, page by page, for the lower-case form and the checksum form.
    for (const node of [n.a, n.b]) {
      const lower = node.seen.filter((q) => q.includes(`'${registry.toLowerCase()}'`));
      expect(lower.length).toBe(3);
      expect(node.seen.filter((q) => q.includes(`'${getAddress(registry)}'`)).length).toBe(1);
    }
  });

  it("a window with more than 1,000 matches is split before it is paged", async () => {
    const { txs, heights } = make(1_150, 1n, 1n);
    const n = nodes(txs);
    const events = await ask(n, heights, { toBlock: 600_000n });
    expect(events).toHaveLength(1_150);
    expect(events.map((e) => e.blockNumber)).toEqual(txs.map((t) => t.height));
    const ranges = n.a.seen
      .filter((q) => q.includes(`'${registry.toLowerCase()}'`))
      .map((q) => /tx\.height<=(\d+)/.exec(q)?.[1]);
    expect(new Set(ranges).size).toBeGreaterThan(2); // the whole window, then its halves
    expect(ranges).toContain("600000");
    const spans = n.a.seen
      .filter((q) => q.includes(`'${registry.toLowerCase()}'`))
      .map((q) => Number(/tx\.height<=(\d+)/.exec(q)?.[1]) - Number(/tx\.height>=(\d+)/.exec(q)?.[1]) + 1);
    expect(Math.max(...spans)).toBeLessThanOrEqual(500_000); // never a window wider than 500,000 blocks
    // A range of several windows is read window by window.
    const wide = await ask(n, heights, { fromBlock: 1n, toBlock: 1_700_000n });
    expect(wide).toHaveLength(1_150);
  });

  it("refuses when the nodes disagree: a different transaction, a different count, an altered result, an error", async () => {
    const { txs, heights } = make(5);
    const cases: [string, (b: ReturnType<typeof fakeNode>) => void][] = [
      ["different count", (b) => void (b.txs = txs.slice(0, 4))],
      [
        "altered position",
        (b) => void (b.tamper = (list) => list.map((x, i) => (i === 2 ? { ...x, index: x.index + 1 } : x))),
      ],
      [
        "altered result code",
        (b) =>
          void (b.tamper = (list) =>
            list.map((x, i) => (i === 1 ? { ...x, tx_result: { ...x.tx_result, code: 3 } } : x))),
      ],
      [
        "altered events",
        (b) =>
          void (b.tamper = (list) =>
            list.map((x, i) => (i === 0 ? { ...x, tx_result: { ...x.tx_result, events: [] } } : x))),
      ],
      [
        "bytes that do not hash to the id",
        (b) =>
          void (b.tamper = (list) => list.map((x, i) => (i === 3 ? { ...x, tx: btoa("not that transaction") } : x))),
      ],
      ["an error answer", (b) => void (b.error = true)],
    ];
    for (const [name, apply] of cases) {
      const n = nodes(txs);
      apply(n.b);
      const err = await ask(n, heights).catch((e: unknown) => e);
      expect(err, name).toBeInstanceOf(ChainError);
      expect((err as ChainError).detail, name).toBe("NODES_DISAGREE");
      expect(isNodesDisagree(err), name).toBe(true);
    }
    // The first node being the odd one out is refused the same way.
    const n = nodes(txs);
    n.a.txs = txs.slice(1);
    expect(isNodesDisagree(await ask(n, heights).catch((e: unknown) => e))).toBe(true);
    // And with both agreeing, the same list comes back.
    expect(await ask(nodes(txs), heights)).toHaveLength(5);
  });

  it("a node that answers 429 is a node that did not answer; a range wider than MAX_SPAN is a caller error", async () => {
    const { txs, heights } = make(3);
    const n = nodes(txs);
    const limited = ((url: string, init?: RequestInit) =>
      url === nodes2[1]?.rpc
        ? Promise.resolve(new Response("slow down", { status: 429, headers: { "retry-after": "1" } }))
        : n.fetch(url, init)) as typeof globalThis.fetch;
    const err = await contractEvents({
      contracts: [registry],
      fromBlock: 1n,
      toBlock: 3_000_000n,
      sources: { evm: commitChain(heights), nodes: nodes2, fetch: limited, paceMs: 0, retryMs: 0 },
    }).catch((e: unknown) => e);
    expect((err as ChainError).detail).toBe("ONE_NODE");
    await expect(
      contractEvents({
        contracts: [registry],
        fromBlock: 1n,
        toBlock: MAX_SPAN + 1n,
        sources: { evm: commitChain(heights), nodes: nodes2, fetch: n.fetch, paceMs: 0, retryMs: 0 },
      }),
    ).rejects.toBeInstanceOf(RangeError);
  });

  it("one node down: refused unless the person says yes (and only asked once); both down: unreachable", async () => {
    const { txs, heights } = make(120);
    const n = nodes(txs);
    n.b.down = true;
    // No one to ask: refused.
    expect(((await ask(n, heights).catch((e: unknown) => e)) as ChainError).detail).toBe("ONE_NODE");
    // "never": refused even when a person is there.
    let asked = 0;
    setOneNodeConsent(() => {
      asked++;
      return Promise.resolve(true);
    });
    try {
      const never = await contractEvents({
        contracts: [registry],
        fromBlock: 1n,
        toBlock: 3_000_000n,
        sources: { evm: commitChain(heights), nodes: nodes2, fetch: n.fetch, paceMs: 0, retryMs: 0, oneNode: "never" },
      }).catch((e: unknown) => e);
      expect((never as ChainError).detail).toBe("ONE_NODE");
      expect(asked).toBe(0);
      // The person says yes: one node's answers are used, the question asked once however many pages follow.
      expect(await ask(n, heights)).toHaveLength(120);
      expect(asked).toBe(1);
      setOneNodeConsent(() => Promise.resolve(false));
      expect(((await ask(n, heights).catch((e: unknown) => e)) as ChainError).detail).toBe("ONE_NODE");
    } finally {
      setOneNodeConsent(undefined);
    }
    n.a.down = true;
    const both = (await ask(n, heights).catch((e: unknown) => e)) as ChainError;
    expect(both.code).toBe("NETWORK");
    expect(both.detail).toBe("NODES_UNREACHABLE");
  });
});

// ====================================================================================================================
// 8. How far the nodes can be trusted to have everything
// ====================================================================================================================

describe("the horizon", () => {
  const heights = new Map<Hex, bigint>();
  const mk = (head: bigint, otherHead: bigint) => {
    const a = fakeNode(nodes2[0]?.rpc ?? "", [], head);
    const b = fakeNode(nodes2[1]?.rpc ?? "", [], otherHead);
    return { a, b, fetch: fakeFetch(a, b) };
  };
  const src = (n: ReturnType<typeof mk>, evmHead: bigint) => ({
    evm: commitChain(heights, evmHead),
    nodes: nodes2,
    fetch: n.fetch,
    paceMs: 0,
    retryMs: 0,
  });

  it("is the lowest of the EVM head and both nodes' heads less one block", async () => {
    expect(await eventsHorizon(src(mk(1_000n, 1_000n), 5_000n))).toBe(999n);
    expect(await eventsHorizon(src(mk(1_000n, 1_003n), 5_000n))).toBe(999n);
    expect(await eventsHorizon(src(mk(1_004n, 1_000n), 5_000n))).toBe(999n);
    expect(await eventsHorizon(src(mk(1_000n, 1_000n), 500n))).toBe(500n);
  });

  it("a range past it is cut by scanContractEvents (which says where) and refused by contractEvents", async () => {
    const n = mk(1_000n, 1_000n);
    const scan = await scanContractEvents({
      contracts: [CONTRACTS.registry],
      fromBlock: 900n,
      toBlock: 5_000n,
      sources: src(n, 5_000n),
    });
    expect(scan).toEqual({ events: [], scannedTo: 999n });
    const err = await contractEvents({
      contracts: [CONTRACTS.registry],
      fromBlock: 900n,
      toBlock: 1_000n,
      sources: src(n, 5_000n),
    }).catch((e: unknown) => e);
    expect((err as ChainError).detail).toBe(XVM_DETAIL.AHEAD);
    expect(
      await contractEvents({
        contracts: [CONTRACTS.registry],
        fromBlock: 900n,
        toBlock: 999n,
        sources: src(n, 5_000n),
      }),
    ).toEqual([]);
    // Nothing to read when the range starts past it, or runs backwards.
    expect(
      (
        await scanContractEvents({
          contracts: [CONTRACTS.registry],
          fromBlock: 1_200n,
          toBlock: 2_000n,
          sources: src(n, 5_000n),
        })
      ).events,
    ).toEqual([]);
    expect(
      await contractEvents({ contracts: [CONTRACTS.registry], fromBlock: 20n, toBlock: 10n, sources: src(n, 5_000n) }),
    ).toEqual([]);
  });

  it("with one node down it needs the person's yes and a node that is not stale", async () => {
    const n = mk(1_000n, 1_000n);
    n.b.down = true;
    setOneNodeConsent(() => Promise.resolve(true));
    try {
      expect(await eventsHorizon(src(n, 5_000n))).toBe(999n);
      n.a.headTime = Date.now() - 3_600_000;
      const stale = await eventsHorizon(src(n, 5_000n)).catch((e: unknown) => e);
      expect((stale as ChainError).detail).toBe("STALE_NODE");
    } finally {
      setOneNodeConsent(undefined);
    }
  });
});

// ====================================================================================================================
// 9. Old releases keep their EVM logs; native calls are searched only for this deployment
// ====================================================================================================================

describe("contracts outside this deployment", () => {
  it("an earlier release's logs are decoded with the contract's ABI; no native search is made for it", async () => {
    const abi = mizuhikiRegistryAbi;
    const owner = getAddress("0x00000000000000000000000000000000000000a1");
    const cardHash = keccak256(toBytes("old-card"));
    const topics = encodeEventTopics({ abi, eventName: "CardSet", args: { owner } });
    const log = {
      address: CONTRACTS.v1.registry,
      topics,
      data: encodeAbiParameters([{ type: "bytes32" }], [cardHash]),
      blockNumber: 77n,
      transactionHash: `0x${"11".repeat(32)}`,
      transactionIndex: 0,
      logIndex: 4,
    };
    const foreign = { ...log, topics: [keccak256(toBytes("Unknown(uint256)"))] as Hex[], logIndex: 5 };
    const n1 = fakeNode(nodes2[0]?.rpc ?? "", [], 5_000n);
    const n2 = fakeNode(nodes2[1]?.rpc ?? "", [], 5_000n);
    const evm = { ...commitChain(new Map()), getLogs: () => Promise.resolve([log, foreign]) } as unknown as EvmSource;
    const events = await contractEvents({
      contracts: [CONTRACTS.v1.registry],
      fromBlock: 1n,
      toBlock: 100n,
      sources: { evm, nodes: nodes2, fetch: fakeFetch(n1, n2), paceMs: 0, retryMs: 0 },
    });
    expect(events).toEqual([
      {
        address: getAddress(CONTRACTS.v1.registry),
        eventName: "CardSet",
        args: { owner, cardHash },
        transactionHash: log.transactionHash,
        logIndex: 4,
        blockNumber: 77n,
        lane: "evm",
      },
    ]);
    expect(n1.seen.filter((q) => q.startsWith("tx_search"))).toEqual([]);
  });
});
