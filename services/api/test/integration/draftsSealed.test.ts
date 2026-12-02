/**
 * PUT /drafts/sealed: the sealed draft and the pointer to it in one request, so the editor's last save can go out
 * as a single keepalive request while the tab closes. Same rules as /blobs + PUT /drafts: owner only, content-blind,
 * and the hold on the draft it replaces is released. With the x-draft-base header it is also a compare-and-set:
 * saved only if the draft is still the one the device last read.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signSiwq } from "@qorechain/qoresign";
import { ensurePersona, type ReadyPersona } from "@mizuhiki/testnet";
import type { FastifyInstance } from "fastify";
import { runMigrations } from "@mizuhiki/db";
import { loadConfig } from "../../src/config";
import { buildServer, type Ctx } from "../../src/server";
import { sweepBlobs } from "../../src/routes/blobs";

const DB = process.env.TEST_DATABASE_URL ?? "postgres://mizuhiki:mizuhiki-local-dev@127.0.0.1:5432/mizuhiki_test";
let app: FastifyInstance;
let ctx: Ctx;
let close: () => Promise<void>;
let owner: ReadyPersona;
let token = "";

const auth = (t: string) => ({ authorization: `Bearer ${t}` });
const octets = { "content-type": "application/octet-stream" };
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const putSealed = (bytes: Uint8Array, t = token, base?: string) =>
  app.inject({
    method: "PUT",
    url: "/drafts/sealed",
    payload: Buffer.from(bytes),
    headers: { ...octets, ...auth(t), ...(base === undefined ? {} : { "x-draft-base": base }) },
  });
const current = async () =>
  (await app.inject({ url: "/drafts", headers: auth(token) })).json<{ blobHash: string | null }>().blobHash;
const stored = async (hash: string) => (await app.inject({ url: `/blobs/${hash}` })).statusCode === 200;

beforeAll(async () => {
  await runMigrations(DB);
  owner = await ensurePersona("holds-victim");
  const cfg = loadConfig({
    ...process.env,
    NODE_ENV: "test",
    DATABASE_URL: DB,
    BLOB_DIR: mkdtempSync(join(tmpdir(), "mzk-drafts-")),
  });
  const built = await buildServer(cfg);
  ({ app, close } = built);
  ctx = built.ctx;
  const c = (await app.inject({ method: "POST", url: "/auth/challenge", payload: { address: owner.address } })).json<{
    message: string;
    nonce: string;
  }>();
  token = (
    await app.inject({
      method: "POST",
      url: "/auth/verify",
      payload: {
        nonce: c.nonce,
        signature: signSiwq({ message: c.message, classicalKey: owner.classical, pqKey: owner.pq }),
      },
    })
  ).json<{ token: string }>().token;
}, 600_000);
afterAll(async () => close());

describe("PUT /drafts/sealed", () => {
  it("refuses a request without a session, and an empty body", async () => {
    expect((await putSealed(randomBytes(64), "not-a-token")).statusCode).toBe(401);
    expect((await putSealed(new Uint8Array(0))).statusCode).toBe(400);
  });

  it("stores the sealed bytes and makes them the account's draft in one request", async () => {
    const bytes = randomBytes(3000);
    const r = await putSealed(bytes);
    expect(r.statusCode).toBe(200);
    expect(r.json<{ hash: string }>().hash).toBe(sha(bytes));
    expect(await current()).toBe(sha(bytes));
    const back = await app.inject({ url: `/blobs/${sha(bytes)}` });
    expect(Buffer.from(back.rawPayload).equals(bytes)).toBe(true);
  });

  it("a newer draft replaces the older one, whose hold is released", async () => {
    const older = randomBytes(2048);
    const newer = randomBytes(2048);
    await putSealed(older);
    await putSealed(newer);
    expect(await current()).toBe(sha(newer));
    const s = (await import("postgres")).default(DB);
    await s`update blobs set created_at = now() - interval '2 days' where hash in (${sha(older)}, ${sha(newer)})`;
    await s.end();
    await sweepBlobs(ctx);
    expect(await stored(sha(older))).toBe(false);
    expect(await stored(sha(newer))).toBe(true);
  });

  it("with a base it saves only against the draft the device last read, and refuses a stale one without overwriting", async () => {
    await app.inject({ method: "DELETE", url: "/drafts", headers: auth(token) });
    const a = randomBytes(1024);
    const b = randomBytes(1024);
    const c = randomBytes(1024);
    // Seen no draft: accepted; a second device that also saw none is refused.
    expect((await putSealed(a, token, "none")).statusCode).toBe(200);
    const clash = await putSealed(b, token, "none");
    expect(clash.statusCode).toBe(409);
    expect(clash.json<{ error: { code: string } }>().error.code).toBe("DRAFT_CHANGED");
    expect(await current()).toBe(sha(a));
    // Against the current draft it moves on; against an older one it is refused and changes nothing.
    expect((await putSealed(b, token, sha(a))).statusCode).toBe(200);
    expect((await putSealed(c, token, sha(a))).statusCode).toBe(409);
    expect(await current()).toBe(sha(b));
    // A base that is not a hash is refused.
    expect((await putSealed(c, token, "not-a-hash")).statusCode).toBe(400);
  });
});
