import { describe, expect, it } from "vitest";
import {
  linkKeys,
  linkSigner,
  ManifestSchema,
  newRoomId,
  PassScopeSchema,
  signWithLink,
  verifyLinkSignature,
  type JoinRequest,
} from "../src";
import { toHex } from "../src/bytes";
import { pqKeyFromSeed } from "@qorechain/qoresign";

// The link key behind signed room joins (roomjoin.ts): only someone holding the link's seed can sign with it, its
// signature covers every field of the request, and it is a different key from the link's sealing keys.
const seed = new Uint8Array(32).fill(3);
const request: JoinRequest = {
  type: "join-request",
  roomId: "80bf57ceab23ce51a0aec21eb40efbce492c91d2f9b01ced2d562e41ac19",
  invite: "0123456789abcdef0123",
  address: "qor1rc4djqytss4540lpgllxvanr90ktxl6vxgf054",
  at: "2026-11-29T12:00:00.000Z",
};

describe("invite link signatures", () => {
  const key = toHex(linkSigner(seed).publicKey);

  it("the link key signs a request and anyone with its public half can check it", () => {
    expect(verifyLinkSignature(key, request, signWithLink(seed, request))).toBe(true);
  });

  it("is the same key every time from the same seed, and a different key from another seed", () => {
    expect(toHex(linkSigner(seed).publicKey)).toBe(key);
    expect(toHex(linkSigner(new Uint8Array(32).fill(4)).publicKey)).not.toBe(key);
  });

  it("a signature from another link, or over a changed request, does not check", () => {
    expect(verifyLinkSignature(key, request, signWithLink(new Uint8Array(32).fill(4), request))).toBe(false);
    const sig = signWithLink(seed, request);
    for (const changed of [
      { ...request, address: "qor1szl40n4ty089rg9wcg0tgrhmeeyjeywjgr4y6c" },
      { ...request, roomId: "80bf57ceab23ce51a0aec21eb40efbce492c91d2a9b01ced2d562e41ac19" },
      { ...request, invite: "1123456789abcdef0123" },
      { ...request, at: "2026-11-29T12:00:01.000Z" },
    ])
      expect(verifyLinkSignature(key, changed, sig)).toBe(false);
  });

  it("never throws on damaged input", () => {
    expect(verifyLinkSignature("zz", request, "00")).toBe(false);
    expect(verifyLinkSignature(key, request, "")).toBe(false);
    expect(() => linkSigner(new Uint8Array(31))).toThrow(/damaged/);
  });

  it("is kept apart from the link's sealing keys, which use the raw seed: the signing key comes from a hash of it", () => {
    expect(toHex(linkKeys(seed).seed)).toBe(toHex(seed));
    expect(toHex(pqKeyFromSeed(seed).publicKey)).not.toBe(key);
  });
});

describe("room ids on pages and passes", () => {
  const base = {
    v: 1 as const,
    name: "ana",
    address: "qor1szl40s7nq5sh7fhzn6m8tl3wlqyy2vzmc5dsy4",
    displayName: "Ana",
    theme: { preset: "kinari", wallpaper: { a: "#fff7ee", b: "#fde7ea" }, button: {} },
    goal: "personal",
    blocks: [] as unknown[],
    version: 1,
    updatedAt: "2026-11-30T00:00:00.000Z",
  };
  const roomBlock = (roomId: string) => ({
    id: "blk123456",
    type: "room",
    on: true,
    archived: false,
    title: "Join our room",
    roomId,
    invite: `/join/abcdefabcdef#k=${"A".repeat(43)}`,
  });

  it("a page button for a room made now (its creator's address, then 10 random bytes) is a valid page", () => {
    const id = newRoomId("0x80BF57CEAB23CE51A0AeC21EB40efBCE492c91D2");
    const r = ManifestSchema.safeParse({ ...base, blocks: [roomBlock(id)] });
    expect(r.success ? "ok" : JSON.stringify(r.error.issues.map((i) => i.path.join(".")))).toBe("ok");
  });

  it("a page button for a first-release room id is not", () => {
    const r = ManifestSchema.safeParse({ ...base, blocks: [roomBlock("Kq7wXbT2mPz4")] });
    expect(r.success).toBe(false);
  });

  it("a room pass takes a room id made now, and refuses anything else", () => {
    const id = newRoomId("0x80BF57CEAB23CE51A0AeC21EB40efBCE492c91D2");
    expect(PassScopeSchema.safeParse({ kind: "room", roomId: id, label: "Members" }).success).toBe(true);
    expect(PassScopeSchema.safeParse({ kind: "room", roomId: "Kq7wXbT2mPz4", label: "Members" }).success).toBe(false);
  });
});
