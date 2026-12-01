/**
 * /judge, section 5 (rooms), the recorded run: the real record in apps/web/public/evidence/room-removal.json, checked
 * against a QoreChain made from the record's own numbers (the live read is in the e2e test), and opened with the keys
 * it publishes.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { fromBase64Url, fromHex, membershipHash, distributionHash, roomIdBytes32 } from "@mizuhiki/core";
import { checkRecord, tries, type ChainFacts, type RecordFile } from "../../src/judge/roomsRecord";

const rec = JSON.parse(
  readFileSync(new URL("../../public/evidence/room-removal.json", import.meta.url), "utf8"),
) as RecordFile;
const [e1, e2] = rec.epochs;
const ana = rec.people[0];

/** What a QoreChain that agrees with the record would answer. */
function honestChain(): ChainFacts {
  return {
    room: {
      owner: ana.evm as `0x${string}`,
      epoch: 2n,
      membershipHash: e2.membershipHash as `0x${string}`,
      distributionHash: e2.distributionHash as `0x${string}`,
      closed: false,
    },
    check: { nodes: 2, height: 1n },
    events: [
      {
        epoch: 1,
        membershipHash: e1.membershipHash,
        distributionHash: e1.distributionHash,
        by: ana.evm,
        roomId: roomIdBytes32(rec.roomId),
      },
      {
        epoch: 2,
        membershipHash: e2.membershipHash,
        distributionHash: e2.distributionHash,
        by: ana.evm,
        roomId: roomIdBytes32(rec.roomId),
      },
    ],
    authorKey: { registered: true, possessionProven: true, publicKey: fromHex(ana.mlDsa87PublicKey) },
  };
}

describe("the recorded room run", () => {
  it("is what the record says it is: hashes recompute from the bytes it carries", () => {
    expect(rec.network).toBe("qorechain-diana");
    expect(e1.members).toHaveLength(3);
    expect(e2.members).toHaveLength(2);
    expect(e2.members).not.toContain(rec.people[2].address);
    for (const e of rec.epochs) expect(distributionHash(fromBase64Url(e.envelope))).toBe(e.distributionHash);
    expect(
      membershipHash(
        rec.roomId,
        1n,
        e1.members.map((address) => ({ address })),
      ),
    ).toBe(e1.membershipHash);
    expect(
      membershipHash(
        rec.roomId,
        2n,
        e2.members.map((address) => ({ address })),
      ),
    ).toBe(e2.membershipHash);
    expect(roomIdBytes32(rec.roomId)).toBe(rec.roomIdBytes32);
    expect(rec.roomId.startsWith(ana.evm.slice(2).toLowerCase())).toBe(true);
  });

  it("every check passes against a chain that agrees, and each fails when the chain does not", () => {
    expect(checkRecord(rec, honestChain()).filter((c) => !c.ok)).toEqual([]);
    const lies: [string, (c: ChainFacts) => void][] = [
      ["owner", (c) => (c.room.owner = "0x0000000000000000000000000000000000000001")],
      ["epoch", (c) => (c.room.epoch = 3n)],
      ["members", (c) => (c.room.membershipHash = e1.membershipHash as `0x${string}`)],
      ["key2", (c) => (c.room.distributionHash = e1.distributionHash as `0x${string}`)],
      ["event1", (c) => (c.events[0] = null)],
      ["event2", (c) => (c.events[1] = { ...c.events[1]!, by: "0x0000000000000000000000000000000000000001" })],
      ["author", (c) => (c.authorKey = { registered: false, possessionProven: false })],
    ];
    for (const [id, lie] of lies) {
      const c = honestChain();
      lie(c);
      const failed = checkRecord(rec, c)
        .filter((x) => !x.ok)
        .map((x) => x.id);
      expect(failed, id).toContain(id);
    }
  });

  it("Ana, Ben and Cleo's own epoch 1 open; Cleo is refused four ways, each by QoreSeal's own code", () => {
    const { controls, attacks } = tries(rec, fromHex(ana.mlDsa87PublicKey));
    for (const c of controls) expect(c.outcome.opened, c.id).toBe(true);
    expect(controls.find((c) => c.id === "ben-msg2")!.outcome).toMatchObject({ text: rec.messages[1].text });
    expect(controls.find((c) => c.id === "cleo-msg1")!.outcome).toMatchObject({ text: rec.messages[0].text });
    const code = (id: string) => {
      const o = attacks.find((a) => a.id === id)!.outcome;
      return o.opened ? "OPENED" : o.code;
    };
    expect(code("cleo-key2")).toBe("NOT_A_RECIPIENT");
    expect(code("cleo-msg2")).toBe("UNKNOWN_EPOCH");
    expect(code("cleo-forced")).toBe("DECRYPTION_FAILED");
    expect(code("cleo-relabel")).toBe("DECRYPTION_FAILED");
  });

  it("without Ana's key from the chain, no message is called opened", () => {
    const { controls } = tries(rec, null);
    expect(controls.find((c) => c.id === "ben-msg2")!.outcome).toMatchObject({ opened: false, code: "UNCHECKED" });
  });
});
