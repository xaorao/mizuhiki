import { beforeEach, describe, expect, it, vi } from "vitest";
import { generateSealKeys, recipientOf } from "@qorechain/qoreseal";
import { Purpose, deriveAccount, newPhrase, sealItem, signRecord, toHex } from "@mizuhiki/core";
import { recoveryAttemptId, recoveryKeyHash } from "@mizuhiki/chain";
import type { Address, Hex } from "viem";

// A contact's hand-over of their piece (recovery/engine.ts answerRequest, the gate every hand-over passes, the
// automatic one included) against a chain stand-in and a server that may lie (security review of W7.5). Keys and
// records are real; only QoreChain's answers and the API are stand-ins.
const chain = vi.hoisted(() => ({
  attempts: new Map<string, Record<string, unknown>>(),
  approved: new Set<string>(),
  setupVersion: 0,
  pq: new Map<string, Uint8Array>(),
}));
const sent = vi.hoisted(() => {
  const piece: Uint8Array = new Uint8Array(0);
  const posts: string[] = [];
  return { posts, piece };
});
vi.mock("@mizuhiki/chain", async (orig) => {
  const real = await orig<typeof import("@mizuhiki/chain")>();
  return {
    ...real,
    readAttempt: vi.fn((id: string) => Promise.resolve(chain.attempts.get(id.toLowerCase()) ?? { status: "none" })),
    hasApproved: vi.fn((id: string, who: string) => Promise.resolve(chain.approved.has(`${id}|${who}`.toLowerCase()))),
    recoverySetupOf: vi.fn(() => Promise.resolve({ version: chain.setupVersion, threshold: 2, count: 2 })),
    pqKeyOnChain: vi.fn((a: string) =>
      Promise.resolve({ registered: chain.pq.has(a), publicKey: chain.pq.get(a), possessionProven: true }),
    ),
  };
});
vi.mock("@/lib/api", () => ({
  api: {
    blob: vi.fn(() => Promise.resolve(sent.piece)),
    put: vi.fn(() => Promise.resolve({ hash: "00" })),
    post: vi.fn((path: string) => {
      sent.posts.push(path);
      return Promise.resolve({ ok: true });
    }),
    get: vi.fn(),
  },
  ApiFailure: class extends Error {},
}));

const { answerRequest } = await import("../../src/recovery/engine");

const ownerKeys = deriveAccount(newPhrase());
const contactKeys = deriveAccount(newPhrase());
const owner = ownerKeys.address.bech32;
const ownerEvm = ownerKeys.address.hex as Address;
const a = {
  keys: contactKeys,
  owner: {
    address: contactKeys.address.bech32,
    classical: contactKeys.classical,
    pq: contactKeys.pq,
    evm: contactKeys.address.hex as Address,
  },
  token: "t",
};
const VERSION = 3;

const h = {
  owners: [
    {
      owner,
      status: "confirmed" as const,
      invite: {} as never,
      piece: "piece",
      pieceVersion: VERSION,
      updatedAt: new Date().toISOString(),
    },
  ],
  requests: [],
};
const tok = a as unknown as Parameters<typeof answerRequest>[0];
const help = h as unknown as Parameters<typeof answerRequest>[1];
const device = generateSealKeys();
const recipient = { mlkem: toHex(device.mlkemPublicKey), x25519: toHex(device.x25519PublicKey) };
const keyHash = recoveryKeyHash(recipient);
const id = recoveryAttemptId(ownerEvm, keyHash);

function request(over: Record<string, unknown> = {}) {
  return {
    id: "rq_1",
    owner,
    recipient,
    test: false,
    version: VERSION,
    threshold: 2,
    status: "released",
    answered: [],
    attemptId: id,
    approvals: 2,
    testRecord: null,
    createdAt: "",
    releaseAt: null,
    cancelledAt: null,
    expiresAt: "",
    ...over,
  } as never;
}
const attempt = (over: Record<string, unknown> = {}) => ({
  status: "released",
  owner: ownerEvm,
  version: VERSION,
  current: { version: VERSION, threshold: 2 },
  keyHash,
  approvals: 2,
  ...over,
});

beforeEach(() => {
  sent.posts.length = 0;
  sent.piece = sealItem({
    purpose: Purpose.recoveryShare(String(VERSION)),
    readers: [recipientOf(contactKeys.seal)],
    plaintext: new Uint8Array(33).fill(5),
    context: contactKeys.address.bech32,
    anonymous: true,
  }).envelope;
  chain.attempts.clear();
  chain.approved.clear();
  chain.setupVersion = VERSION;
  chain.pq.set(owner, ownerKeys.pq.publicKey);
  chain.attempts.set(id.toLowerCase(), attempt());
  chain.approved.add(`${id}|${a.owner.evm}`.toLowerCase());
});

const refused = async (r: never, why: RegExp) => {
  await expect(answerRequest(tok, help, r)).rejects.toThrow(why);
  expect(sent.posts).toEqual([]);
};

describe("a contact's piece leaves the device only when QoreChain and the owner say so", () => {
  it("hands over for a released attempt this contact approved, bound to this owner and key", async () => {
    await answerRequest(tok, help, request());
    expect(sent.posts).toEqual(["/recovery/requests/rq_1/answer"]);
  });

  it("refuses a recipient the server swapped in under a real released attempt", async () => {
    const other = generateSealKeys();
    await refuses(request({ recipient: { mlkem: toHex(other.mlkemPublicKey), x25519: toHex(other.x25519PublicKey) } }));
  });

  it("refuses an attempt id the server names for another owner or key", async () => {
    const foreign: Hex = recoveryAttemptId(deriveAccount(newPhrase()).address.hex as Address, keyHash);
    chain.attempts.set(foreign.toLowerCase(), attempt({ owner: "0x0000000000000000000000000000000000000001" }));
    await refused(request({ attemptId: foreign }), /does not match its record on QoreChain/);
  });

  it("refuses before release, when superseded, for another piece set, and without this contact's approval", async () => {
    chain.attempts.set(id.toLowerCase(), attempt({ status: "waiting" }));
    await refused(request(), /has not released this recovery yet/);
    chain.attempts.set(id.toLowerCase(), attempt({ current: { version: VERSION + 1, threshold: 2 } }));
    await refused(request(), /another set of pieces/);
    chain.attempts.set(id.toLowerCase(), attempt());
    chain.approved.clear();
    await refused(request(), /You did not approve this recovery/);
  });

  it("refuses a request with no attempt for an owner whose contacts are on the vault", async () => {
    await refused(request({ attemptId: null }), /not held on QoreChain/);
  });

  it("a test run: only with the owner's own signed record naming this one-time key", async () => {
    await refused(request({ test: true, attemptId: null }), /not started by the account owner's own key/);
    const record = signRecord({
      kind: "recovery",
      body: { v: 1, type: "recovery-test", owner, recipient, at: new Date().toISOString() },
      signer: owner,
      classical: ownerKeys.classical,
      pq: ownerKeys.pq,
    });
    const other = generateSealKeys();
    await refused(
      request({
        test: true,
        attemptId: null,
        testRecord: record,
        recipient: { mlkem: toHex(other.mlkemPublicKey), x25519: toHex(other.x25519PublicKey) },
      }),
      /not started by the account owner's own key/,
    );
    await answerRequest(tok, help, request({ test: true, attemptId: null, testRecord: record }));
    expect(sent.posts).toEqual(["/recovery/requests/rq_1/answer"]);
  });
});

async function refuses(r: never) {
  await expect(answerRequest(tok, help, r)).rejects.toThrow();
  expect(sent.posts).toEqual([]);
}
