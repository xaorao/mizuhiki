/**
 * The page draft is saved against the draft the device last read (the owner's other device may have saved since):
 * a save that names a stale base is refused and overwrites nothing. A save that names no base replaces the draft as
 * it always did. Real Postgres; a disposable testnet account.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { signSiwq } from "@qorechain/qoresign";
import { ensurePersona, type ReadyPersona } from "@mizuhiki/testnet";
import type { FastifyInstance } from "fastify";
import { runMigrations } from "@mizuhiki/db";
import { loadConfig } from "../../src/config";
import { buildServer } from "../../src/server";

const DB = process.env.TEST_DATABASE_URL ?? "postgres://mizuhiki:mizuhiki-local-dev@127.0.0.1:5432/mizuhiki_test";
let app: FastifyInstance;
let close: () => Promise<void>;
let owner: ReadyPersona;
let token = "";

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
const auth = () => ({ authorization: `Bearer ${token}` });
async function upload(): Promise<string> {
  const r = await app.inject({
    method: "PUT",
    url: "/blobs",
    payload: Buffer.from(randomBytes(512)),
    headers: { "content-type": "application/octet-stream" },
  });
  return r.json<{ hash: string }>().hash;
}
const put = (payload: Record<string, unknown>) =>
  app.inject({ method: "PUT", url: "/drafts", headers: auth(), payload });
const current = async () =>
  (await app.inject({ url: "/drafts", headers: auth() })).json<{ blobHash: string | null }>().blobHash;

beforeAll(async () => {
  await runMigrations(DB);
  owner = await ensurePersona("holds-victim");
  const cfg = loadConfig({
    ...process.env,
    NODE_ENV: "test",
    DATABASE_URL: DB,
    BLOB_DIR: mkdtempSync(join(tmpdir(), "mzk-drafts-")),
  });
  ({ app, close } = await buildServer(cfg));
  token = await signIn(owner);
}, 600_000);
afterAll(async () => close());

describe("page draft versioning", () => {
  it("saves against what this device last read; a stale save overwrites nothing", async () => {
    await app.inject({ method: "DELETE", url: "/drafts", headers: auth() });
    const first = await upload();
    const second = await upload();
    const third = await upload();

    // Seen no draft: the first save is accepted, a second device that also saw none is refused.
    expect((await put({ blobHash: first, base: null })).statusCode).toBe(200);
    const clash = await put({ blobHash: second, base: null });
    expect(clash.statusCode).toBe(409);
    expect(clash.json<{ error: { code: string } }>().error.code).toBe("DRAFT_CHANGED");
    expect(await current()).toBe(first);

    // Saving against the current draft moves it on; saving against an older one is refused and changes nothing.
    expect((await put({ blobHash: second, base: first })).statusCode).toBe(200);
    expect(await current()).toBe(second);
    expect((await put({ blobHash: third, base: first })).statusCode).toBe(409);
    expect(await current()).toBe(second);
    expect((await put({ blobHash: third, base: second })).statusCode).toBe(200);
    expect(await current()).toBe(third);
  });

  it("a base that is not a hash is refused, and a draft that was discarded elsewhere is told apart", async () => {
    const a = await upload();
    expect((await put({ blobHash: a, base: "not-a-hash" })).statusCode).toBe(400);
    await app.inject({ method: "DELETE", url: "/drafts", headers: auth() });
    // Another device discarded the draft: a save against the old one is refused rather than recreating it silently.
    expect((await put({ blobHash: a, base: await upload() })).statusCode).toBe(409);
    expect(await current()).toBeNull();
  });

  it("a save with no base replaces the draft as it always did", async () => {
    const a = await upload();
    const b = await upload();
    expect((await put({ blobHash: a })).statusCode).toBe(200);
    expect((await put({ blobHash: b })).statusCode).toBe(200);
    expect(await current()).toBe(b);
  });
});
