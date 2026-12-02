/**
 * Replies to anonymous senders (ARCHITECTURE 8n, THREAT_MODEL A10) on a real Postgres with testnet keys: a visitor with
 * no account drops a sealed message with a status id; the status shows delivered, shows "opened" only while the owner
 * allows it, serves the owner's sealed replies, and refuses every wrong id, wrong owner and wrong signature. The server
 * holds only the hash of the id and sealed bytes.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signSiwq } from "@qorechain/qoresign";
import { generateSealKeys, recipientOf } from "@qorechain/qoreseal";
import {
  Purpose,
  fromUtf8,
  newReplySeed,
  openItem,
  publicRecipient,
  recipientOfAddress,
  replyAddress,
  replyKeys,
  replyStatusId,
  sealItem,
  signRecord,
  solvePow,
  statusIdHash,
  toBase64Url,
  utf8,
  verifyRecord,
  type ReplySignature,
} from "@mizuhiki/core";
import { ensurePersona, type ReadyPersona } from "@mizuhiki/testnet";
import type { FastifyInstance } from "fastify";
import { runMigrations } from "@mizuhiki/db";
import { loadConfig } from "../../src/config";
import { buildServer } from "../../src/server";
import { MAX_REPLIES, sweepReplyStatus } from "../../src/routes/replies";

const DB = process.env.DATABASE_URL ?? "postgres://mizuhiki:mizuhiki-local-dev@127.0.0.1:5432/mizuhiki_test";
let app: FastifyInstance;
let close: () => Promise<void>;
let ctxDb: Awaited<ReturnType<typeof buildServer>>["ctx"]["db"];
let owner: ReadyPersona;
let other: ReadyPersona;
let token = "";
let otherToken = "";
let blobDir = "";

async function signIn(p: ReadyPersona): Promise<string> {
  const c = (await app.inject({ method: "POST", url: "/auth/challenge", payload: { address: p.address } })).json<{
    message: string;
    nonce: string;
  }>();
  return (
    await app.inject({
      method: "POST",
      url: "/auth/verify",
      payload: { nonce: c.nonce, signature: signSiwq({ message: c.message, classicalKey: p.classical, pqKey: p.pq }) },
    })
  ).json<{ token: string }>().token;
}

beforeAll(async () => {
  await runMigrations(DB);
  owner = await ensurePersona("freq-api-owner");
  other = await ensurePersona("freq-api-other");
  const postgres = (await import("postgres")).default;
  const sql = postgres(DB);
  await sql`delete from reply_status where owner in (${owner.address}, ${other.address})`;
  await sql`update accounts set show_opened = false where address in (${owner.address}, ${other.address})`;
  await sql.end();
  blobDir = mkdtempSync(join(tmpdir(), "mzk-replies-"));
  const cfg = loadConfig({ ...process.env, NODE_ENV: "test", DATABASE_URL: DB, BLOB_DIR: blobDir });
  const built = await buildServer(cfg);
  ({ app, close } = built);
  ctxDb = built.ctx.db;
  token = await signIn(owner);
  otherToken = await signIn(other);
  for (const [p, t] of [
    [owner, token],
    [other, otherToken],
  ] as const)
    await app.inject({
      method: "PUT",
      url: "/cards",
      headers: { authorization: `Bearer ${t}` },
      payload: { card: p.card },
    });
}, 600_000);

afterAll(async () => close());

const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

/** What a visitor's browser does: a seed, a sealed message carrying the reply address, a drop with the status id. */
async function visitorDrop(
  text: string,
  opts: { seed?: Uint8Array; withReply?: boolean; kind?: string; statusId?: string } = {},
) {
  const seed = opts.seed ?? newReplySeed();
  const payload = {
    v: 1,
    kind: "message",
    text,
    contact: "",
    files: [],
    sentAt: new Date().toISOString(),
    ...(opts.withReply === false ? {} : { replyTo: replyAddress(seed) }),
  };
  const sealed = sealItem({
    purpose: Purpose.message,
    readers: [publicRecipient(owner.seal)],
    plaintext: utf8(JSON.stringify(payload)),
    anonymous: true,
  });
  const bits = (await app.inject({ url: "/drop/config" })).json<{ powBits: number }>().powBits;
  const body = {
    envelope: toBase64Url(sealed.envelope),
    kind: opts.kind ?? "message",
    chunks: [],
    pow: solvePow(owner.address, sealed.hash, bits),
    ...(opts.withReply === false ? {} : { status: { id: opts.statusId ?? replyStatusId(seed) } }),
  };
  const res = await app.inject({ method: "POST", url: `/drop/${owner.address}`, payload: body });
  return { res, seed, sealed, body, id: replyStatusId(seed) };
}

