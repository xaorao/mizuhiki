/**
 * Spare key and recovery on real testnet keys and a real Postgres (spec 5.13,
 * ARCHITECTURE 8d): signed invites and acceptances checked against the chain,
 * pieces sealed per contact, a new device's request answered by contacts,
 * held for the wait, cancellable by the owner, released only with the
 * request's secret; the phrase rebuilt from the released pieces; a test run;
 * the offline reader's challenge. Recoveries of an owner whose contacts are on RecoveryVault (ARCHITECTURE 8s, W7.5)
 * run through it on testnet: the attempt is opened there, contacts approve there, the owner's veto stops it there, and
 * no piece is handed over before the contract releases it. The 48-hour wait cannot pass inside a test: for the one test
 * of what follows a release, the chain read reports that attempt released (everything else about it is real); the
 * contract's own release rules are proven in contracts/test/RecoveryVault.t.sol.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signSiwq } from "@qorechain/qoresign";
import { generateSealKeys, recipientOf, sealKeysFromSeed } from "@qorechain/qoreseal";
import {
  Purpose,
  combinePhrase,
  fromBase64Url,
  fromUtf8,
  openItem,
  randomBytes,
  sealItem,
  sha256Hex,
  recordHash,
  signRecord,
  type Signed,
  splitPhrase,
  toBase64Url,
  toHex,
  utf8,
  solvePow,
} from "@mizuhiki/core";
import { ensurePersona, type ReadyPersona } from "@mizuhiki/testnet";
import {
  approveRecovery,
  configureRelay,
  finalizeRecovery,
  openRecoveryAttempt,
  readAttempt,
  recoveryKeyHash,
  recoverySetupOf,
  setRecoveryContacts,
  vetoRecovery,
  type Owner,
} from "@mizuhiki/chain";
import type { FastifyInstance } from "fastify";
import { runMigrations } from "@mizuhiki/db";
import { loadConfig } from "../../src/config";
import { buildServer } from "../../src/server";

/** Attempts this file treats as released by RecoveryVault: the only thing simulated here, see the header. */
const released = vi.hoisted(() => new Set<string>());
vi.mock("@mizuhiki/chain", async (original) => {
  const real = await original<typeof import("@mizuhiki/chain")>();
  return {
    ...real,
    readAttempt: async (...args: Parameters<typeof real.readAttempt>) => {
      const a = await real.readAttempt(...args);
      return released.has(args[0].toLowerCase()) && a.status === "waiting"
        ? { ...a, status: "released" as const, releasedAt: a.time, releasesAt: 0n }
        : a;
    },
  };
});

const DB = "postgres://mizuhiki:mizuhiki-local-dev@127.0.0.1:5432/mizuhiki_test";
let app: FastifyInstance;
let close: () => Promise<void>;
let owner: ReadyPersona;
let contacts: ReadyPersona[];
let stranger: ReadyPersona;
const tokens = new Map<string, string>();
type P = ReadyPersona & { phrase: string; seal: ReturnType<typeof generateSealKeys> };
const p = (x: ReadyPersona) => x as unknown as P;

async function auth(x: ReadyPersona) {
  let t = tokens.get(x.address);
  if (!t) {
    const c = (await app.inject({ method: "POST", url: "/auth/challenge", payload: { address: x.address } })).json<{
      message: string;
      nonce: string;
    }>();
    t = (
      await app.inject({
        method: "POST",
        url: "/auth/verify",
        payload: {
          nonce: c.nonce,
          signature: signSiwq({ message: c.message, classicalKey: x.classical, pqKey: x.pq }),
        },
      })
    ).json<{ token: string }>().token;
    tokens.set(x.address, t);
  }
  return { authorization: `Bearer ${t}` };
}
const put = async (bytes: Uint8Array) =>
  (
    await app.inject({
      method: "PUT",
      url: "/blobs",
      headers: { "content-type": "application/octet-stream" },
      payload: Buffer.from(bytes),
    })
  ).json<{ hash: string }>().hash;
const blob = async (h: string) => new Uint8Array((await app.inject({ url: `/blobs/${h}` })).rawPayload);
const sign = (x: ReadyPersona, body: unknown) =>
  signRecord({ kind: "recovery", body, signer: x.address, classical: x.classical, pq: x.pq });
