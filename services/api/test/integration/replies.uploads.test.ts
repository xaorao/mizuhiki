/**
 * Replies to anonymous senders for file request uploads and form answers (ARCHITECTURE 8n, THREAT_MODEL A10), on a real
 * Postgres with testnet keys: a visitor with no account uploads to a request or answers a form with a status id; the
 * status is set up only by the request that stored the envelope, says what was sent, shows "opened" only while the
 * owner allows it (also for answers that arrive already read), serves the owner's sealed reply, and refuses every wrong
 * id, wrong owner and wrong signature. A closed request or form stores nothing, and so keeps no status.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signSiwq } from "@qorechain/qoresign";
import {
  Purpose,
  fileRequestRef,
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
  type FileRequest,
  type FormDef,
  type ReplySignature,
} from "@mizuhiki/core";
import { ensurePersona, type ReadyPersona } from "@mizuhiki/testnet";
import type { FastifyInstance } from "fastify";
import type { Sql } from "postgres";
import { runMigrations } from "@mizuhiki/db";
import { loadConfig } from "../../src/config";
import { buildServer } from "../../src/server";

const DB = process.env.DATABASE_URL ?? "postgres://mizuhiki:mizuhiki-local-dev@127.0.0.1:5432/mizuhiki_test";
const NAME = "mzk-replies-up";
let app: FastifyInstance;
let close: () => Promise<void>;
let owner: ReadyPersona;
let other: ReadyPersona;
let token = "";
let otherToken = "";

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

const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
// Each visitor is a different network address, as in life: the drop and status routes limit per address, and a suite
// that sends this many drops from one would be testing the limit instead.
let visitors = 0;
const visitorAddress = () => `10.${(++visitors >> 8) & 255}.${visitors & 255}.7`;
const sqlOnce = async <T>(f: (sql: Sql) => Promise<T>): Promise<T> => {
  const postgres = (await import("postgres")).default;
  const sql = postgres(DB);
  try {
    return await f(sql);
  } finally {
    await sql.end();
  }
};

const run = Date.now().toString(36);
const REQ_ID = `freq_up_${run}`;
const FORM_ID = `frmup${run}`;
const QUIET_FORM_ID = `frmuq${run}`;
const CLOSED_FORM_ID = `frmuc${run}`;

beforeAll(async () => {
  await runMigrations(DB);
  owner = await ensurePersona("freq-api-owner");
  other = await ensurePersona("freq-api-other");
  await sqlOnce(async (sql) => {
    await sql`delete from reply_status where owner in (${owner.address}, ${other.address})`;
    await sql`update accounts set show_opened = false where address in (${owner.address}, ${other.address})`;
    // The indexer fills names from the registry; it is not running in this suite.
    await sql`insert into names (name, name_hash, address, evm, "primary", claimed_tx, claimed_block) values (${NAME}, ${`test:${NAME}`}, ${owner.address}, ${owner.evm}, true, 'x', 1) on conflict do nothing`;
  });
  const cfg = loadConfig({
    ...process.env,
    NODE_ENV: "test",
    DATABASE_URL: DB,
    BLOB_DIR: mkdtempSync(join(tmpdir(), "mzk-replies-up-")),
  });
  ({ app, close } = await buildServer(cfg));
  token = await signIn(owner);
  otherToken = await signIn(other);
  for (const [p, t] of [
    [owner, token],
    [other, otherToken],
  ] as const)
    await app.inject({ method: "PUT", url: "/cards", headers: bearer(t), payload: { card: p.card } });

  // ---- a file request, and three forms (open, open with notifications off, closed)
  const request = (over: Partial<FileRequest> = {}): FileRequest => ({
    v: 1,
    id: REQ_ID,
    owner: owner.address,
    title: "Documents for the Q4 return",
    description: "Your W-2 and any 1099s.",
    deadline: null,
    allowLate: false,
    naming: "uploader",
    timeZone: "Asia/Tokyo",
    status: "open",
    version: 1,
    updatedAt: new Date().toISOString(),
    ...over,
  });
  const put = await app.inject({
    method: "PUT",
    url: "/owner/file-requests",
    headers: bearer(token),
    payload: {
      record: signRecord({
        kind: "filerequest",
        body: request(),
        signer: owner.address,
        classical: owner.classical,
        pq: owner.pq,
      }),
    },
  });
  expect(put.statusCode, put.body).toBe(200);
  for (const [id, slug, notify, closed] of [
    [FORM_ID, `up-${run}`, true, false],
    [QUIET_FORM_ID, `uq-${run}`, false, false],
    [CLOSED_FORM_ID, `uc-${run}`, true, true],
  ] as const) {
    const draft = (
      await app.inject({
        method: "PUT",
        url: "/blobs",
        payload: Buffer.from(crypto.getRandomValues(new Uint8Array(64))),
        headers: { "content-type": "application/octet-stream" },
      })
    ).json<{ hash: string }>().hash;
    const published = await app.inject({
      method: "PUT",
      url: "/forms",
      headers: bearer(token),
      payload: {
        id,
        slug,
        draftEnvelope: draft,
        publish: signRecord({
          kind: "form",
          body: formDef(id, slug, notify, closed),
          signer: owner.address,
          classical: owner.classical,
          pq: owner.pq,
        }),
      },
    });
    expect(published.statusCode, published.body).toBe(200);
  }
}, 600_000);

afterAll(async () => {
  await sqlOnce(
    (sql) => sql`update accounts set show_opened = false where address in (${owner.address}, ${other.address})`,
  );
  await close();
});

const formDef = (id: string, slug: string, notify: boolean, closed: boolean): FormDef => ({
  v: 1,
  id,
  owner: owner.address,
  name: NAME,
  slug,
  title: "Client intake",
  description: "",
  welcome: { enabled: true, button: "Start", showTime: true },
  blocks: [
    {
      id: "q1",
      kind: "short",
      title: "Your name",
      description: "",
      required: true,
      hidden: false,
      half: false,
      placeholder: "",
    },
  ],
  endings: [{ id: "end", title: "Thanks!", body: "" }],
  logic: [],
  settings: { progress: true, numbers: true, closed, notify, language: "en" },
  readers: [],
  hideReaders: false,
  design: {},
  preview: { title: "", description: "" },
  version: 1,
  updatedAt: new Date().toISOString(),
});

type Door = "upload" | "form" | "quiet-form" | "closed-form";

/** What a visitor's browser does for each door: a seed, a sealed item carrying the reply address, a drop with the status id. */
async function visitorDrop(
  door: Door,
  text: string,
  /** `ref: null` sends the drop without a ref. */
  opts: { seed?: Uint8Array; withReply?: boolean; statusId?: string; ref?: string | null } = {},
) {
  const seed = opts.seed ?? newReplySeed();
  const replyTo = opts.withReply === false ? {} : { replyTo: replyAddress(seed) };
  const formId = door === "form" ? FORM_ID : door === "quiet-form" ? QUIET_FORM_ID : CLOSED_FORM_ID;
  const sealed =
    door === "upload"
      ? sealItem({
          purpose: Purpose.message,
          readers: [publicRecipient(owner.seal)],
          plaintext: utf8(
            JSON.stringify({
              v: 1,
              kind: "message",
              text,
              contact: "Hana Mori",
              files: [],
              sentAt: new Date().toISOString(),
              request: { id: REQ_ID, title: "Documents for the Q4 return" },
              ...replyTo,
            }),
          ),
          anonymous: true,
        })
      : sealItem({
          purpose: Purpose.form(formId),
          readers: [publicRecipient(owner.seal)],
          plaintext: utf8(
            JSON.stringify({
              v: 1,
              formId,
              formVersion: 1,
              answers: { q1: text },
              files: {},
              hidden: {},
              ending: "end",
              startedAt: new Date().toISOString(),
              submittedAt: new Date().toISOString(),
              ...replyTo,
            }),
          ),
          anonymous: true,
        });
  const bits = (await app.inject({ url: "/drop/config" })).json<{ powBits: number }>().powBits;
  const body = {
    envelope: toBase64Url(sealed.envelope),
    kind: door === "upload" ? "filedrop" : "form",
    ...(opts.ref === null ? {} : { ref: opts.ref ?? (door === "upload" ? fileRequestRef(REQ_ID) : `form:${formId}`) }),
    chunks: [],
    pow: solvePow(owner.address, sealed.hash, bits),
    ...(opts.withReply === false ? {} : { status: { id: opts.statusId ?? replyStatusId(seed) } }),
  };
  const res = await app.inject({
    method: "POST",
    url: `/drop/${owner.address}`,
    payload: body,
    remoteAddress: visitorAddress(),
  });
  return { res, seed, sealed, body, id: replyStatusId(seed), formId };
}