/** What the owner's device does: read the reply address out of the message, seal to it and to themselves, sign. */
function ownerReply(
  drop: { sealed: { hash: string }; seed: Uint8Array },
  text: string,
  over: Partial<ReplySignature> = {},
) {
  const { recipient, id } = recipientOfAddress(replyAddress(drop.seed));
  const sealed = sealItem({
    purpose: Purpose.reply(id),
    readers: [recipient, publicRecipient(owner.seal)],
    plaintext: utf8(JSON.stringify({ v: 1, kind: "reply", text, from: owner.address, inReplyTo: drop.sealed.hash })),
    anonymous: true,
  });
  const body: ReplySignature = {
    status: statusIdHash(id),
    envelope: sealed.hash,
    inReplyTo: drop.sealed.hash,
    at: new Date().toISOString(),
    ...over,
  };
  const sig = signRecord({ kind: "reply", body, signer: owner.address, classical: owner.classical, pq: owner.pq });
  return { sealed, sig, body: { envelope: toBase64Url(sealed.envelope), sig } };
}
const postReply = (hash: string, body: unknown, t = token) =>
  app.inject({ method: "POST", url: `/owner/inbox/${hash}/reply`, headers: bearer(t), payload: body as object });
const status = (id: string) => app.inject({ url: `/status/${id}` });

describe("the status of an anonymous message", () => {
  it("is set up by the drop, and says delivered with nothing about the sender", async () => {
    const d = await visitorDrop("Is the Kyoto studio still free in March?");
    expect(d.res.statusCode, d.res.body).toBe(200);
    expect(d.res.json()).toMatchObject({ hash: d.sealed.hash, status: true });
    const s = await status(d.id);
    expect(s.statusCode).toBe(200);
    expect(s.headers["cache-control"]).toBe("no-store");
    const j = s.json<Record<string, unknown>>();
    expect(j.owner).toBe(owner.address);
    expect(j.replies).toEqual([]);
    expect(typeof j.deliveredAt).toBe("string");
    // The owner has not allowed "opened": the fields are absent, not false.
    expect(j.openedShared).toBe(false);
    expect("opened" in j).toBe(false);
    expect("openedAt" in j).toBe(false);
  });

  it("refuses an unknown, malformed or expired id with one answer, so nothing says which ids exist", async () => {
    const d = await visitorDrop("another");
    const unknown = await status(replyStatusId(newReplySeed()));
    const malformed = await status("not-an-id");
    const shortId = await status(d.id.slice(1));
    const upper = await status(d.id.toUpperCase());
    for (const r of [unknown, malformed, shortId, upper]) {
      expect(r.statusCode).toBe(404);
      expect(r.json()).toEqual(unknown.json());
    }
    // An expired one answers the same way.
    const postgres = (await import("postgres")).default;
    const sql = postgres(DB);
    await sql`update reply_status set expires_at = now() - interval '1 minute' where id_hash = ${statusIdHash(d.id)}`;
    const expired = await status(d.id);
    expect(expired.statusCode).toBe(404);
    expect(expired.json()).toEqual(unknown.json());
    // The sweep then removes the row.
    expect(await sweepReplyStatus(ctxDb)).toBeGreaterThanOrEqual(1);
    const left = await sql`select 1 from reply_status where id_hash = ${statusIdHash(d.id)}`;
    expect(left.length).toBe(0);
    await sql.end();
  });

  it("keeps only the hash of the id: the database never holds the id, the seed or a key", async () => {
    const d = await visitorDrop("what the server must not keep");
    const postgres = (await import("postgres")).default;
    const sql = postgres(DB);
    const rows = await sql`select * from reply_status where envelope = ${d.sealed.hash}`;
    expect(rows.length).toBe(1);
    expect(rows[0]?.id_hash).toBe(statusIdHash(d.id));
    const everything = JSON.stringify(rows);
    for (const secret of [d.id, toBase64Url(d.seed), toBase64Url(replyKeys(d.seed).mlkemPublicKey)])
      expect(everything).not.toContain(secret);
    const env = await sql`select row_to_json(e) as r from envelopes e where hash = ${d.sealed.hash}`;
    for (const secret of [d.id, toBase64Url(d.seed)]) expect(JSON.stringify(env)).not.toContain(secret);
    await sql.end();
  });

  it("is registered only by the request that stored the message: a replay is fine, anyone else's attempt is not", async () => {
    const d = await visitorDrop("first");
    expect(d.res.json().status).toBe(true);
    // The same request again (a lost response, a retry): still set up, nothing duplicated.
    const again = await app.inject({ method: "POST", url: `/drop/${owner.address}`, payload: d.body });
    expect(again.json()).toMatchObject({ hash: d.sealed.hash, status: true });
    // Someone who has the envelope's bytes cannot attach their own status link to it.
    const thief = await app.inject({
      method: "POST",
      url: `/drop/${owner.address}`,
      payload: { ...d.body, status: { id: replyStatusId(newReplySeed()) } },
    });
    expect(thief.json()).toMatchObject({ hash: d.sealed.hash, status: false });
    expect((await status(d.id)).statusCode).toBe(200);
    // A second message cannot take a status id already in use.
    const second = await visitorDrop("second", { statusId: d.id });
    expect(second.res.json().status).toBe(false);
    // And a message sent without one has none, and nobody can add one to it afterwards.
    const plain = await visitorDrop("no reply link", { withReply: false });
    expect(plain.res.json()).not.toHaveProperty("status");
    const lateId = replyStatusId(newReplySeed());
    const late = await app.inject({
      method: "POST",
      url: `/drop/${owner.address}`,
      payload: { ...plain.body, status: { id: lateId } },
    });
    expect(late.json()).toMatchObject({ hash: plain.sealed.hash, status: false });
    expect((await status(lateId)).statusCode).toBe(404);
  });

  it("is refused for a drop an account sends or the owner files for themselves, and for a malformed id, with nothing stored", async () => {
    for (const kind of ["paynote", "invoice", "order", "reply", "request", "proof", "formtags", "formsnaps"]) {
      const d = await visitorDrop("not a message", { kind });
      expect(d.res.statusCode, kind).toBe(400);
      expect(d.res.json().error.dataState, kind).toBe("nothing-stored");
      expect((await status(d.id)).statusCode, kind).toBe(404);
    }
    const bad = await visitorDrop("bad id", { statusId: "XYZ" });
    expect(bad.res.statusCode).toBe(400);
    // (A status link for an uploaded file or a form answer is in replies.uploads.test.ts.)
  });
});