/** The owner's signed contact set as the tests build it up: each confirm or removal is the next version. */
const invites = new Map<string, unknown>();
const accepts = new Map<string, unknown>();
let setMembers: { address: string; invite: string; accept: string }[] = [];
let setVersion = 0;
const nextSet = (owner: ReadyPersona, members: typeof setMembers) =>
  sign(owner, {
    v: 1,
    type: "contact-set",
    owner: owner.address,
    version: setVersion + 1,
    contacts: members,
    at: new Date().toISOString(),
  });
/** The contact-set version the pieces test saved (RecoveryVault's numbering, which outlives this database). */
let v1 = 0;
const code = (r: { json: () => unknown }) => (r.json() as { error: { code: string } }).error.code;
const asOwner = (x: ReadyPersona): Owner => ({ address: x.address, classical: x.classical, pq: x.pq, evm: x.evm });
/** The next contact-set version: past RecoveryVault's, which outlives this test database between runs. */
const nextVersion = async () => (await recoverySetupOf(owner.evm)).version + 1;
/** Opens the attempt for a new device on RecoveryVault, as its browser does (here sent by a funded persona). */
const openAttempt = async (d: ReturnType<typeof newDevice>) =>
  (await openRecoveryAttempt(owner.evm, recoveryKeyHash(d.recipient), asOwner(stranger))).id;

beforeAll(async () => {
  await runMigrations(DB);
  const postgres = (await import("postgres")).default;
  const sql = postgres(DB);
  await sql`truncate recovery_settings, recovery_contacts, recovery_requests, recovery_answers, recovery_challenges, recovery_offline_items, sessions, auth_nonces, cards, blobs`;
  await sql.end();
  const cfg = loadConfig({
    ...process.env,
    NODE_ENV: "test",
    DATABASE_URL: DB,
    BLOB_DIR: mkdtempSync(join(tmpdir(), "mzk-rec-")),
    RECOVERY_DELAY_SECONDS: "2",
  });
  ({ app, close } = await buildServer(cfg));
  configureRelay(undefined);
  owner = await ensurePersona("rec-api-owner");
  contacts = [await ensurePersona("rec-api-c1"), await ensurePersona("rec-api-c2"), await ensurePersona("rec-api-c3")];
  stranger = await ensurePersona("rec-api-stranger");
  for (const x of [owner, ...contacts, stranger])
    await app.inject({ method: "PUT", url: "/cards", headers: await auth(x), payload: { card: x.card } });
}, 900_000);

afterAll(async () => close());

/** One new device's view of a request: a one-time key and its secret. */
function newDevice() {
  const keys = generateSealKeys();
  const secret = toBase64Url(randomBytes(32));
  return {
    keys,
    secret,
    recipient: { mlkem: toHex(keys.mlkemPublicKey), x25519: toHex(keys.x25519PublicKey) },
    secretHash: sha256Hex(utf8(secret)),
  };
}

/** The body a new device posts: who, its one-time key, its secret's hash, the anti-spam stamp, and its attempt. */
async function requestBody(who: string, d: ReturnType<typeof newDevice>, attemptId?: string) {
  const bits = (await app.inject({ url: "/drop/config" })).json<{ powBits: number }>().powBits;
  const name = who.trim().replace(/^@/, "").toLowerCase();
  return {
    who,
    recipient: d.recipient,
    secretHash: d.secretHash,
    pow: solvePow(`recovery:${name}`, d.secretHash, bits),
    ...(attemptId ? { attemptId } : {}),
  };
}

/** A contact's device answering: open their piece, re-seal it to the one-time key. */
async function answer(c: ReadyPersona, requestId: string, recipient: { mlkem: string; x25519: string }) {
  const help = (await app.inject({ url: "/recovery/helping", headers: await auth(c) })).json<{
    owners: { owner: string; piece: string; pieceVersion: number }[];
  }>();
  const mine = help.owners.find((o) => o.owner === owner.address);
  if (!mine) throw new Error("no piece");
  const piece = openItem({
    purpose: Purpose.recoveryShare(String(mine.pieceVersion)),
    envelope: await blob(mine.piece),
    keys: p(c).seal,
    context: c.address,
  });
  const s = sealItem({
    purpose: Purpose.recoveryAnswer(requestId),
    readers: [
      { mlkemPublicKey: Buffer.from(recipient.mlkem, "hex"), x25519PublicKey: Buffer.from(recipient.x25519, "hex") },
    ],
    plaintext: piece,
    anonymous: true,
  });
  return app.inject({
    method: "POST",
    url: `/recovery/requests/${requestId}/answer`,
    headers: await auth(c),
    payload: { envelope: await put(s.envelope) },
  });
}