/** What the owner's device does: read the reply address out of the item, seal to it and to themselves, sign. */
function ownerReply(drop: { sealed: { hash: string }; seed: Uint8Array }, text: string) {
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
  };
  const sig = signRecord({ kind: "reply", body, signer: owner.address, classical: owner.classical, pq: owner.pq });
  return { sealed, sig, body: { envelope: toBase64Url(sealed.envelope), sig } };
}
const postReply = (hash: string, body: unknown, t = token) =>
  app.inject({ method: "POST", url: `/owner/inbox/${hash}/reply`, headers: bearer(t), payload: body as object });
const status = (id: string) => app.inject({ url: `/status/${id}`, remoteAddress: visitorAddress() });
const setShowOpened = (showOpened: boolean) =>
  app.inject({ method: "PUT", url: "/owner/reply-settings", headers: bearer(token), payload: { showOpened } });
const markRead = (hash: string, t = token) =>
  app.inject({ method: "PATCH", url: `/owner/inbox/${hash}`, headers: bearer(t), payload: { read: true } });

const DOORS: [string, Door, string][] = [
  ["a file request upload", "upload", "filedrop"],
  ["a form answer", "form", "form"],
];

describe.each(DOORS)("the status of %s", (_label, door, kind) => {
  it("is set up by the drop, says what was sent, and says delivered with nothing about the sender", async () => {
    const d = await visitorDrop(door, "my W-2 is attached");
    expect(d.res.statusCode, d.res.body).toBe(200);
    expect(d.res.json()).toMatchObject({ hash: d.sealed.hash, status: true });
    const s = await status(d.id);
    expect(s.statusCode).toBe(200);
    expect(s.headers["cache-control"]).toBe("no-store");
    const j = s.json<Record<string, unknown>>();
    expect(j).toMatchObject({ kind, owner: owner.address, replies: [], openedShared: false });
    expect(typeof j.deliveredAt).toBe("string");
    // Nothing about what was inside or who sent it: not the request, the form, the contact line or the text.
    const everything = JSON.stringify(j);
    for (const secret of [REQ_ID, FORM_ID, "Hana Mori", "my W-2", d.id, toBase64Url(d.seed)])
      expect(everything).not.toContain(secret);
    // The owner has not allowed "opened": the fields are absent, not false.
    expect("opened" in j).toBe(false);
    expect("openedAt" in j).toBe(false);
  });

  it("keeps only the hash of the id: the database never holds the id, the seed or a key", async () => {
    const d = await visitorDrop(door, "what the server must not keep");
    await sqlOnce(async (sql) => {
      const rows = await sql`select * from reply_status where envelope = ${d.sealed.hash}`;
      expect(rows.length).toBe(1);
      expect(rows[0]?.id_hash).toBe(statusIdHash(d.id));
      expect(rows[0]?.owner).toBe(owner.address);
      const everything = JSON.stringify(rows);
      for (const secret of [d.id, toBase64Url(d.seed), toBase64Url(replyKeys(d.seed).mlkemPublicKey)])
        expect(everything).not.toContain(secret);
      const env = await sql`select row_to_json(e) as r from envelopes e where hash = ${d.sealed.hash}`;
      expect(env[0]?.r).toMatchObject({ kind, owner: owner.address });
      for (const secret of [d.id, toBase64Url(d.seed)]) expect(JSON.stringify(env)).not.toContain(secret);
    });
  });

  it("refuses an unknown, malformed or expired id with the one answer every other id gets", async () => {
    const d = await visitorDrop(door, "another");
    const unknown = await status(replyStatusId(newReplySeed()));
    for (const r of [await status("not-an-id"), await status(d.id.slice(1)), await status(d.id.toUpperCase())]) {
      expect(r.statusCode).toBe(404);
      expect(r.json()).toEqual(unknown.json());
    }
    await sqlOnce(
      (sql) =>
        sql`update reply_status set expires_at = now() - interval '1 minute' where id_hash = ${statusIdHash(d.id)}`,
    );
    const expired = await status(d.id);
    expect(expired.statusCode).toBe(404);
    expect(expired.json()).toEqual(unknown.json());
  });

  it("is registered only by the request that stored it: a replay is fine, anyone else's attempt is not", async () => {
    const d = await visitorDrop(door, "first");
    expect(d.res.json().status).toBe(true);
    // The same request again (a lost response, a retry): still set up, nothing duplicated.
    const again = await app.inject({
      method: "POST",
      url: `/drop/${owner.address}`,
      payload: d.body,
      remoteAddress: visitorAddress(),
    });
    expect(again.json()).toMatchObject({ hash: d.sealed.hash, status: true });
    // Someone who has the item's bytes cannot attach their own status link to it.
    const thiefId = replyStatusId(newReplySeed());
    const thief = await app.inject({
      method: "POST",
      url: `/drop/${owner.address}`,
      payload: { ...d.body, status: { id: thiefId } },
      remoteAddress: visitorAddress(),
    });
    expect(thief.json()).toMatchObject({ hash: d.sealed.hash, status: false });
    expect((await status(thiefId)).statusCode).toBe(404);
    expect((await status(d.id)).statusCode).toBe(200);
    // A second item cannot take a status id already in use.
    const second = await visitorDrop(door, "second", { statusId: d.id });
    expect(second.res.json().status).toBe(false);
    // An item sent without one has none, and nobody can add one to it afterwards.
    const plain = await visitorDrop(door, "no reply link", { withReply: false });
    expect(plain.res.json()).not.toHaveProperty("status");
    const lateId = replyStatusId(newReplySeed());
    const late = await app.inject({
      method: "POST",
      url: `/drop/${owner.address}`,
      payload: { ...plain.body, status: { id: lateId } },
      remoteAddress: visitorAddress(),
    });
    expect(late.json()).toMatchObject({ hash: plain.sealed.hash, status: false });
    expect((await status(lateId)).statusCode).toBe(404);
  });

  it("refuses a malformed id with nothing stored", async () => {
    const bad = await visitorDrop(door, "bad id", { statusId: "XYZ" });
    expect(bad.res.statusCode).toBe(400);
    expect(bad.res.json().error.dataState).toBe("nothing-stored");
    await sqlOnce(async (sql) => {
      expect((await sql`select 1 from envelopes where hash = ${bad.sealed.hash}`).length).toBe(0);
    });
  });

  it("serves the owner's sealed reply, which opens only with the visitor's key (and the owner's own copy with theirs)", async () => {
    const d = await visitorDrop(door, "please answer");
    const text = "Received, thank you. I will send the signed copy on Friday.";
    const r = ownerReply(d, text);
    // Not for another account, not without a session.
    expect((await postReply(d.sealed.hash, r.body, otherToken)).statusCode).toBe(404);
    expect(
      (await app.inject({ method: "POST", url: `/owner/inbox/${d.sealed.hash}/reply`, payload: r.body })).statusCode,
    ).toBe(401);
    const sent = await postReply(d.sealed.hash, r.body);
    expect(sent.statusCode, sent.body).toBe(200);
    const s = (await status(d.id)).json<{
      kind: string;
      replies: { hash: string; sig: { signer: string; body: ReplySignature } }[];
    }>();
    expect(s.kind).toBe(kind);
    expect(s.replies).toHaveLength(1);
    expect(s.replies[0]?.hash).toBe(r.sealed.hash);
    expect(s.replies[0]?.sig.signer).toBe(owner.address);
    // The owner's thread lists it too, and only the owner's.
    const thread = await app.inject({ url: `/owner/inbox/${d.sealed.hash}/replies`, headers: bearer(token) });
    expect(thread.json<{ replies: { hash: string }[] }>().replies.map((x) => x.hash)).toEqual([r.sealed.hash]);
    const theirs = await app.inject({ url: `/owner/inbox/${d.sealed.hash}/replies`, headers: bearer(otherToken) });
    expect(theirs.json<{ replies: unknown[] }>().replies).toEqual([]);
    // Bytes: sealed, opened by the link's key and by the owner's, and by nobody else.
    const blob = new Uint8Array((await app.inject({ url: `/blobs/${r.sealed.hash}` })).rawPayload);
    expect(Buffer.from(blob).includes(Buffer.from(text))).toBe(false);
    expect(
      JSON.parse(fromUtf8(openItem({ purpose: Purpose.reply(d.id), envelope: blob, keys: replyKeys(d.seed) }))).text,
    ).toBe(text);
    expect(
      JSON.parse(fromUtf8(openItem({ purpose: Purpose.reply(d.id), envelope: blob, keys: owner.seal }))).text,
    ).toBe(text);
    expect(() => openItem({ purpose: Purpose.reply(d.id), envelope: blob, keys: replyKeys(newReplySeed()) })).toThrow();
    // A reply made for another status does not open under this one.
    expect(() =>
      openItem({ purpose: Purpose.reply(replyStatusId(newReplySeed())), envelope: blob, keys: replyKeys(d.seed) }),
    ).toThrow();
  });

  it("refuses a reply with any wrong signature field, and one from another account for this owner's item", async () => {
    const d = await visitorDrop(door, "sign carefully");
    const base = ownerReply(d, "a reply");
    const wrongFields: [string, Partial<ReplySignature>][] = [
      ["another status", { status: statusIdHash(replyStatusId(newReplySeed())) }],
      ["another reply", { envelope: "0".repeat(64) }],
      ["another message", { inReplyTo: "1".repeat(64) }],
    ];
    for (const [, over] of wrongFields) {
      const sig = signRecord({
        kind: "reply",
        body: { ...base.sig.body, ...over },
        signer: owner.address,
        classical: owner.classical,
        pq: owner.pq,
      });
      const res = await postReply(d.sealed.hash, { ...base.body, sig });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.dataState).toBe("nothing-stored");
    }
    // Signed by someone else.
    const forged = signRecord({
      kind: "reply",
      body: base.sig.body,
      signer: other.address,
      classical: other.classical,
      pq: other.pq,
    });
    expect((await postReply(d.sealed.hash, { ...base.body, sig: forged })).statusCode).toBe(400);
    // The other account's own session cannot answer an item that is not theirs.
    expect((await postReply(d.sealed.hash, base.body, otherToken)).statusCode).toBe(404);
    expect((await status(d.id)).json<{ replies: unknown[] }>().replies).toEqual([]);
  });

  it("shows 'opened' only while the owner allows it, and only the owner's session can open it", async () => {
    const d = await visitorDrop(door, "did you see this?");
    // Opened while the owner keeps it private: nothing is recorded, so turning it on later reveals nothing from before.
    expect((await markRead(d.sealed.hash)).statusCode).toBe(200);
    await sqlOnce(async (sql) => {
      const [row] = await sql`select opened_at from reply_status where id_hash = ${statusIdHash(d.id)}`;
      expect(row?.opened_at).toBeNull();
    });
    expect((await setShowOpened(true)).json()).toEqual({ showOpened: true });
    expect((await status(d.id)).json()).toMatchObject({ openedShared: true, opened: false, openedAt: null });
    // Someone else's session cannot open it.
    expect((await markRead(d.sealed.hash, otherToken)).statusCode).toBe(404);
    expect((await status(d.id)).json()).toMatchObject({ opened: false });
    // The owner opens it: recorded the first time, whether or not it was already read.
    expect((await markRead(d.sealed.hash)).statusCode).toBe(200);
    const first = (await status(d.id)).json<{ opened: boolean; openedAt: string }>();
    expect(first.opened).toBe(true);
    await markRead(d.sealed.hash);
    expect((await status(d.id)).json<{ openedAt: string }>().openedAt).toBe(first.openedAt);
    // The owner turns it off again: absent from the answer, not sent as false.
    await setShowOpened(false);
    const j = (await status(d.id)).json<Record<string, unknown>>();
    expect(j.openedShared).toBe(false);
    expect("opened" in j).toBe(false);
    expect("openedAt" in j).toBe(false);
  });
});