describe("opened", () => {
  it("shows only while the owner allows it, and opening twice or marking unread does not change when", async () => {
    const d = await visitorDrop("did you see this?");
    const hash = d.sealed.hash;
    // The owner allows it; not opened yet.
    const set = await app.inject({
      method: "PUT",
      url: "/owner/reply-settings",
      headers: bearer(token),
      payload: { showOpened: true },
    });
    expect(set.json()).toEqual({ showOpened: true });
    expect((await app.inject({ url: "/owner/reply-settings", headers: bearer(token) })).json()).toEqual({
      showOpened: true,
    });
    let j = (await status(d.id)).json<Record<string, unknown>>();
    expect(j).toMatchObject({ openedShared: true, opened: false, openedAt: null });
    // The owner opens it.
    const opened = await app.inject({
      method: "PATCH",
      url: `/owner/inbox/${hash}`,
      headers: bearer(token),
      payload: { read: true },
    });
    expect(opened.statusCode).toBe(200);
    j = (await status(d.id)).json<Record<string, unknown>>();
    expect(j.opened).toBe(true);
    const firstAt = j.openedAt;
    expect(typeof firstAt).toBe("string");
    // Marking it unread and opening again leaves the first time.
    await app.inject({
      method: "PATCH",
      url: `/owner/inbox/${hash}`,
      headers: bearer(token),
      payload: { read: false },
    });
    await app.inject({ method: "PATCH", url: `/owner/inbox/${hash}`, headers: bearer(token), payload: { read: true } });
    expect((await status(d.id)).json<{ openedAt: string }>().openedAt).toBe(firstAt);
    // The owner turns it off: the visitor learns nothing about it from then on, though it was opened.
    await app.inject({
      method: "PUT",
      url: "/owner/reply-settings",
      headers: bearer(token),
      payload: { showOpened: false },
    });
    j = (await status(d.id)).json<Record<string, unknown>>();
    expect(j.openedShared).toBe(false);
    expect("opened" in j).toBe(false);
    expect("openedAt" in j).toBe(false);
  });

  it("is not changed by someone else's session or by reading the status", async () => {
    const d = await visitorDrop("only the owner opens it");
    await app.inject({
      method: "PUT",
      url: "/owner/reply-settings",
      headers: bearer(token),
      payload: { showOpened: true },
    });
    await app.inject({
      method: "PATCH",
      url: `/owner/inbox/${d.sealed.hash}`,
      headers: bearer(otherToken),
      payload: { read: true },
    });
    await status(d.id);
    expect((await status(d.id)).json()).toMatchObject({ opened: false });
    await app.inject({
      method: "PUT",
      url: "/owner/reply-settings",
      headers: bearer(token),
      payload: { showOpened: false },
    });
  });

  it("needs a signed-in owner, and a real boolean", async () => {
    expect((await app.inject({ url: "/owner/reply-settings" })).statusCode).toBe(401);
    expect(
      (await app.inject({ method: "PUT", url: "/owner/reply-settings", payload: { showOpened: true } })).statusCode,
    ).toBe(401);
    const bad = await app.inject({
      method: "PUT",
      url: "/owner/reply-settings",
      headers: bearer(token),
      payload: { showOpened: "yes" },
    });
    expect(bad.statusCode).toBe(400);
  });
});

