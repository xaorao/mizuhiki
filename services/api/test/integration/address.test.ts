/**
 * Sealing to any QoreChain address (ARCHITECTURE 8s, W7.3), on the real testnet and a real Postgres. A persona with
 * both post-quantum keys on chain and no Mizuhiki card is the recipient: the sender's browser resolves it on both nodes
 * and seals to its ML-KEM-1024 key alone; the API takes only such an envelope for it; the holder signs in with a
 * wallet's message signature (QoreSign message-signing-v1, as QoreX `signArbitrary` makes it), finds the item, and
 * opens the stored bytes with QoreSeal and the key alone. Every refusal leaves nothing stored.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signMessage } from "@qorechain/qoresign";
import { open as qsOpen, recipientOf } from "@qorechain/qoreseal";
import { Purpose, deriveAccount, fromUtf8, newPhrase, sealItem, solvePow, toBase64Url, utf8 } from "@mizuhiki/core";
import { NETWORK, addressRecipient, cardHashAt, snapshot } from "@mizuhiki/chain";
import { runMigrations } from "@mizuhiki/db";
import { ensurePersona, type ReadyPersona } from "@mizuhiki/testnet";
import type { FastifyInstance } from "fastify";
import { loadConfig } from "../../src/config";
import { buildServer } from "../../src/server";

const DB = "postgres://mizuhiki:mizuhiki-local-dev@127.0.0.1:5432/mizuhiki_test";
const ORIGIN = "http://localhost:3000";
let app: FastifyInstance;
let close: () => Promise<void>;
let bare: ReadyPersona;
let sender: ReadyPersona;
const code = (r: { json: () => unknown }) => (r.json() as { error: { code: string } }).error.code;

beforeAll(async () => {
  await runMigrations(DB);
  const postgres = (await import("postgres")).default;
  const sql = postgres(DB);
  bare = await ensurePersona("addr-bare");
  sender = await ensurePersona("addr-sender");
  // The recipient has no Mizuhiki card on this server (an earlier run may have left one).
  await sql`delete from cards where address = ${bare.address}`;
  await sql`delete from pages where address = ${bare.address}`;
  await sql.end();
  const cfg = loadConfig({
    ...process.env,
    NODE_ENV: "test",
    DATABASE_URL: DB,
    BLOB_DIR: mkdtempSync(join(tmpdir(), "mzk-addr-")),
    WEB_ORIGIN: ORIGIN,
  });
  ({ app, close } = await buildServer(cfg));
}, 600_000);

afterAll(async () => close());

const bits = () => app.inject({ url: "/drop/config" }).then((r) => r.json<{ powBits: number }>().powBits);
const drop = async (to: string, envelope: Uint8Array, hash: string, kind = "message") =>
  app.inject({
    method: "POST",
    url: `/drop/${to}`,
    payload: { envelope: toBase64Url(envelope), kind, chunks: [], pow: solvePow(to, hash, await bits()) },
  });
const message = (text: string) => utf8(JSON.stringify({ v: 1, kind: "message", text, contact: "", files: [] }));

async function walletSignIn(p: ReadyPersona, withPq = true) {
  const c = await app.inject({
    method: "POST",
    url: "/auth/message/challenge",
    headers: { origin: ORIGIN },
    payload: { address: p.address },
  });
  const { message: text, nonce } = c.json<{ message: string; nonce: string }>();
  const signature = signMessage({
    chainId: NETWORK.chainId,
    signer: p.address,
    data: text,
    classicalKey: p.classical,
    ...(withPq ? { pqKey: p.pq } : {}),
  });
  return {
    text,
    res: await app.inject({
      method: "POST",
      url: "/auth/message/verify",
      headers: { origin: ORIGIN },
      payload: { nonce, signature },
    }),
  };
}

describe("sealing to a bare QoreChain address", () => {
  let stored = "";

  it("resolves on both nodes to the address's own ML-KEM-1024 key, ML-KEM-only, with no card", async () => {
    expect(await cardHashAt(await snapshot(), bare.address)).toBeNull();
    const r = await addressRecipient(bare.address, null);
    expect(r.mode).toBe("mlkem");
    expect(r.recipient.x25519PublicKey).toBeUndefined();
    expect(Buffer.from(r.recipient.mlkemPublicKey).equals(Buffer.from(bare.seal.mlkemPublicKey))).toBe(true);
    expect(r.check.nodes).toBe(2);
    // An address with no keys on chain is refused, with how to fix it.
    await expect(addressRecipient(deriveAccount(newPhrase()).address.bech32, null)).rejects.toThrow(
      /no post-quantum key on QoreChain yet/,
    );
  });

  it("the API takes only an ML-KEM-only message for it, and nothing for an address without keys", async () => {
    const { recipient } = await addressRecipient(bare.address, null);
    const hybrid = sealItem({
      purpose: Purpose.message,
      readers: [recipientOf(bare.seal)],
      plaintext: message("hybrid"),
    });
    expect(code(await drop(bare.address, hybrid.envelope, hybrid.hash))).toBe("NOT_SEALED");
    const sealed = sealItem({
      purpose: Purpose.message,
      readers: [recipient],
      plaintext: message("for your key alone"),
      mode: "mlkem",
    });
    expect(code(await drop(bare.address, sealed.envelope, sealed.hash, "filedrop"))).toBe("BAD_REQUEST");
    const nobody = deriveAccount(newPhrase()).address.bech32;
    expect(code(await drop(nobody, sealed.envelope, sealed.hash))).toBe("NO_ACCOUNT");
    const ok = await drop(bare.address, sealed.envelope, sealed.hash);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json<{ hash: string }>().hash).toBe(sealed.hash);
    stored = sealed.hash;
  });

  it("the holder signs in with a wallet's message signature and finds it; the bytes open with QoreSeal and the key alone", async () => {
    // Classical half only (what Keplr makes): refused with the reason.
    const classicalOnly = await walletSignIn(bare, false);
    expect(classicalOnly.res.statusCode).toBe(401);
    expect(classicalOnly.res.json<{ error: { message: string } }>().error.message).toMatch(/classical key only/);
    // Another account's signature over this address's challenge: refused.
    const c = await app.inject({
      method: "POST",
      url: "/auth/message/challenge",
      headers: { origin: ORIGIN },
      payload: { address: bare.address },
    });
    const { message: text, nonce } = c.json<{ message: string; nonce: string }>();
    expect(text).toMatch(/^Sign in to Mizuhiki at localhost:3000 as qor1/);
    const forged = signMessage({
      chainId: NETWORK.chainId,
      signer: sender.address,
      data: text,
      classicalKey: sender.classical,
      pqKey: sender.pq,
    });
    const no = await app.inject({
      method: "POST",
      url: "/auth/message/verify",
      headers: { origin: ORIGIN },
      payload: { nonce, signature: forged },
    });
    expect(no.statusCode).toBe(401);
    // The right wallet: a session for the address, and its inbox lists the item.
    const { res } = await walletSignIn(bare);
    expect(res.statusCode, res.body).toBe(200);
    const { token, address } = res.json<{ token: string; address: string }>();
    expect(address).toBe(bare.address);
    const inbox = await app.inject({ url: "/owner/inbox", headers: { authorization: `Bearer ${token}` } });
    expect(inbox.statusCode).toBe(200);
    expect(JSON.stringify(inbox.json())).toContain(stored);
    // A nonce is good once.
    const again = await app.inject({
      method: "POST",
      url: "/auth/message/verify",
      headers: { origin: ORIGIN },
      payload: { nonce, signature: forged },
    });
    expect(again.statusCode).toBe(401);
    // The stored bytes are a standard QoreSeal v1 envelope: opened here with the library and the ML-KEM key alone.
    const bytes = new Uint8Array((await app.inject({ url: `/blobs/${stored}` })).rawPayload);
    const plain = qsOpen({ chainId: NETWORK.chainId, purpose: Purpose.message, envelope: bytes, keys: bare.seal });
    expect(JSON.parse(fromUtf8(plain))).toMatchObject({ text: "for your key alone" });
  });

  it("a wallet session only lists: no other owner route takes it, it lasts 15 minutes, a nonce works once even at once", async () => {
    const { res } = await walletSignIn(bare);
    const { token, expiresAt } = res.json<{ token: string; expiresAt: string }>();
    const auth = { authorization: `Bearer ${token}` };
    expect(Date.parse(expiresAt) - Date.now()).toBeLessThanOrEqual(15 * 60_000 + 5_000);
    expect((await app.inject({ url: "/owner/inbox", headers: auth })).statusCode).toBe(200);
    for (const [method, url, payload] of [
      ["GET", "/owner/page", undefined],
      ["DELETE", "/owner/page", { confirm: "delete my page" }],
      ["GET", "/owner/recovery", undefined],
      ["PUT", "/cards", { card: bare.card }],
    ] as const) {
      const r = await app.inject({ method, url, headers: auth, ...(payload ? { payload } : {}) });
      expect(r.statusCode, `${method} ${url}`).toBe(401);
    }
    // Two answers with the same signature at the same moment: one session at most.
    const c = await app.inject({
      method: "POST",
      url: "/auth/message/challenge",
      headers: { origin: ORIGIN },
      payload: { address: bare.address },
    });
    const { message: text, nonce } = c.json<{ message: string; nonce: string }>();
    expect(text).toContain("Sign this only on localhost:3000.");
    const signature = signMessage({
      chainId: NETWORK.chainId,
      signer: bare.address,
      data: text,
      classicalKey: bare.classical,
      pqKey: bare.pq,
    });
    const both = await Promise.all(
      [0, 1].map(() =>
        app.inject({
          method: "POST",
          url: "/auth/message/verify",
          headers: { origin: ORIGIN },
          payload: { nonce, signature },
        }),
      ),
    );
    expect(both.filter((r) => r.statusCode === 200)).toHaveLength(1);
  });

  it("a bare address takes no file pieces: refused before anything is stored", async () => {
    const { recipient } = await addressRecipient(bare.address, null);
    const sealed = sealItem({
      purpose: Purpose.message,
      readers: [recipient],
      plaintext: message("with a file"),
      mode: "mlkem",
    });
    const piece = await app.inject({
      method: "PUT",
      url: "/blobs",
      headers: { "content-type": "application/octet-stream" },
      payload: Buffer.from(new Uint8Array(64).fill(9)),
    });
    const r = await app.inject({
      method: "POST",
      url: `/drop/${bare.address}`,
      payload: {
        envelope: toBase64Url(sealed.envelope),
        kind: "message",
        chunks: [piece.json<{ hash: string }>().hash],
        pow: solvePow(bare.address, sealed.hash, await bits()),
      },
    });
    expect(code(r)).toBe("BAD_REQUEST");
  });
});