describe("a closed request or form keeps no status", () => {
  it("stores nothing for an upload to a closed request, an unknown or another owner's request, or one that names none", async () => {
    const make = async (who: ReadyPersona, t: string, id: string, state: FileRequest["status"]) => {
      const res = await app.inject({
        method: "PUT",
        url: "/owner/file-requests",
        headers: bearer(t),
        payload: {
          record: signRecord({
            kind: "filerequest",
            body: {
              v: 1,
              id,
              owner: who.address,
              title: "Another request",
              description: "",
              deadline: null,
              allowLate: false,
              naming: "original",
              timeZone: "Asia/Tokyo",
              status: state,
              version: 1,
              updatedAt: new Date().toISOString(),
            } satisfies FileRequest,
            signer: who.address,
            classical: who.classical,
            pq: who.pq,
          }),
        },
      });
      expect(res.statusCode, res.body).toBe(200);
    };
    await make(owner, token, `freq_cl_${run}`, "closed");
    await make(other, otherToken, `freq_ot_${run}`, "open");
    const refs: (string | null)[] = [
      fileRequestRef(`freq_cl_${run}`),
      fileRequestRef("freq_none_zzzz"),
      fileRequestRef(`freq_ot_${run}`),
      "form:notarequest",
      null,
    ];
    for (const ref of refs) {
      const d = await visitorDrop("upload", "late", { ref });
      expect(d.res.statusCode, String(ref)).toBe(409);
      expect(d.res.json().error.dataState).toBe("nothing-stored");
      expect((await status(d.id)).statusCode).toBe(404);
      await sqlOnce(async (sql) => {
        expect((await sql`select 1 from envelopes where hash = ${d.sealed.hash}`).length).toBe(0);
        expect((await sql`select 1 from reply_status where id_hash = ${statusIdHash(d.id)}`).length).toBe(0);
      });
    }
  });

  it("stores nothing for an answer to a closed form", async () => {
    const d = await visitorDrop("closed-form", "too late");
    expect(d.res.statusCode, d.res.body).toBe(409);
    expect(d.res.json().error).toMatchObject({ code: "FORM_CLOSED", dataState: "nothing-stored" });
    expect((await status(d.id)).statusCode).toBe(404);
  });

  it("refuses a status for every kind of drop that is not a message, an upload or a form answer", async () => {
    for (const kind of ["paynote", "invoice", "order", "reply", "request", "proof", "formtags", "formsnaps"]) {
      const seed = newReplySeed();
      const sealed = sealItem({
        purpose: Purpose.message,
        readers: [publicRecipient(owner.seal)],
        plaintext: utf8(JSON.stringify({ v: 1, kind: "message", text: kind, replyTo: replyAddress(seed) })),
        anonymous: true,
      });
      const bits = (await app.inject({ url: "/drop/config" })).json<{ powBits: number }>().powBits;
      const res = await app.inject({
        method: "POST",
        url: `/drop/${owner.address}`,
        payload: {
          envelope: toBase64Url(sealed.envelope),
          kind,
          chunks: [],
          pow: solvePow(owner.address, sealed.hash, bits),
          status: { id: replyStatusId(seed) },
        },
        remoteAddress: visitorAddress(),
      });
      expect(res.statusCode, kind).toBe(400);
      expect(res.json().error.dataState, kind).toBe("nothing-stored");
      expect((await status(replyStatusId(seed))).statusCode, kind).toBe(404);
    }
  });
});