describe("the owner's reply", () => {
  it("is stored sealed, served on the status, and opens only with the key from the visitor's seed", async () => {
    const d = await visitorDrop("Please send the quote.");
    const r = ownerReply(d, "Sent to your link. Thank you!");
    const res = await postReply(d.sealed.hash, r.body);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().hash).toBe(r.sealed.hash);
    const s = (await status(d.id)).json<{ replies: { hash: string; at: string; sig: unknown }[] }>();
    expect(s.replies.map((x) => x.hash)).toEqual([r.sealed.hash]);
    // The bytes the visitor fetches are the sealed envelope, nothing else.
    const blob = await app.inject({ url: `/blobs/${r.sealed.hash}` });
    expect(blob.statusCode).toBe(200);
    const bytes = new Uint8Array(blob.rawPayload);
    expect(Buffer.from(bytes).toString("latin1")).not.toContain("Thank you");
    // The visitor's key opens it; the owner's own key opens their copy; nobody else's does.
    const plain = openItem({ purpose: Purpose.reply(d.id), envelope: bytes, keys: replyKeys(d.seed) });
    expect(JSON.parse(fromUtf8(plain))).toMatchObject({ text: "Sent to your link. Thank you!", from: owner.address });
    expect(
      JSON.parse(fromUtf8(openItem({ purpose: Purpose.reply(d.id), envelope: bytes, keys: owner.seal }))).text,
    ).toContain("Thank you");
    expect(() => openItem({ purpose: Purpose.reply(d.id), envelope: bytes, keys: generateSealKeys() })).toThrow();
    expect(() =>
      openItem({ purpose: Purpose.reply(d.id), envelope: bytes, keys: replyKeys(newReplySeed()) }),
    ).toThrow();
    // The signature served beside it is the owner's, over this reply, and checks against the owner's key.
    const sig = s.replies[0]?.sig as Parameters<typeof verifyRecord<ReplySignature>>[0];
    expect(verifyRecord(sig, { kind: "reply", signer: owner.address, pqPublicKey: owner.pq.publicKey }).envelope).toBe(
      r.sealed.hash,
    );
    // Replying counts as opening it, and extends how long the link answers.
    const idx = (await app.inject({ url: "/owner/inbox", headers: bearer(token) })).json<{
      rows: { id: string; reply?: { count: number } }[];
    }>();
    expect(idx.rows.find((x) => x.id === d.sealed.hash)?.reply).toEqual({ count: 1 });
    const mine = (await app.inject({ url: `/owner/inbox/${d.sealed.hash}/replies`, headers: bearer(token) })).json<{
      replies: { hash: string }[];
    }>();
    expect(mine.replies.map((x) => x.hash)).toEqual([r.sealed.hash]);
    // Nobody else sees the owner's list.
    expect(
      (await app.inject({ url: `/owner/inbox/${d.sealed.hash}/replies`, headers: bearer(otherToken) })).json(),
    ).toEqual({ replies: [] });
    expect((await app.inject({ url: `/owner/inbox/${d.sealed.hash}/replies` })).statusCode).toBe(401);
  });

  it("is listed in the owner's Sent box with the message it answers, and nowhere else", async () => {
    const d = await visitorDrop("Can you send the invoice again?");
    const r = ownerReply(d, "Sent again, to your link.");
    expect((await postReply(d.sealed.hash, r.body)).statusCode).toBe(200);
    type Row = {
      id: string;
      kind: string;
      envelope: string;
      ref: string | null;
      read: boolean;
      to: unknown;
      size: number;
      original?: { kind: string; ref: string | null } | null;
    };
    const box = async (b: string, t = token) =>
      (await app.inject({ url: `/owner/inbox?box=${b}`, headers: bearer(t) })).json<{ rows: Row[] }>().rows;
    const row = (await box("sent")).find((x) => x.id === r.sealed.hash);
    expect(row).toMatchObject({
      kind: "anonreply",
      envelope: r.sealed.hash,
      ref: `re:${d.sealed.hash}`,
      read: true,
      to: null,
      original: { kind: "message", ref: null },
    });
    expect(row?.size).toBeGreaterThan(0);
    // The owner opens it on their device with the status id inside the message it answers.
    const bytes = new Uint8Array((await app.inject({ url: `/blobs/${r.sealed.hash}` })).rawPayload);
    expect(
      JSON.parse(fromUtf8(openItem({ purpose: Purpose.reply(d.id), envelope: bytes, keys: owner.seal }))).text,
    ).toBe("Sent again, to your link.");
    // Not in the owner's inbox or archive, and not in anyone else's Sent box.
    for (const b of ["inbox", "archived"]) expect((await box(b)).some((x) => x.id === r.sealed.hash)).toBe(false);
    expect((await box("sent", otherToken)).some((x) => x.id === r.sealed.hash)).toBe(false);
  });

  it("is refused without a session, for another account, for a message with no status, and for an unknown one", async () => {
    const d = await visitorDrop("a message to answer");
    const r = ownerReply(d, "hello");
    const none = await app.inject({ method: "POST", url: `/owner/inbox/${d.sealed.hash}/reply`, payload: r.body });
    expect(none.statusCode).toBe(401);
    const wrongOwner = await postReply(d.sealed.hash, r.body, otherToken);
    expect(wrongOwner.statusCode).toBe(404);
    expect(wrongOwner.json().error.code).toBe("NO_STATUS");
    const plain = await visitorDrop("no way to reply", { withReply: false });
    const toPlain = await postReply(plain.sealed.hash, ownerReply(plain, "hi").body);
    expect(toPlain.statusCode).toBe(404);
    const unknown = await postReply("a".repeat(64), r.body);
    expect(unknown.statusCode).toBe(404);
    expect((await postReply("nothex", r.body)).statusCode).toBe(400);
    // None of it stored a reply.
    expect((await status(d.id)).json<{ replies: unknown[] }>().replies).toEqual([]);
  });

  it("is refused when its signature is not the owner's, or is for a different reply, status or message", async () => {
    const d = await visitorDrop("check every field");
    const good = ownerReply(d, "ok");
    const wrongEnvelope = ownerReply(d, "ok", { envelope: "b".repeat(64) });
    const wrongStatus = ownerReply(d, "ok", { status: "c".repeat(64) });
    const wrongMessage = ownerReply(d, "ok", { inReplyTo: "d".repeat(64) });
    for (const bad of [wrongEnvelope, wrongStatus, wrongMessage]) {
      const res = await postReply(d.sealed.hash, bad.body);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("BAD_SIGNATURE");
    }
    // Signed by someone else.
    const body = ownerReply(d, "ok").body;
    const forged = {
      ...body,
      sig: signRecord({
        kind: "reply",
        body: body.sig.body,
        signer: other.address,
        classical: other.classical,
        pq: other.pq,
      }),
    };
    expect((await postReply(d.sealed.hash, forged)).statusCode).toBe(400);
    // A signature kind that is not a reply.
    expect((await postReply(d.sealed.hash, { ...body, sig: { ...body.sig, kind: "sender" } })).statusCode).toBe(400);
    // Not a sealed envelope, empty, or missing.
    expect((await postReply(d.sealed.hash, { ...body, envelope: toBase64Url(utf8("plain text")) })).statusCode).toBe(
      400,
    );
    expect((await postReply(d.sealed.hash, { sig: body.sig })).statusCode).toBe(400);
    expect((await status(d.id)).json<{ replies: unknown[] }>().replies).toEqual([]);
    // The right one still goes through.
    expect((await postReply(d.sealed.hash, good.body)).statusCode).toBe(200);
    // Sending the same reply again does not store a second copy.
    await postReply(d.sealed.hash, good.body);
    expect((await status(d.id)).json<{ replies: unknown[] }>().replies.length).toBe(1);
  });

  it("cannot be made to land on another status: a message naming a different id than the one registered gets no reply through", async () => {
    // The sender registered one status id but sealed another into the message (a hostile or broken client).
    const registered = replyStatusId(newReplySeed());
    const d = await visitorDrop("mismatched ids", { statusId: registered });
    expect(d.res.json().status).toBe(true);
    // The owner's device signs the status named inside the message; the server holds a different one.
    const res = await postReply(d.sealed.hash, ownerReply(d, "this must not be stored").body);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("BAD_SIGNATURE");
    expect((await status(registered)).json<{ replies: unknown[] }>().replies).toEqual([]);
    expect((await status(d.id)).statusCode).toBe(404);
  });

  it("takes up to the limit of replies to one message and then says so", async () => {
    const d = await visitorDrop("a long thread");
    for (let i = 0; i < MAX_REPLIES; i++) {
      const res = await postReply(d.sealed.hash, ownerReply(d, `reply ${String(i)}`).body);
      expect(res.statusCode, res.body).toBe(200);
    }
    const over = await postReply(d.sealed.hash, ownerReply(d, "one too many").body);
    expect(over.statusCode).toBe(409);
    expect(over.json().error.code).toBe("TOO_MANY");
    expect((await status(d.id)).json<{ replies: unknown[] }>().replies.length).toBe(MAX_REPLIES);
  });

  it("goes away with the status: the sweep removes the replies' rows, and deleting the page removes the status", async () => {
    const d = await visitorDrop("to be swept");
    await postReply(d.sealed.hash, ownerReply(d, "bye").body);
    const postgres = (await import("postgres")).default;
    const sql = postgres(DB);
    expect((await sql`select 1 from reply_messages where id_hash = ${statusIdHash(d.id)}`).length).toBe(1);
    await sql`update reply_status set expires_at = now() - interval '1 minute' where id_hash = ${statusIdHash(d.id)}`;
    await sweepReplyStatus(ctxDb);
    expect((await sql`select 1 from reply_messages where id_hash = ${statusIdHash(d.id)}`).length).toBe(0);
    expect((await status(d.id)).statusCode).toBe(404);
    await sql.end();
  });

  it("is deleted with the owner's page, and the visitor's link then answers nothing", async () => {
    const p = await ensurePersona("freq-api-other");
    // A message to the second persona, whose page is deleted at the end.
    const seed = newReplySeed();
    const sealed = sealItem({
      purpose: Purpose.message,
      readers: [publicRecipient(p.seal)],
      plaintext: utf8(JSON.stringify({ v: 1, kind: "message", text: "to be deleted", replyTo: replyAddress(seed) })),
      anonymous: true,
    });
    const bits = (await app.inject({ url: "/drop/config" })).json<{ powBits: number }>().powBits;
    const drop = await app.inject({
      method: "POST",
      url: `/drop/${p.address}`,
      payload: {
        envelope: toBase64Url(sealed.envelope),
        kind: "message",
        chunks: [],
        pow: solvePow(p.address, sealed.hash, bits),
        status: { id: replyStatusId(seed) },
      },
    });
    expect(drop.json().status).toBe(true);
    expect((await status(replyStatusId(seed))).statusCode).toBe(200);
    const del = await app.inject({
      method: "DELETE",
      url: "/owner/page",
      headers: bearer(otherToken),
      payload: { confirm: "delete my page" },
    });
    expect(del.statusCode).toBe(200);
    expect((await status(replyStatusId(seed))).statusCode).toBe(404);
  });
});

describe("a reply address in a message", () => {
  it("is useless to the server: it is inside the sealed content", async () => {
    const d = await visitorDrop("the reply key travels sealed");
    const stored = new Uint8Array((await app.inject({ url: `/blobs/${d.sealed.hash}` })).rawPayload);
    const latin = Buffer.from(stored).toString("latin1");
    expect(latin).not.toContain(d.id);
    expect(latin).not.toContain(toBase64Url(replyKeys(d.seed).mlkemPublicKey).slice(0, 40));
    // The owner's device reads it after opening, and can seal to it.
    const opened = JSON.parse(fromUtf8(openItem({ purpose: Purpose.message, envelope: stored, keys: owner.seal }))) as {
      replyTo: unknown;
    };
    expect(recipientOfAddress(opened.replyTo).id).toBe(d.id);
    expect(recipientOf(replyKeys(d.seed)).mlkemPublicKey).toEqual(
      recipientOfAddress(opened.replyTo).recipient.mlkemPublicKey,
    );
  });
});
