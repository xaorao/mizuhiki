import { beforeEach, describe, expect, it, vi } from "vitest";
import { stringToHex, toHex } from "viem";
import { parseAddress } from "@qorechain/qoresign";
import {
  deriveAccount,
  linkSigner,
  membershipHash,
  newPhrase,
  signRecord,
  signWithLink,
  toHex as bytesHex,
  type AccountKeys,
  type JoinProof,
} from "@mizuhiki/core";

// provenRequests (rooms/engine.ts) against a chain stand-in: roles, notes, the clock and keys as QoreChain would
// give them. The records themselves are really signed, with fresh accounts, and checked by the real code.
const chain = vi.hoisted(() => ({
  roles: new Map<string, number>(),
  notes: new Map<string, { n: number; value: `0x${string}`; at: bigint }[]>(),
  now: 2_000_000_000n,
  keys: new Map<string, Uint8Array>(),
  room: { epoch: 1n, membershipHash: "0x" },
}));
vi.mock("@mizuhiki/chain", async (orig) => {
  const real = await orig<typeof import("@mizuhiki/chain")>();
  return {
    ...real,
    readRoom: vi.fn(() =>
      Promise.resolve({
        owner: null,
        epoch: chain.room.epoch,
        membershipHash: chain.room.membershipHash,
        distributionHash: "0x",
        closed: false,
      }),
    ),
    roleOnChain: vi.fn((_rid: string, evm: string) => Promise.resolve(chain.roles.get(evm.toLowerCase()) ?? 0)),
    readNotes: vi.fn((author: string, scope: string) => Promise.resolve(chain.notes.get(`${author}|${scope}`) ?? [])),
    chainNow: vi.fn(() => Promise.resolve(chain.now)),
    pqKeyChecked: vi.fn((a: string) =>
      Promise.resolve({
        key: { registered: chain.keys.has(a), publicKey: chain.keys.get(a) ?? null, possessionProven: true },
        check: { nodes: 2, height: 1n },
      }),
    ),
  };
});
const { provenRequests } = await import("../../src/rooms/engine");
const { derive } = await import("../../src/rooms/derive");
type Engine = typeof import("../../src/rooms/engine");
type JoinRequest = Parameters<Engine["provenRequests"]>[3][number];
type RoomDetail = Parameters<Engine["provenRequests"]>[1];
type MemberRow = RoomDetail["members"][number];

const INVITE = "0123456789abcdef0123";
const seed = new Uint8Array(32).fill(5);
const make = () => {
  const k = deriveAccount(newPhrase(24));
  chain.keys.set(k.address.bech32, k.pq.publicKey);
  return k;
};
const admin = make();
// Room ids start with the creator's address (core newRoomId).
const ROOM = `${parseAddress(admin.address.bech32).hex.slice(2).toLowerCase()}f9b01ced2d562e41ac19`;
const member = make();
const joiner = make();
const evm = (k: AccountKeys) => parseAddress(k.address.bech32).hex.toLowerCase();
const sign = <T>(k: AccountKeys, body: T) =>
  signRecord({ kind: "room", body, signer: k.address.bech32, classical: k.classical, pq: k.pq });
const iso = (secs: bigint) => new Date(Number(secs) * 1000).toISOString();
const packed = (flag: bigint, k: AccountKeys) =>
  toHex((flag << 160n) | BigInt(parseAddress(k.address.bech32).hex), { size: 32 });
const note = (author: AccountKeys, scope: string, value: `0x${string}`, at: bigint) => {
  const key = `${author.address.bech32}|room:${ROOM}:${scope}`;
  const list = chain.notes.get(key) ?? [];
  list.push({ n: list.length + 1, value, at });
  chain.notes.set(key, list);
};

const row = (k: AccountKeys, role: MemberRow["role"]): MemberRow => ({
  roomId: ROOM,
  address: k.address.bech32,
  role,
  permissions: ["send", "files", "add", "info", "pin"],
  status: "active",
  joinedEpoch: 1,
  firstEpoch: 1,
  lastEpoch: null,
  lastReadSeq: "0",
  muted: false,
  joinedAt: "2026-11-29T00:00:00Z",
});
const members = [row(admin, "owner"), row(member, "member")];
const detail: RoomDetail = {
  id: ROOM,
  epoch: 1,
  owner: admin.address.bech32,
  me: members[0] as MemberRow,
  members,
  epochs: [],
  settings: null,
  closed: false,
};
const derived = () => derive([], members, []);

/** A join through the link, made by `by` (the link's creator), signed by the joiner and the link key, dated `at`. */
function linkRequest(by: AccountKeys, at: bigint, expiresAt: string | null = null): JoinRequest {
  const invite = sign(by, {
    type: "invite-link" as const,
    roomId: ROOM,
    invite: INVITE,
    linkKey: bytesHex(linkSigner(seed).publicKey),
    createdBy: by.address.bech32,
    expiresAt,
  });
  const body = {
    type: "join-request" as const,
    roomId: ROOM,
    invite: INVITE,
    address: joiner.address.bech32,
    at: iso(at),
  };
  const proof: JoinProof = {
    kind: "link",
    invite,
    request: sign(joiner, body),
    linkSignature: signWithLink(seed, body),
  };
  return { roomId: ROOM, address: joiner.address.bech32, inviteId: INVITE, status: "pending", at: iso(at), proof };
}