describe("an answer to a form whose notifications are off", () => {
  it("arrives already read, and its sender still sees 'opened' the first time the owner opens it, while allowed", async () => {
    const d = await visitorDrop("quiet-form", "a quiet answer");
    expect(d.res.statusCode, d.res.body).toBe(200);
    expect(d.res.json().status).toBe(true);
    await sqlOnce(async (sql) => {
      const [e] = await sql`select read_at from envelopes where hash = ${d.sealed.hash}`;
      expect(e?.read_at).not.toBeNull();
    });
    await setShowOpened(true);
    expect((await status(d.id)).json()).toMatchObject({ kind: "form", opened: false });
    // Opening it (the owner's device sends the same read mark an unread item gets) records the first time.
    expect((await markRead(d.sealed.hash)).statusCode).toBe(200);
    expect((await status(d.id)).json()).toMatchObject({ opened: true });
    await setShowOpened(false);
  });
});

describe("the form's results list", () => {
  it("says which answers carry a status the owner can answer, with how many replies they have, and only to the owner", async () => {
    const withLink = await visitorDrop("form", "has a link");
    const without = await visitorDrop("form", "has none", { withReply: false });
    const list = async (t = token) =>
      (await app.inject({ url: `/owner/forms/${FORM_ID}/stats`, headers: bearer(t) })).json<{
        responses: { hash: string; reply?: { count: number } }[];
      }>();
    let rs = (await list()).responses;
    expect(rs.find((r) => r.hash === withLink.sealed.hash)).toMatchObject({ reply: { count: 0 } });
    expect(rs.find((r) => r.hash === without.sealed.hash)).toBeDefined();
    expect(rs.find((r) => r.hash === without.sealed.hash)).not.toHaveProperty("reply");
    // A reply moves the count, and the answer is still the owner's alone to read.
    expect((await postReply(withLink.sealed.hash, ownerReply(withLink, "thanks").body)).statusCode).toBe(200);
    expect((await postReply(withLink.sealed.hash, ownerReply(withLink, "and again").body)).statusCode).toBe(200);
    rs = (await list()).responses;
    expect(rs.find((r) => r.hash === withLink.sealed.hash)).toMatchObject({ reply: { count: 2 } });
    // Another account sees nothing of this form: no answers, so no status either.
    expect((await list(otherToken)).responses).toEqual([]);
    expect((await app.inject({ url: `/owner/forms/${FORM_ID}/stats` })).statusCode).toBe(401);
  });
});

