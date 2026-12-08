/**
 * The page floor (packages/chain pagefloor.ts) on the live testnet: an owner records a floor through AnchorBook, and
 * the floor read back on both nodes at one block is that version. A second, lower record is not sent.
 */
import { describe, expect, it } from "vitest";
import { pageFloor, raisePageFloor } from "@mizuhiki/chain";
import { ensurePersona } from "@mizuhiki/testnet";

describe("page floor on QoreChain", () => {
  it("records the version a revocation published, and reads it back from both nodes", async () => {
    const owner = await ensurePersona("pagefloor-owner", { minQor: 3n });
    const before = await pageFloor(owner.address);
    const version = before.version + 1;
    const tx = await raisePageFloor(owner, version);
    expect(tx).toMatch(/^[0-9A-F]{64}$/); // a hybrid-signed native transaction carrying the call (ARCHITECTURE 8s)
    const after = await pageFloor(owner.address);
    expect(after).toEqual({ version, entries: before.entries + 1 });
    // Nothing is sent when the floor already holds.
    expect(await raisePageFloor(owner, version)).toBeNull();
    expect(await raisePageFloor(owner, version - 1)).toBeNull();
  }, 300_000);
});
