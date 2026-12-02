import { describe, expect, it } from "vitest";
import { BlockSchema, DEFAULT_THEME, newRoomId, type Block } from "@mizuhiki/core";
import { blockProblem, linkFromPaste, restoreBlock } from "../../src/editor/blocks";
import type { Draft } from "../../src/editor/state";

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

// A Link block's address (editor/blocks.ts). The published manifest has always allowed mailto: links
// (packages/core manifest.ts), but the editor refused every one: a mailto: URL has no host name.
const link = (url: string): Block => ({
  id: "blk123456",
  type: "link",
  on: true,
  archived: false,
  title: "Write to me",
  subtitle: "",
  url,
});

describe("blockProblem: link addresses", () => {
  it("an email link is ready to publish", () => {
    expect(blockProblem(link("mailto:qa@example.org"))).toBeUndefined();
    expect(blockProblem(link("mailto:qa@example.org?subject=Hello%20there"))).toBeUndefined();
    expect(blockProblem(link("mailto:a@example.org,b@example.org"))).toBeUndefined();
  });

  it("an email link without a proper address says what is missing", () => {
    for (const url of ["mailto:", "mailto:?subject=x", "mailto:not-an-address", "mailto:a@b"])
      expect(blockProblem(link(url))).toBe("Add the email address after mailto:, like mailto:you@example.com");
  });

  it("a bare email address is pointed at mailto:", () => {
    expect(blockProblem(link("qa@example.org"))).toBe("For an email address, start it with mailto:");
  });

  it("web links behave as before", () => {
    expect(blockProblem(link("https://example.com"))).toBeUndefined();
    for (const url of ["https://", "javascript:alert(1)", "ftp://example.com", "example.com"])
      expect(blockProblem(link(url))).toBe("Add the full link, starting with https://");
  });

  it("every address the editor accepts is one the published page accepts", () => {
    const ok = ["mailto:qa@example.org", "mailto:qa@example.org?subject=Hi", "https://example.com", "http://x.org"];
    for (const url of ok) {
      expect(blockProblem(link(url))).toBeUndefined();
      expect(() => BlockSchema.parse(link(url))).not.toThrow();
    }
  });
});

describe("linkFromPaste: pasting an email address", () => {
  it("makes an email link, not a login to the address's host", () => {
    expect(linkFromPaste("qa@example.org")?.href).toBe("mailto:qa@example.org");
    expect(linkFromPaste("mailto:qa@example.org")?.href).toBe("mailto:qa@example.org");
    expect(linkFromPaste("mailto:")).toBeUndefined();
  });
});

// Archive and Restore (editor/MyPage.tsx). Archiving used to switch a block off, so Restore always brought it back
// switched off, without saying so.
describe("restoreBlock", () => {
  const draft = (blocks: Block[]): Draft => ({
    v: 1,
    manifest: {
      v: 1,
      name: "mzk-test",
      address: "qor1test",
      displayName: "Test",
      bio: "",
      socials: [],
      goal: "business",
      theme: DEFAULT_THEME,
      blocks,
      periodKeys: [],
      version: 1,
      updatedAt: "",
    },
    pending: [],
    checklist: { done: [], skipped: [] },
    savedAt: "",
  });

  it("brings an archived block back switched on or off as it was, at the end of the list", () => {
    const on = { ...link("https://example.com"), id: "blkonon1", archived: true, on: true };
    const off = { ...link("https://example.org"), id: "blkoff01", archived: true, on: false };
    const other = { ...link("https://example.net"), id: "blkother" };
    const d = restoreBlock(restoreBlock(draft([on, off, other]), "blkonon1"), "blkoff01");
    expect(d.manifest.blocks.map((b) => [b.id, b.archived, b.on])).toEqual([
      ["blkother", false, true],
      ["blkonon1", false, true],
      ["blkoff01", false, false],
    ]);
  });
});