beforeEach(() => {
  chain.roles.clear();
  chain.notes.clear();
  chain.now = 2_000_000_000n;
  chain.roles.set(evm(admin), 3); // owner on chain
  chain.room = { epoch: 1n, membershipHash: membershipHash(ROOM, 1n, members) };
});

describe("provenRequests", () => {
  it("a link join signed by the joiner and the link, under an admin's record, is proved", async () => {
    const r = await provenRequests(ROOM, detail, derived(), [linkRequest(admin, chain.now - 60n)]);
    expect(r.proven).toHaveLength(1);
    expect(r.auto).toHaveLength(0); // no approval note: approval needed, nobody is let in without asking
  });

  it("is let in without asking only when QoreChain's newest approval note says so, with its history choice", async () => {
    note(admin, "approval", toHex(2n, { size: 32 }), chain.now - 100n); // approval off, share past messages
    const r = await provenRequests(ROOM, detail, derived(), [linkRequest(admin, chain.now - 60n)]);
    expect(r.auto).toHaveLength(1);
    expect(r.historyDefault).toBe("share");
    note(admin, "approval", toHex(1n, { size: 32 }), chain.now - 50n); // turned back on
    expect((await provenRequests(ROOM, detail, derived(), [linkRequest(admin, chain.now - 60n)])).auto).toHaveLength(0);
  });

  it("a link revoked on QoreChain proves nothing", async () => {
    note(admin, "revoked-links", stringToHex(INVITE, { size: 32 }), chain.now - 10n);
    expect((await provenRequests(ROOM, detail, derived(), [linkRequest(admin, chain.now - 60n)])).proven).toHaveLength(
      0,
    );
  });

  it("a proof from before the person's removal is not reused; a blocked person is not let in until unblocked", async () => {
    note(admin, "members", packed(1n, joiner), chain.now - 30n); // removed
    expect((await provenRequests(ROOM, detail, derived(), [linkRequest(admin, chain.now - 60n)])).proven).toHaveLength(
      0,
    );
    expect((await provenRequests(ROOM, detail, derived(), [linkRequest(admin, chain.now - 10n)])).proven).toHaveLength(
      1,
    );
    note(admin, "members", packed(2n, joiner), chain.now - 5n); // blocked
    expect((await provenRequests(ROOM, detail, derived(), [linkRequest(admin, chain.now - 1n)])).proven).toHaveLength(
      0,
    );
    note(admin, "members", packed(3n, joiner), chain.now - 2n); // unblocked
    expect((await provenRequests(ROOM, detail, derived(), [linkRequest(admin, chain.now - 1n)])).proven).toHaveLength(
      1,
    );
  });

  it("a removal note from someone who is not an on-chain admin does not count", async () => {
    note(member, "members", packed(2n, joiner), chain.now - 5n);
    expect((await provenRequests(ROOM, detail, derived(), [linkRequest(admin, chain.now - 1n)])).proven).toHaveLength(
      1,
    );
  });

  it("a proof dated ahead of QoreChain's clock proves nothing", async () => {
    expect(
      (await provenRequests(ROOM, detail, derived(), [linkRequest(admin, chain.now + 3600n)])).proven,
    ).toHaveLength(0);
  });

  it("a member's link counts while their rights include add, and stops when an on-chain admin's rights note removes it", async () => {
    expect((await provenRequests(ROOM, detail, derived(), [linkRequest(member, chain.now - 60n)])).proven).toHaveLength(
      1,
    );
    note(admin, "rights", packed(0b11n, member), chain.now - 30n); // send and files only
    expect((await provenRequests(ROOM, detail, derived(), [linkRequest(member, chain.now - 60n)])).proven).toHaveLength(
      0,
    );
  });

  it("an expired link is never let in automatically, by QoreChain's clock", async () => {
    note(admin, "approval", toHex(0n, { size: 32 }), chain.now - 100n);
    const r = await provenRequests(ROOM, detail, derived(), [
      linkRequest(admin, chain.now - 600n, iso(chain.now - 300n)),
    ]);
    expect(r.proven).toHaveLength(1); // asked before it expired: an admin may still let them in
    expect(r.auto).toHaveLength(0);
  });

  it("proves nothing while room lines are unchecked, or when the member list does not match the chain", async () => {
    const d = { ...derived(), unchecked: 1 };
    expect((await provenRequests(ROOM, detail, d, [linkRequest(admin, chain.now - 60n)])).proven).toHaveLength(0);
    chain.room = { epoch: 1n, membershipHash: membershipHash(ROOM, 1n, [members[0] as MemberRow]) };
    expect((await provenRequests(ROOM, detail, derived(), [linkRequest(admin, chain.now - 60n)])).proven).toHaveLength(
      0,
    );
  });

  it("a forged link signature, or a request signed by someone else, proves nothing", async () => {
    const good = linkRequest(admin, chain.now - 60n);
    const p = good.proof as Extract<JoinProof, { kind: "link" }>;
    const otherLink = {
      ...good,
      proof: { ...p, linkSignature: signWithLink(new Uint8Array(32).fill(6), p.request.body) },
    };
    const notTheirs = {
      ...good,
      proof: { ...p, request: { ...sign(member, p.request.body), signer: joiner.address.bech32 } },
    };
    const r = await provenRequests(ROOM, detail, derived(), [otherLink, notTheirs]);
    expect(r.proven).toHaveLength(0);
    expect(r.unproven).toHaveLength(2);
  });
});
