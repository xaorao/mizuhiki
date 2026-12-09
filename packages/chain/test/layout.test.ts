import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { REGISTRY_SLOTS } from "../src/registry";
import { VAULT_SLOTS } from "../src/capsules";
import { ANCHOR_SLOTS } from "../src/notes";
import { ESCROW_SLOTS } from "../src/escrow";
import { RECOVERY_SLOTS } from "../src/recovery";

// The storage slots and struct offsets the two-node reads use (registry.ts, rooms.ts, capsules.ts) against the
// contracts' own layout, written by `pnpm contracts:layout` from `forge inspect`. A contract change that moves a slot
// fails here until the readers move with it.
interface Layout {
  storage: { label: string; slot: string; offset: number }[];
  structs: Record<string, { label: string; slot: string; offset: number }[]>;
}
const layout = JSON.parse(
  readFileSync(new URL("../../../contracts/storage-layout.json", import.meta.url), "utf8"),
) as Record<"MizuhikiRegistry" | "CapsuleVault" | "AnchorBook" | "ShopEscrow" | "RecoveryVault", Layout>;
const slotOf = (c: Layout, label: string) => BigInt(c.storage.find((s) => s.label === label)?.slot ?? "-1");
const member = (c: Layout, struct: string, label: string) => {
  const m = c.structs[struct]?.find((x) => x.label === label);
  return m ? { slot: Number(m.slot), offset: m.offset } : undefined;
};

describe("storage layout the readers rely on", () => {
  const reg = layout.MizuhikiRegistry;
  const vault = layout.CapsuleVault;

  it("registry mappings", () => {
    expect(slotOf(reg, "ownerOfName")).toBe(REGISTRY_SLOTS.ownerOfName);
    expect(slotOf(reg, "cardHashOf")).toBe(REGISTRY_SLOTS.cardHashOf);
    expect(slotOf(reg, "primaryName")).toBe(REGISTRY_SLOTS.primaryName);
    expect(slotOf(reg, "rooms")).toBe(REGISTRY_SLOTS.rooms);
    expect(slotOf(reg, "roleOf")).toBe(REGISTRY_SLOTS.roleOf);
  });

  it("a room: owner and epoch packed in word 0, then the two hashes and closed", () => {
    expect(member(reg, "Room", "owner")).toEqual({ slot: 0, offset: 0 });
    expect(member(reg, "Room", "epoch")).toEqual({ slot: 0, offset: 20 });
    expect(member(reg, "Room", "membershipHash")).toEqual({ slot: 1, offset: 0 });
    expect(member(reg, "Room", "distributionHash")).toEqual({ slot: 2, offset: 0 });
    expect(member(reg, "Room", "closed")).toEqual({ slot: 3, offset: 0 });
  });

  it("vault mappings", () => {
    expect(slotOf(vault, "_capsules")).toBe(VAULT_SLOTS.capsules);
    expect(slotOf(vault, "_guardians")).toBe(VAULT_SLOTS.guardians);
    expect(slotOf(vault, "lastCheckIn")).toBe(VAULT_SLOTS.lastCheckIn);
  });

  it("a capsule's fields where readCapsule reads them", () => {
    const want: Record<string, { slot: number; offset: number }> = {
      owner: { slot: 0, offset: 0 },
      mode: { slot: 0, offset: 20 },
      status: { slot: 0, offset: 21 },
      threshold: { slot: 0, offset: 22 },
      releaseAt: { slot: 0, offset: 23 },
      waitSeconds: { slot: 1, offset: 0 },
      quietSeconds: { slot: 1, offset: 8 },
      accessSeconds: { slot: 1, offset: 16 },
      createdAt: { slot: 1, offset: 24 },
      requestedAt: { slot: 2, offset: 0 },
      releasedAt: { slot: 2, offset: 8 },
      requestedBy: { slot: 3, offset: 0 },
      planHash: { slot: 4, offset: 0 },
    };
    for (const [label, at] of Object.entries(want)) expect(member(vault, "Capsule", label)).toEqual(at);
    expect(vault.structs["Capsule"]).toHaveLength(Object.keys(want).length);
  });

  it("an AnchorBook record, where the page floor reads it", () => {
    const book = layout.AnchorBook;
    expect(slotOf(book, "_anchors")).toBe(ANCHOR_SLOTS.anchors);
    expect(member(book, "Anchor", "at")).toEqual({ slot: 0, offset: 0 });
    expect(member(book, "Anchor", "blockNumber")).toEqual({ slot: 0, offset: 8 });
    expect(member(book, "Anchor", "kind")).toEqual({ slot: 1, offset: 0 });
  });

  it("shop escrow: the entry's words where readEscrowEntry reads them (W7.4)", () => {
    const e = layout.ShopEscrow;
    expect(slotOf(e, "nonceOf")).toBe(ESCROW_SLOTS.nonceOf);
    expect(slotOf(e, "_entries")).toBe(ESCROW_SLOTS.entries);
    expect(slotOf(e, "heldTotal")).toBe(ESCROW_SLOTS.heldTotal);
    const want: Record<string, { slot: number; offset: number }> = {
      status: { slot: 0, offset: 0 },
      seller: { slot: 0, offset: 1 },
      deliverer: { slot: 1, offset: 0 },
      token: { slot: 2, offset: 0 },
      refundTo: { slot: 3, offset: 0 },
      held: { slot: 4, offset: 0 },
      refunded: { slot: 5, offset: 0 },
      depositedAt: { slot: 6, offset: 0 },
      deliverBy: { slot: 6, offset: 8 },
      refundUntil: { slot: 6, offset: 16 },
      deliveredAt: { slot: 6, offset: 24 },
      orderRef: { slot: 7, offset: 0 },
      buyerSecretHash: { slot: 8, offset: 0 },
      deliveryHash: { slot: 9, offset: 0 },
    };
    for (const [label, at] of Object.entries(want)) expect(member(e, "Entry", label), label).toEqual(at);
  });

  it("recovery vault: setups, contacts and attempts where recovery.ts reads them (W7.5)", () => {
    const r = layout.RecoveryVault;
    expect(slotOf(r, "_setups")).toBe(RECOVERY_SLOTS.setups);
    expect(slotOf(r, "isContact")).toBe(RECOVERY_SLOTS.isContact);
    expect(slotOf(r, "_attempts")).toBe(RECOVERY_SLOTS.attempts);
    expect(slotOf(r, "approved")).toBe(RECOVERY_SLOTS.approved);
    expect(slotOf(r, "pqcOutageAt")).toBe(RECOVERY_SLOTS.pqcOutageAt);
    expect(member(r, "Setup", "version")).toEqual({ slot: 0, offset: 0 });
    expect(member(r, "Setup", "threshold")).toEqual({ slot: 0, offset: 4 });
    expect(member(r, "Setup", "contacts")).toEqual({ slot: 1, offset: 0 });
    const want: Record<string, { slot: number; offset: number }> = {
      owner: { slot: 0, offset: 0 },
      status: { slot: 0, offset: 20 },
      version: { slot: 0, offset: 21 },
      approvals: { slot: 0, offset: 25 },
      openedAt: { slot: 1, offset: 0 },
      waitFrom: { slot: 1, offset: 8 },
      releasedAt: { slot: 1, offset: 16 },
      keyHash: { slot: 2, offset: 0 },
    };
    for (const [label, at] of Object.entries(want)) expect(member(r, "Attempt", label), label).toEqual(at);
  });
});
