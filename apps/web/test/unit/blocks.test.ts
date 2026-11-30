import { describe, expect, it } from "vitest";
import { newRoomId, type Block } from "@mizuhiki/core";
import { blockProblem } from "../../src/editor/blocks";

// The editor's publish check for a room's page button (editor/blocks.ts). A room made in the first contract release
// no longer exists after the move, so a button for it left in an older draft is flagged and kept off the page, instead
// of making the whole page fail to publish.
const room = (roomId: string): Block => ({
  id: "blk123456",
  type: "room",
  on: true,
  archived: false,
  title: "Join our room",
  subtitle: "",
  roomId,
  invite: `/join/abcdefabcdef#k=${"A".repeat(43)}`,
});

describe("blockProblem: room buttons", () => {
  it("a room made now is ready to publish", () => {
    expect(blockProblem(room(newRoomId("0x80BF57CEAB23CE51A0AeC21EB40efBCE492c91D2")))).toBeUndefined();
  });

  it("a room from the first release is flagged with what to do", () => {
    expect(blockProblem(room("Kq7wXbT2mPz4"))).toBe("This room no longer exists. Remove this block");
  });
});
