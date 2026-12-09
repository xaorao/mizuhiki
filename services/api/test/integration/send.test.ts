/**
 * @mizuhiki/send against the real API and the real QoreChain testnet (Win plan W2.4). A disposable persona with a
 * name on chain, a verified card and a published page receives a message and a file through the library's front door;
 * the envelope the API stored is then opened with the persona's own key, and with an accountant's pass key the page
 * lists. The same library is then pointed at an API that lies about the page, the owner and the card, and must
 * refuse each with nothing stored. No server of ours is trusted for any of it: the checks read both QoreChain nodes.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { signSiwq } from "@qorechain/qoresign";
import { signRecipientCard } from "@qorechain/qoreseal";
import { NETWORK } from "@mizuhiki/chain";
import {
  DEFAULT_THEME,
  Purpose,
  decryptFile,
  deriveScopedSealKey,
  fromUtf8,
  newId,
  newPhrase,
  openItem,
  publicRecipient,
  signRecord,
  toHex,
  type FileFacts,
  type Manifest,
} from "@mizuhiki/core";
import { runMigrations, envelopes } from "@mizuhiki/db";
import { ensurePersona, type ReadyPersona } from "@mizuhiki/testnet";
import { SendError, httpApi, resolveRecipient, sendTo, type SendApi } from "@mizuhiki/send";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { loadConfig } from "../../src/config";
import { buildServer, type Ctx } from "../../src/server";

const DB = process.env.SEND_TEST_DB ?? "postgres://mizuhiki:mizuhiki-local-dev@127.0.0.1:5432/mizuhiki_test";
const NAME = "mzk-send-lib";
let app: FastifyInstance;
let ctx: Ctx;
let close: () => Promise<void>;
let base = "";
let owner: ReadyPersona;
let stranger: ReadyPersona;
const pass = deriveScopedSealKey(newPhrase(), 2_000_000);

async function signIn(p: ReadyPersona): Promise<string> {
  const c = await app.inject({ method: "POST", url: "/auth/challenge", payload: { address: p.address } });
  const { message, nonce } = c.json<{ message: string; nonce: string }>();
  const signature = signSiwq({ message, classicalKey: p.classical, pqKey: p.pq });
  const v = await app.inject({ method: "POST", url: "/auth/verify", payload: { nonce, signature } });
  expect(v.statusCode).toBe(200);
  return v.json<{ token: string }>().token;
}

beforeAll(async () => {
  await runMigrations(DB);
  const cfg = loadConfig({
    ...process.env,
    NODE_ENV: "test",
    DATABASE_URL: DB,
    BLOB_DIR: mkdtempSync(join(tmpdir(), "mzk-send-blobs-")),
    WEB_ORIGIN: "http://localhost:3000",
  });
  ({ app, ctx, close } = await buildServer(cfg));
  base = await app.listen({ host: "127.0.0.1", port: 0 });
  owner = await ensurePersona("send-lib-owner", { name: NAME });
  stranger = await ensurePersona("send-lib-stranger");

  const token = await signIn(owner);
  const auth = { authorization: `Bearer ${token}` };
  expect(
    (await app.inject({ method: "PUT", url: "/cards", headers: auth, payload: { card: owner.card } })).statusCode,
  ).toBe(200);
  const own = (await app.inject({ url: "/owner/page", headers: auth })).json<{ page: { version: number } | null }>();
  const passReader = publicRecipient(pass);
  const manifest: Manifest = {
    v: 1,
    name: NAME,
    address: owner.address,
    displayName: "Send Library Owner",
    bio: "Integration test page",
    socials: [],
    goal: "creator",
    theme: DEFAULT_THEME,
    blocks: [
      {
        id: newId(),
        type: "message",
        on: true,
        archived: false,
        title: "Send me something private",
        subtitle: "",
        greeting: "Hi",
        allowFiles: true,
        maxFileMB: 5,
      },
    ],
    periodKeys: [
      {
        label: "Accountant",
        index: 2_000_000,
        mlkem: toHex(passReader.mlkemPublicKey),
        x25519: toHex(passReader.x25519PublicKey ?? new Uint8Array()),
        kinds: ["messages"],
        from: "2020-01-01T00:00:00.000Z",
        until: "2100-01-01T00:00:00.000Z",
      },
    ],
    version: (own.page?.version ?? 0) + 1,
    updatedAt: new Date().toISOString(),
  };
  const put = await app.inject({
    method: "PUT",
    url: "/pages",
    headers: auth,
    payload: {
      record: signRecord({
        kind: "manifest",
        body: manifest,
        signer: owner.address,
        classical: owner.classical,
        pq: owner.pq,
      }),
    },
  });
  expect(put.statusCode, put.body).toBe(200);
}, 300_000);

afterAll(async () => close());

const blob = async (hash: string): Promise<Uint8Array> => {
  const r = await app.inject({ url: `/blobs/${hash}` });
  expect(r.statusCode).toBe(200);
  return new Uint8Array(r.rawPayload);
};
const openWith = async (hash: string, keys: Parameters<typeof openItem>[0]["keys"]) =>
  JSON.parse(fromUtf8(openItem({ purpose: Purpose.message, envelope: await blob(hash), keys }))) as {
    text: string;
    contact: string;
    files: FileFacts[];
  };

describe("the front door, through the real API, with the real chain checks", () => {
  it("seals a message and a file; the stored envelope opens with the persona's key and the accountant's, and nobody else's", async () => {
    const file = Buffer.from("PROJECT-ATLAS-BUDGET 4,200,000\n".repeat(500));
    const text = `For @${NAME}, ${Date.now()}`;
    const steps: string[] = [];
    const receipt = await sendTo(httpApi(base), NAME, {
      text,
      contact: "Dana",
      files: [{ name: "budget.txt", type: "text/plain", source: new Blob([file]) }],
      onStep: (s) => {
        if (steps.at(-1) !== s) steps.push(s);
      },
    });
    expect(steps).toEqual(["keys", "files", "seal", "stamp", "send"]);
    expect(receipt).toMatchObject({
      to: { name: NAME, address: owner.address, displayName: "Send Library Owner" },
      readers: 2,
      files: 1,
      keysChecked: { nodes: 2 },
    });
    expect(receipt.keysChecked.block).toBeGreaterThan(0);

    // What the API stored (the source of truth), not what the library says.
    const [row] = await ctx.db.select().from(envelopes).where(eq(envelopes.hash, receipt.hash));
    expect(row).toMatchObject({ owner: owner.address, kind: "message", readers: 2 });

    for (const keys of [owner.seal, pass]) {
      const opened = await openWith(receipt.hash, keys);
      expect(opened).toMatchObject({ text, contact: "Dana" });
      expect(opened.files).toHaveLength(1);
      const facts = opened.files[0] as FileFacts;
      expect(facts).toMatchObject({ name: "budget.txt", type: "text/plain", size: file.length });
      const parts = await decryptFile({ facts, fetchChunk: (h) => blob(h) });
      expect(Buffer.concat(parts).equals(file)).toBe(true);
      for (const h of [receipt.hash, ...facts.chunks])
        expect(Buffer.from(await blob(h)).includes(Buffer.from("PROJECT-ATLAS"))).toBe(false);
    }
    await expect(openWith(receipt.hash, stranger.seal)).rejects.toThrow();
  }, 300_000);

  it("says there is no page for a name nobody holds, and stores nothing", async () => {
    const before = (await ctx.db.select().from(envelopes)).length;
    const e = await sendTo(httpApi(base), "mzk-nobody-holds-this", { text: "hi" }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(SendError);
    expect(e).toMatchObject({
      kind: "not-found",
      message: "There is no Mizuhiki page called @mzk-nobody-holds-this. Nothing was sent.",
    });
    expect((await ctx.db.select().from(envelopes)).length).toBe(before);
  });
});

/** The same API, with one of its answers about the page changed on the way, as a server that lies would. */
function lyingApi(change: (path: string, body: Record<string, unknown>) => Record<string, unknown>): SendApi {
  const real: typeof fetch = (url, init) => fetch(url, init);
  const doFetch: typeof fetch = async (url, init) => {
    const res = await real(url, init);
    const path = new URL(typeof url === "string" ? url : url instanceof URL ? url.href : url.url).pathname;
    if (!res.ok || init?.method !== "GET" || !/^\/(pages|cards)\//.test(path)) return res;
    const body = change(path, (await res.json()) as Record<string, unknown>);
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  return httpApi(base, { fetch: doFetch });
}

describe("a server that lies is refused by the chain's answers, with nothing stored", () => {
  const stored = async () => (await ctx.db.select().from(envelopes)).length;
  const refuses = async (api: SendApi, why: RegExp) => {
    const before = await stored();
    const e = await sendTo(api, NAME, { text: "must not be sent" }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(SendError);
    expect(e).toMatchObject({ kind: "refused" });
    expect((e as SendError).message).toMatch(why);
    expect(await stored()).toBe(before);
  };

  it("names a different account as the page's owner", async () => {
    await refuses(
      lyingApi((p, b) =>
        p.startsWith("/pages/") ? { ...b, registry: { owner: stranger.address, cardHash: "00" } } : b,
      ),
      /not signed by the account that owns the name/,
    );
  });

  it("changes the page after the owner signed it (here: adds a reader of its own)", async () => {
    await refuses(
      lyingApi((p, b) => {
        if (!p.startsWith("/pages/")) return b;
        const rec = b.record as { body: { displayName: string } };
        return { ...b, record: { ...rec, body: { ...rec.body, displayName: "Somebody Else" } } };
      }),
      /does not match the owner's key on chain/,
    );
  });

  it("serves a card for another account's sealing key", async () => {
    await refuses(
      lyingApi((p, b) => (p.startsWith("/pages/") ? { ...b, card: stranger.card } : b)),
      // Caught first by the card hash the owner recorded on the registry (W7.3), before the keys are compared.
      /not the one this account recorded on QoreChain/,
    );
  });

  it("serves an older card of the owner's own, validly signed but not the one recorded on the registry (W7.3)", async () => {
    const older = signRecipientCard({
      chainId: NETWORK.chainId,
      address: owner.address,
      keys: owner.seal,
      classicalKey: owner.classical,
      pqKey: owner.pq,
    });
    await refuses(
      lyingApi((p, b) => (p.startsWith("/pages/") ? { ...b, card: older } : b)),
      /not the one this account recorded on QoreChain/,
    );
  });

  it("serves another owner's page under this name", async () => {
    const real = await resolveRecipient(httpApi(base), NAME);
    expect(real.address).toBe(owner.address);
    await refuses(
      lyingApi((p, b) => {
        if (!p.startsWith("/pages/")) return b;
        const rec = b.record as { body: Manifest; signer: string };
        const swapped = signRecord({
          kind: "manifest",
          body: { ...rec.body, address: stranger.address },
          signer: stranger.address,
          classical: stranger.classical,
          pq: stranger.pq,
        });
        return { ...b, record: swapped, registry: { owner: stranger.address, cardHash: "00" } };
      }),
      /someone else|different account|does not belong|Nobody holds|belongs to a different account/,
    );
  });
});

/**
 * The command itself, as a program: real arguments, a real file, real standard input and real exit codes, against the
 * same API and chain. (Asynchronous: the API runs in this process, so a blocking call would stop it answering.)
 */
describe("mizuhiki, the command", () => {
  const root = fileURLToPath(new URL("../../../../", import.meta.url));
  const tsx = join(root, "node_modules/.bin/tsx");
  const cli = join(root, "packages/send/src/cli.ts");
  const dir = mkdtempSync(join(tmpdir(), "mzk-send-cli-"));
  const run = (args: string[], input?: string) =>
    new Promise<{ code: number; out: string; err: string }>((done) => {
      const child = execFile(tsx, [cli, ...args, "--api", base], { cwd: dir, encoding: "utf8" }, (e, out, err) =>
        done({ code: e ? ((e as { code?: number }).code ?? 1) : 0, out, err }),
      );
      child.stdin?.end(input ?? "");
    });

  it("sends a file and a note, prints a receipt, and the envelope opens with the persona's key", async () => {
    const body = Buffer.from(`Signed contract, ${Date.now()}\n`.repeat(100));
    writeFileSync(join(dir, "contract.txt"), body);
    const r = await run(["send", `@${NAME}`, "contract.txt", "--message", "Signed copy attached", "--json"]);
    expect(r.code, r.err).toBe(0);
    expect(r.err).toContain(`Checking @${NAME} on QoreChain...`);
    const receipt = JSON.parse(r.out) as {
      hash: string;
      readers: number;
      files: number;
      keysChecked: { nodes: number };
    };
    expect(receipt).toMatchObject({ readers: 2, files: 1, keysChecked: { nodes: 2 } });
    const opened = await openWith(receipt.hash, owner.seal);
    expect(opened.text).toBe("Signed copy attached");
    expect(opened.files).toMatchObject([{ name: "contract.txt", type: "text/plain", size: body.length }]);
    const parts = await decryptFile({ facts: opened.files[0] as FileFacts, fetchChunk: (h) => blob(h) });
    expect(Buffer.concat(parts).equals(body)).toBe(true);
  }, 300_000);

  it("sends standard input as the message and prints the human receipt", async () => {
    const r = await run(["send", NAME, "-", "--contact", "Dana"], "from a pipe\nline two\n");
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain(`Sealed for Send Library Owner (@${NAME}). Only they can open it.`);
    const hash = /envelope\s+([0-9a-f]{64})/.exec(r.out)?.[1] ?? "";
    expect(await openWith(hash, owner.seal)).toMatchObject({ text: "from a pipe\nline two\n", contact: "Dana" });
  }, 300_000);

  it("checks without sending, and refuses with the right exit code and nothing stored", async () => {
    const before = (await ctx.db.select().from(envelopes)).length;
    expect(await run(["check", NAME])).toMatchObject({
      code: 0,
      out: `@${NAME} can be sent to. Nothing was sealed or sent.\n`,
    });
    const none = await run(["send", "mzk-nobody-holds-this", "-m", "hi"]);
    expect(none.code).toBe(3);
    expect(none.err).toContain(
      "mizuhiki: not sent. There is no Mizuhiki page called @mzk-nobody-holds-this. Nothing was sent.",
    );
    expect((await run(["send", "@a/b", "-m", "hi"])).code).toBe(2);
    expect((await run(["send", NAME])).code).toBe(2);
    expect((await run(["send", NAME, "missing-file.bin"])).code).toBe(2);
    expect((await ctx.db.select().from(envelopes)).length).toBe(before);
  }, 300_000);
});