describe("the owner's inbox", () => {
  it("lists an upload and a form answer with their status, and the replies already sent", async () => {
    const up = await visitorDrop("upload", "inbox upload");
    const fm = await visitorDrop("form", "inbox form");
    const none = await visitorDrop("form", "no link", { withReply: false });
    await postReply(up.sealed.hash, ownerReply(up, "got it").body);
    const rows = (await app.inject({ url: "/owner/inbox?limit=200", headers: bearer(token) })).json<{
      rows: { envelope: string; kind: string; reply?: { count: number } }[];
    }>().rows;
    expect(rows.find((r) => r.envelope === up.sealed.hash)).toMatchObject({ kind: "filedrop", reply: { count: 1 } });
    expect(rows.find((r) => r.envelope === fm.sealed.hash)).toMatchObject({ kind: "form", reply: { count: 0 } });
    expect(rows.find((r) => r.envelope === none.sealed.hash)).not.toHaveProperty("reply");
    // Another account's inbox shows none of it.
    const theirs = (await app.inject({ url: "/owner/inbox?limit=200", headers: bearer(otherToken) })).json<{
      rows: { envelope: string }[];
    }>().rows;
    expect(theirs.some((r) => [up, fm, none].some((d) => d.sealed.hash === r.envelope))).toBe(false);
  });
});
