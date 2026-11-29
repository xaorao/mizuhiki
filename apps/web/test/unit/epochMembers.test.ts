import { describe, expect, it } from "vitest";
import { membershipHash } from "@mizuhiki/core";
import { epochMembers, type MemberRow } from "../../src/rooms/engine";

// Who the current room key was sealed to, and so whom QoreChain's membership hash covers. The re-key check and the
// room screen's chain check both compare against it; leaving it wrong once made every key change after a leave refuse.
const row = (address: string, status: MemberRow["status"], lastEpoch: number | null, joinedEpoch = 1): MemberRow => ({
  roomId: "r1",
  address,
  role: "member",
  permissions: [],
  status,
  joinedEpoch,
  firstEpoch: 1,
  lastEpoch,
  lastReadSeq: "0",
  muted: false,
  joinedAt: "2026-11-29T00:00:00Z",
});

describe("epochMembers", () => {
  it("is everyone active, plus whoever left during this epoch, and nobody removed or gone earlier", () => {
    const members = [
      row("qor1ana", "active", null),
      row("qor1ben", "left", 3), // left in this epoch: the key has not changed yet, so it still covers Ben
      row("qor1cai", "left", 2), // left earlier: the key changed without Cai
      row("qor1dan", "removed", 2), // removing always changes the key at once
      row("qor1eve", "blocked", 2),
    ];
    expect(epochMembers({ epoch: 3, members }).map((m) => m.address)).toEqual(["qor1ana", "qor1ben"]);
  });

  it("matches the hash recorded for the epoch, before and after the key change that drops the leaver", () => {
    const before = [row("qor1ana", "active", null), row("qor1ben", "left", 3)];
    expect(membershipHash("r1", 3n, epochMembers({ epoch: 3, members: before }))).toBe(
      membershipHash("r1", 3n, [{ address: "qor1ana" }, { address: "qor1ben" }]),
    );
    expect(epochMembers({ epoch: 4, members: before }).map((m) => m.address)).toEqual(["qor1ana"]);
  });
});