describe("recovery", () => {
  it("contacts: signed invite, acceptance only by the contact, confirm after acceptance", async () => {
    const at = new Date().toISOString();
    const self = sign(owner, {
      v: 1,
      type: "contact-invite",
      owner: owner.address,
      contact: owner.address,
      note: "",
      at,
    });
    expect(
      code(
        await app.inject({
          method: "POST",
          url: "/owner/recovery/contacts",
          headers: await auth(owner),
          payload: { invite: self },
        }),
      ),
    ).toBe("SELF");
    const forged = {
      ...sign(stranger, {
        v: 1,
        type: "contact-invite",
        owner: owner.address,
        contact: contacts[0]?.address,
        note: "",
        at,
      }),
      signer: owner.address,
    };
    expect(
      code(
        await app.inject({
          method: "POST",
          url: "/owner/recovery/contacts",
          headers: await auth(owner),
          payload: { invite: forged },
        }),
      ),
    ).toBe("BAD_SIGNATURE");
    for (const c of contacts) {
      const inv = sign(owner, {
        v: 1,
        type: "contact-invite",
        owner: owner.address,
        contact: c.address,
        note: "You know me best.",
        at,
      });
      invites.set(c.address, inv);
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/owner/recovery/contacts",
            headers: await auth(owner),
            payload: { invite: inv },
          })
        ).statusCode,
      ).toBe(201);
    }
    const c0 = contacts[0] as ReadyPersona;
    expect(
      code(
        await app.inject({
          method: "POST",
          url: `/owner/recovery/contacts/${c0.address}/confirm`,
          headers: await auth(owner),
        }),
      ),
    ).toBe("NOT_ACCEPTED");
    const wrong = {
      ...sign(stranger, { v: 1, type: "contact-accept", owner: owner.address, contact: c0.address, at }),
      signer: c0.address,
    };
    expect(
      code(
        await app.inject({
          method: "POST",
          url: `/recovery/helping/${owner.address}/accept`,
          headers: await auth(c0),
          payload: { accept: wrong },
        }),
      ),
    ).toBe("BAD_SIGNATURE");
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/recovery/helping/${owner.address}/accept`,
          headers: await auth(stranger),
          payload: { accept: wrong },
        })
      ).statusCode,
    ).toBe(404);
    for (const c of contacts) {
      const acc = sign(c, { v: 1, type: "contact-accept", owner: owner.address, contact: c.address, at });
      accepts.set(c.address, acc);
      expect(
        (
          await app.inject({
            method: "POST",
            url: `/recovery/helping/${owner.address}/accept`,
            headers: await auth(c),
            payload: { accept: acc },
          })
        ).statusCode,
      ).toBe(200);
      const confirm = async (payload?: object) =>
        (
          await app.inject({
            method: "POST",
            url: `/owner/recovery/contacts/${c.address}/confirm`,
            headers: await auth(owner),
            ...(payload ? { payload } : {}),
          })
        ).statusCode;
      const member = {
        address: c.address,
        invite: recordHash(invites.get(c.address) as Signed<unknown>),
        accept: recordHash(acc),
      };
      // Confirming is the owner's signed decision: the next version of their contact set, naming this contact.
      expect(await confirm()).toBe(400);
      expect(await confirm({ set: nextSet(owner, setMembers) })).toBe(400); // does not name them
      const set = nextSet(owner, [...setMembers, member]);
      expect(await confirm({ set })).toBe(200);
      setMembers = [...setMembers, member];
      setVersion++;
    }
  });

  it("pieces: one per confirmed contact, sealed to each, on RecoveryVault first; refused if stale or incomplete", async () => {
    v1 = await nextVersion();
    const set = await splitPhrase(p(owner).phrase, 3, 2);
    const pieces: { contact: string; envelope: string }[] = [];
    for (const [i, c] of contacts.entries()) {
      const s = sealItem({
        purpose: Purpose.recoveryShare(String(v1)),
        readers: [recipientOf(p(c).seal)],
        plaintext: set.shares[i] as Uint8Array,
        context: c.address,
        anonymous: true,
      });
      pieces.push({ contact: c.address, envelope: await put(s.envelope) });
    }
    const save = async (version: number, list = pieces, threshold = 2) =>
      app.inject({
        method: "PUT",
        url: "/owner/recovery/pieces",
        headers: await auth(owner),
        payload: { version, threshold, pieces: list },
      });
    // Not on QoreChain yet: refused, so no recovery can ever count approvals from a set the contract does not hold.
    expect(code(await save(v1))).toBe("NOT_ON_CHAIN");
    expect(code(await save(v1, pieces.slice(0, 2)))).toBe("CONTACTS_CHANGED");
    await setRecoveryContacts(
      asOwner(owner),
      v1,
      contacts.map((c) => c.evm),
      2,
    );
    expect(await recoverySetupOf(owner.evm)).toEqual({ version: v1, threshold: 2, count: 3 });
    // The chain holds threshold 2: pieces saved under another threshold are refused.
    expect(code(await save(v1, pieces, 3))).toBe("NOT_ON_CHAIN");
    expect((await save(v1)).statusCode).toBe(200);
    expect(code(await save(v1))).toBe("STALE");
    const mine = (await app.inject({ url: "/owner/recovery", headers: await auth(owner) })).json<{
      settings: { version: number; threshold: number };
    }>();
    expect(mine.settings).toMatchObject({ version: v1, threshold: 2 });
    // A contact's piece opens only with that contact's key, and alone it is not the phrase.
    const c0 = contacts[0] as ReadyPersona;
    const env = await blob(pieces[0]?.envelope ?? "");
    expect(() =>
      openItem({
        purpose: Purpose.recoveryShare(String(v1)),
        envelope: env,
        keys: p(contacts[1] as ReadyPersona).seal,
        context: c0.address,
      }),
    ).toThrow();
    await expect(
      combinePhrase(
        [
          openItem({
            purpose: Purpose.recoveryShare(String(v1)),
            envelope: env,
            keys: p(c0).seal,
            context: c0.address,
          }),
        ],
        2,
      ),
    ).rejects.toThrow();
  });

  let cancelled = "";
  it("a stranger's recovery request can be cancelled by the owner; cancelled requests take no answers", async () => {
    const d = newDevice();
    expect(
      code(
        await app.inject({
          method: "POST",
          url: "/recovery/requests",
          payload: await requestBody(stranger.address, d),
        }),
      ),
    ).toBe("NO_RECOVERY");
    // The owner's contacts are on RecoveryVault: a request without an attempt there, or naming another key's, is refused.
    expect(
      code(
        await app.inject({ method: "POST", url: "/recovery/requests", payload: await requestBody(owner.address, d) }),
      ),
    ).toBe("NO_ATTEMPT");
    const elsewhere = await openAttempt(newDevice());
    expect(
      code(
        await app.inject({
          method: "POST",
          url: "/recovery/requests",
          payload: await requestBody(owner.address, d, elsewhere),
        }),
      ),
    ).toBe("NO_ATTEMPT");
    const attemptId = await openAttempt(d);
    const r = (
      await app.inject({
        method: "POST",
        url: "/recovery/requests",
        payload: await requestBody(owner.address, d, attemptId),
      })
    ).json<{ id: string; attemptId: string }>();
    expect(r.attemptId).toBe(attemptId.toLowerCase());
    cancelled = r.id;
    const seen = async () =>
      (await app.inject({ url: "/owner/recovery", headers: await auth(owner) }))
        .json<{ requests: { id: string; status: string; approvals: number | null }[] }>()
        .requests.find((x) => x.id === r.id);
    expect(await seen()).toMatchObject({ status: "open", approvals: 0 });
    // A contact approves on QoreChain with their own key; their piece is still refused before the release.
    const c0 = contacts[0] as ReadyPersona;
    await approveRecovery(asOwner(c0), attemptId, recoveryKeyHash(d.recipient));
    expect(await seen()).toMatchObject({ status: "open", approvals: 1 });
    const helping = async (c: ReadyPersona) =>
      (await app.inject({ url: "/recovery/helping", headers: await auth(c) }))
        .json<{ requests: { id: string; approvedByMe: boolean; answeredByMe: boolean }[] }>()
        .requests.find((x) => x.id === r.id);
    expect(await helping(c0)).toMatchObject({ approvedByMe: true, answeredByMe: false });
    expect(await helping(contacts[1] as ReadyPersona)).toMatchObject({ approvedByMe: false });
    expect(code(await answer(c0, r.id, d.recipient))).toBe("NOT_RELEASED");
    // Only the owner can veto; the owner's veto stops it on chain, and the server follows the chain.
    await expect(vetoRecovery(asOwner(stranger), attemptId)).rejects.toThrow();
    await vetoRecovery(asOwner(owner), attemptId);
    expect((await readAttempt(attemptId)).status).toBe("vetoed");
    expect((await seen())?.status).toBe("cancelled");
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/owner/recovery/requests/${r.id}/cancel`,
          headers: await auth(stranger),
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (await app.inject({ method: "POST", url: `/owner/recovery/requests/${r.id}/cancel`, headers: await auth(owner) }))
        .statusCode,
    ).toBe(200);
    expect(code(await answer(contacts[1] as ReadyPersona, r.id, d.recipient))).toBe("CLOSED");
    const view = (
      await app.inject({ url: `/recovery/requests/${r.id}`, headers: { "x-recovery-secret": d.secret } })
    ).json<{ status: string; pieces: string[] }>();
    expect(view).toMatchObject({ status: "cancelled", pieces: [] });
  });

  it("strangers' requests never block the owner's, need a stamp, and contacts can turn them down (review H2)", async () => {
    // No stamp: refused.
    const d0 = newDevice();
    const bare = await app.inject({
      method: "POST",
      url: "/recovery/requests",
      payload: { who: owner.address, recipient: d0.recipient, secretHash: d0.secretHash },
    });
    expect(bare.statusCode).toBe(400);
    // A stranger fills every open slot for the owner…
    const theirs: string[] = [];
    for (let i = 0; i < 3; i++) {
      const d = newDevice();
      const r = await app.inject({
        method: "POST",
        url: "/recovery/requests",
        payload: await requestBody(owner.address, d, await openAttempt(d)),
      });
      expect(r.statusCode).toBe(201);
      theirs.push(r.json<{ id: string }>().id);
    }
    // …and the owner's own request still gets in: the oldest unanswered one makes room.
    const mine = newDevice();
    const real = await app.inject({
      method: "POST",
      url: "/recovery/requests",
      payload: await requestBody(owner.address, mine, await openAttempt(mine)),
    });
    expect(real.statusCode).toBe(201);
    const state = async (id: string, d?: ReturnType<typeof newDevice>) =>
      d
        ? (await app.inject({ url: `/recovery/requests/${id}`, headers: { "x-recovery-secret": d.secret } })).json<{
            status: string;
          }>().status
        : (await app.inject({ url: "/owner/recovery", headers: await auth(owner) }))
            .json<{ requests: { id: string; status: string }[] }>()
            .requests.find((x) => x.id === id)?.status;
    expect(await state(theirs[0] ?? "")).toBe("cancelled");
    expect(await state(real.json<{ id: string }>().id, mine)).toBe("open");
    // Contacts turn a stranger's request down; once too few are left for the threshold it is cancelled.
    const target = theirs[1] ?? "";
    const dismiss = async (c: ReadyPersona) =>
      app.inject({ method: "POST", url: `/recovery/requests/${target}/dismiss`, headers: await auth(c) });
    expect(
      (await app.inject({ method: "POST", url: `/recovery/requests/${target}/dismiss`, headers: await auth(stranger) }))
        .statusCode,
    ).toBe(403);
    const first = (await dismiss(contacts[0] as ReadyPersona)).json<{ status: string }>();
    expect(first.status).not.toBe("cancelled");
    // The contact who turned it down cannot then answer it.
    expect(code(await answer(contacts[0] as ReadyPersona, target, newDevice().recipient))).toBe("DISMISSED");
    const second = (await dismiss(contacts[1] as ReadyPersona)).json<{ status: string }>();
    expect(second.status).toBe("cancelled");
    // Clean up: the owner cancels what is left, so later tests start clear.
    for (const id of [theirs[2] ?? "", real.json<{ id: string }>().id])
      await app.inject({ method: "POST", url: `/owner/recovery/requests/${id}/cancel`, headers: await auth(owner) });
  });

  it("a real recovery: contacts approve on QoreChain, the contract holds it 48 hours, nothing is released before", async () => {
    const d = newDevice();
    const attemptId = await openAttempt(d);
    const r = (
      await app.inject({
        method: "POST",
        url: "/recovery/requests",
        payload: await requestBody(owner.address, d, attemptId),
      })
    ).json<{ id: string; threshold: number }>();
    expect(r.threshold).toBe(2);
    const junk = sealItem({
      purpose: Purpose.recoveryAnswer(r.id),
      readers: [recipientOf(d.keys)],
      plaintext: randomBytes(33),
      anonymous: true,
    });
    expect(
      code(
        await app.inject({
          method: "POST",
          url: `/recovery/requests/${r.id}/answer`,
          headers: await auth(stranger),
          payload: { envelope: await put(junk.envelope) },
        }),
      ),
    ).toBe("NOT_A_CONTACT");
    // A stranger cannot approve: the contract takes approvals only from this version's contacts.
    await expect(approveRecovery(asOwner(stranger), attemptId, recoveryKeyHash(d.recipient))).rejects.toThrow();
    for (const c of [contacts[1], contacts[2]] as ReadyPersona[])
      await approveRecovery(asOwner(c), attemptId, recoveryKeyHash(d.recipient));
    const a = await readAttempt(attemptId);
    expect(a).toMatchObject({ status: "waiting", approvals: 2, version: v1 });
    expect(a.releasesAt - a.waitFrom).toBe(48n * 3600n);
    const waiting = (
      await app.inject({ url: `/recovery/requests/${r.id}`, headers: { "x-recovery-secret": d.secret } })
    ).json<{ status: string; pieces: string[]; releaseAt: string; approvals: number }>();
    expect(waiting).toMatchObject({ status: "waiting", pieces: [], approvals: 2 });
    // The release time shown is the contract's, not a server timer (this server's is 2 seconds).
    expect(new Date(waiting.releaseAt).getTime()).toBe(Number(a.releasesAt) * 1000);
    expect(code(await answer(contacts[1] as ReadyPersona, r.id, d.recipient))).toBe("NOT_RELEASED");
    await new Promise((res) => setTimeout(res, 2500));
    const still = (
      await app.inject({ url: `/recovery/requests/${r.id}`, headers: { "x-recovery-secret": d.secret } })
    ).json<{ status: string; pieces: string[] }>();
    expect(still).toMatchObject({ status: "waiting", pieces: [] });
    expect(
      (await app.inject({ url: `/recovery/requests/${r.id}`, headers: { "x-recovery-secret": "wrong" } })).statusCode,
    ).toBe(404);
    expect(
      code(
        await app.inject({
          method: "POST",
          url: `/recovery/requests/${r.id}/done`,
          headers: { "x-recovery-secret": d.secret },
        }),
      ),
    ).toBe("NOT_READY");
    // Finalizing early is refused by the contract.
    await expect(finalizeRecovery(attemptId, asOwner(stranger))).rejects.toThrow();
    // The owner's veto still stops it during the wait.
    await vetoRecovery(asOwner(owner), attemptId);
    expect(
      (await app.inject({ url: `/recovery/requests/${r.id}`, headers: { "x-recovery-secret": d.secret } })).json<{
        status: string;
      }>().status,
    ).toBe("cancelled");
    cancelled;
  });

  it("after the release: contacts' pieces go to the new device, only with the secret, and the phrase is rebuilt", async () => {
    const d = newDevice();
    const attemptId = await openAttempt(d);
    const made = await app.inject({
      method: "POST",
      url: "/recovery/requests",
      remoteAddress: "203.0.113.8",
      payload: await requestBody(owner.address, d, attemptId),
    });
    expect(made.statusCode, made.body).toBe(201);
    const r = made.json<{ id: string }>();
    for (const c of [contacts[0], contacts[2]] as ReadyPersona[])
      await approveRecovery(asOwner(c), attemptId, recoveryKeyHash(d.recipient));
    const view = async (secret = d.secret) =>
      (await app.inject({ url: `/recovery/requests/${r.id}`, headers: { "x-recovery-secret": secret } })).json<{
        status: string;
        pieces: string[];
      }>();
    expect((await view()).status).toBe("waiting");
    released.add(attemptId.toLowerCase());
    expect(await view()).toMatchObject({ status: "released", pieces: [] });
    // Released: contacts' devices now hand over their pieces; one piece alone is not enough to release any to it.
    expect((await answer(contacts[0] as ReadyPersona, r.id, d.recipient)).statusCode).toBe(200);
    expect(await view()).toMatchObject({ status: "released", pieces: [] });
    expect((await answer(contacts[2] as ReadyPersona, r.id, d.recipient)).json<{ answered: number }>().answered).toBe(
      2,
    );
    const ready = await view();
    expect(ready.status).toBe("ready");
    expect(ready.pieces).toHaveLength(2);
    expect(
      (await app.inject({ url: `/recovery/requests/${r.id}`, headers: { "x-recovery-secret": "wrong" } })).statusCode,
    ).toBe(404);
    const parts = await Promise.all(
      ready.pieces.map(async (h) =>
        openItem({ purpose: Purpose.recoveryAnswer(r.id), envelope: await blob(h), keys: d.keys }),
      ),
    );
    expect(await combinePhrase(parts, 2)).toBe(p(owner).phrase);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/recovery/requests/${r.id}/done`,
          headers: { "x-recovery-secret": d.secret },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      code(
        await app.inject({
          method: "POST",
          url: `/owner/recovery/requests/${r.id}/cancel`,
          headers: await auth(owner),
        }),
      ),
    ).toBe("DONE");
  });

  it("a test run has no wait and records 'tested' only with enough answers", async () => {
    // Without the owner's signed record naming this device's key, no test starts (contacts check that record).
    const unsigned = newDevice();
    expect(
      code(
        await app.inject({
          method: "POST",
          url: "/owner/recovery/test",
          headers: await auth(owner),
          payload: { recipient: unsigned.recipient, secretHash: unsigned.secretHash },
        }),
      ),
    ).toBe("BAD_SIGNATURE");
    const d = newDevice();
    const t = (
      await app.inject({
        method: "POST",
        url: "/owner/recovery/test",
        headers: await auth(owner),
        payload: {
          recipient: d.recipient,
          secretHash: d.secretHash,
          record: sign(owner, {
            v: 1,
            type: "recovery-test",
            owner: owner.address,
            recipient: d.recipient,
            at: new Date().toISOString(),
          }),
        },
      })
    ).json<{ id: string }>();
    expect(
      code(
        await app.inject({
          method: "POST",
          url: "/owner/recovery/marks",
          headers: await auth(owner),
          payload: { tested: t.id },
        }),
      ),
    ).toBe("NOT_ENOUGH");
    await answer(contacts[0] as ReadyPersona, t.id, d.recipient);
    await answer(contacts[2] as ReadyPersona, t.id, d.recipient);
    const ready = (
      await app.inject({ url: `/recovery/requests/${t.id}`, headers: { "x-recovery-secret": d.secret } })
    ).json<{ status: string; pieces: string[] }>();
    expect(ready.status).toBe("ready");
    const parts = await Promise.all(
      ready.pieces.map(async (h) =>
        openItem({ purpose: Purpose.recoveryAnswer(t.id), envelope: await blob(h), keys: d.keys }),
      ),
    );
    expect(await combinePhrase(parts, 2)).toBe(p(owner).phrase);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/owner/recovery/marks",
          headers: await auth(owner),
          payload: { tested: t.id },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (await app.inject({ url: "/owner/recovery", headers: await auth(owner) })).json<{
        settings: { testedAt: string | null };
      }>().settings.testedAt,
    ).not.toBeNull();
  });

  it("removing a contact clears their piece; re-splitting cancels open requests", async () => {
    const c2 = contacts[2] as ReadyPersona;
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `/owner/recovery/contacts/${c2.address}`,
          headers: await auth(owner),
        })
      ).statusCode,
    ).toBe(400); // a removal is a signed set too
    const without = setMembers.filter((m) => m.address !== c2.address);
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `/owner/recovery/contacts/${c2.address}`,
          headers: await auth(owner),
          payload: { set: nextSet(owner, without) },
        })
      ).statusCode,
    ).toBe(200);
    setMembers = without;
    setVersion++;
    const help = (await app.inject({ url: "/recovery/helping", headers: await auth(c2) })).json<{
      owners: unknown[];
    }>();
    expect(help.owners).toHaveLength(0);
    const d = newDevice();
    const attemptId = await openAttempt(d);
    // From another network: the earlier tests used up this one's hourly allowance of new requests.
    const made = await app.inject({
      method: "POST",
      url: "/recovery/requests",
      remoteAddress: "203.0.113.7",
      payload: await requestBody(owner.address, d, attemptId),
    });
    expect(made.statusCode, made.body).toBe(201);
    const r = made.json<{ id: string }>();
    const v2 = await nextVersion();
    const set = await splitPhrase(p(owner).phrase, 2, 2);
    const pieces = [];
    for (const [i, c] of contacts.slice(0, 2).entries()) {
      const s = sealItem({
        purpose: Purpose.recoveryShare(String(v2)),
        readers: [recipientOf(p(c).seal)],
        plaintext: set.shares[i] as Uint8Array,
        context: c.address,
        anonymous: true,
      });
      pieces.push({ contact: c.address, envelope: await put(s.envelope) });
    }
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/owner/recovery/pieces",
          headers: await auth(owner),
          payload: { version: v2, threshold: 2, pieces },
        })
      ).statusCode,
    ).toBe(409); // not on QoreChain yet
    await setRecoveryContacts(
      asOwner(owner),
      v2,
      contacts.slice(0, 2).map((c) => c.evm),
      2,
    );
    // The removed contact is no longer a contact on chain: they cannot approve the old attempt into a release.
    await expect(
      approveRecovery(asOwner(contacts[2] as ReadyPersona), attemptId, recoveryKeyHash(d.recipient)),
    ).rejects.toThrow();
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/owner/recovery/pieces",
          headers: await auth(owner),
          payload: { version: v2, threshold: 2, pieces },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (await app.inject({ url: `/recovery/requests/${r.id}`, headers: { "x-recovery-secret": d.secret } })).json<{
        status: string;
      }>().status,
    ).toBe("cancelled");
  });

  it("offline reader: only the holder of the offline key gets the item list", async () => {
    const seed = randomBytes(32);
    const k = sealKeysFromSeed(seed);
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/owner/recovery/offline",
          headers: await auth(owner),
          payload: {
            key: { mlkem: toHex(k.mlkemPublicKey), x25519: toHex(k.x25519PublicKey), since: new Date().toISOString() },
          },
        })
      ).statusCode,
    ).toBe(200);
    const ch = (
      await app.inject({ method: "POST", url: "/recovery/offline/challenge", payload: { who: owner.address } })
    ).json<{ id: string; challenge: string }>();
    expect(
      code(
        await app.inject({
          method: "POST",
          url: "/recovery/offline/items",
          payload: { id: ch.id, nonce: "x".repeat(43) },
        }),
      ),
    ).toBe("WRONG_KEY");
    // a wrong key cannot open the challenge
    expect(() =>
      openItem({
        purpose: Purpose.offlineChallenge,
        envelope: fromBase64Url(ch.challenge),
        keys: generateSealKeys(),
        context: ch.id,
      }),
    ).toThrow();
    const ch2 = (
      await app.inject({ method: "POST", url: "/recovery/offline/challenge", payload: { who: owner.address } })
    ).json<{ id: string; challenge: string }>();
    const nonce = fromUtf8(
      openItem({ purpose: Purpose.offlineChallenge, envelope: fromBase64Url(ch2.challenge), keys: k, context: ch2.id }),
    );
    const items = await app.inject({ method: "POST", url: "/recovery/offline/items", payload: { id: ch2.id, nonce } });
    expect(items.statusCode).toBe(200);
    expect(items.json<{ owner: string }>().owner).toBe(owner.address);
    // a challenge works once
    expect(
      (await app.inject({ method: "POST", url: "/recovery/offline/items", payload: { id: ch2.id, nonce } })).statusCode,
    ).toBe(403);
  });
});
