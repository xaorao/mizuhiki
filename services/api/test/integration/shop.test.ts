/**
 * Shop on the real QoreChain testnet and a real Postgres: publishing is checked
 * against the seller's key, orders bind the buyer's key, payments are real
 * transfers read back from chain, the seller's device and the Instant delivery
 * helper seal product keys only after a full payment, and refunds and reviews
 * follow the rules in ARCHITECTURE 8b.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { signSiwq } from "@qorechain/qoresign";
import { recipientOf } from "@qorechain/qoreseal";
import {
  CHAIN_ID,
  ProductDefSchema,
  Purpose,
  balanceRef,
  canonicalJson,
  deliverByFor,
  escrowPlanFor,
  newProductKey,
  openContent,
  openItem,
  orderRef,
  readDelivery,
  refundRef,
  reviewHashOf,
  sealContent,
  sealItem,
  sha256Hex,
  signRecord,
  toBase64Url,
  toHex,
  utf8,
  type Content,
  type Discount,
  type OrderRequest,
  type ProductDef,
  type RecipientCard,
} from "@mizuhiki/core";
import {
  CONTRACTS,
  DENOMS,
  DeliveryRefused,
  ZERO_ADDRESS,
  balanceOf,
  chainNow,
  claimEscrowRefund,
  findPool,
  maxInFor,
  moveStableToBank,
  msgSwapExactOut,
  quoteExactOut,
  stableErc20Of,
  configureRelay,
  depositAddressMessages,
  escrowDepositAddress,
  escrowTermsToJson,
  escrowIdOf,
  escrowOrderRef,
  escrowPayMessages,
  escrowToken,
  evmAddressOf,
  msgSend,
  openDepositAddress,
  qorOf,
  prepareDelivery,
  readDeposit,
  readEscrowEntry,
  recordEscrowDelivery,
  refundEscrow,
  releaseEscrow,
  secretHashOf,
  sendTx,
  waitForTx,
  type DeliverableOrder,
  type EscrowTerms,
  type Owner,
} from "@mizuhiki/chain";
import { bytesToHex, type Hex } from "viem";

const toHexPrefixed = (b: Uint8Array): Hex => bytesToHex(b);
import { ensurePersona, type ReadyPersona } from "@mizuhiki/testnet";
import { DeliveryAgent } from "@mizuhiki/delivery-agent";
import { watchDepositAddresses } from "@mizuhiki/indexer";
import type { FastifyInstance } from "fastify";
import { loadConfig } from "../../src/config";
import { makeDb, runMigrations } from "@mizuhiki/db";
import { buildServer } from "../../src/server";

const DB = "postgres://mizuhiki:mizuhiki-local-dev@127.0.0.1:5432/mizuhiki_test";
let app: FastifyInstance;
let close: () => Promise<void>;
let base = "";
let seller: ReadyPersona & { name: string };
let buyer: ReadyPersona;
let helper: ReadyPersona;
const tokens = new Map<string, string>();

async function signIn(p: ReadyPersona): Promise<string> {
  const have = tokens.get(p.address);
  if (have) return have;
  const c = await app.inject({ method: "POST", url: "/auth/challenge", payload: { address: p.address } });
  const { message, nonce } = c.json<{ message: string; nonce: string }>();
  const signature = signSiwq({ message, classicalKey: p.classical, pqKey: p.pq });
  const t = (await app.inject({ method: "POST", url: "/auth/verify", payload: { nonce, signature } })).json<{
    token: string;
  }>().token;
  tokens.set(p.address, t);
  return t;
}
const auth = async (p: ReadyPersona) => ({ authorization: `Bearer ${await signIn(p)}` });
const put = async (bytes: Uint8Array) =>
  (
    await app.inject({
      method: "PUT",
      url: "/blobs",
      headers: { "content-type": "application/octet-stream" },
      payload: Buffer.from(bytes),
    })
  ).json<{ hash: string }>().hash;
const cardOf = async (address: string) =>
  (await app.inject({ url: `/cards/${address}` })).json<{ card: RecipientCard }>().card;
const QOR = (n: string) => BigInt(Math.round(Number(n) * 1_000_000));

interface Published {
  def: ProductDef;
  key: Uint8Array;
}

async function publishProduct(extra: Partial<ProductDef>, content: Content | null): Promise<Published> {
  const id = extra.id ?? `pr${toHex(crypto.getRandomValues(new Uint8Array(6)))}`;
  const key = newProductKey();
  const contentHash = content ? await put(await sealContent(key, id, content)) : null;
  const draft = sealItem({
    purpose: Purpose.product(id),
    readers: [recipientOf(seller.seal)],
    plaintext: utf8(JSON.stringify({ key: toBase64Url(key) })),
    context: "draft",
  });
  const draftHash = await put(draft.envelope);
  const def = ProductDefSchema.parse({
    v: 1,
    id,
    owner: seller.address,
    name: seller.name,
    slug: extra.slug ?? id,
    kind: "file",
    title: "Field recordings",
    price: { token: "QOR", amount: QOR("0.02").toString() },
    content: contentHash,
    version: 1,
    updatedAt: new Date().toISOString(),
    ...extra,
  });
  let agentEnvelope: string | null = null;
  if (def.delivery === "instant") {
    const s = sealItem({
      purpose: Purpose.product(id),
      readers: [recipientOf(helper.seal)],
      plaintext: utf8(JSON.stringify({ key: toBase64Url(key), content: contentHash })),
      context: "agent",
    });
    agentEnvelope = await put(s.envelope);
  }
  const record = signRecord({
    kind: "product",
    body: def,
    signer: seller.address,
    classical: seller.classical,
    pq: seller.pq,
  });
  const r = await app.inject({
    method: "PUT",
    url: "/products",
    headers: await auth(seller),
    payload: { id, slug: def.slug, kind: def.kind, draftEnvelope: draftHash, agentEnvelope, publish: record },
  });
  expect(r.statusCode, r.body).toBe(200);
  return { def, key };
}

function request(lines: OrderRequest["lines"], extra: Partial<OrderRequest> = {}): OrderRequest {
  return {
    v: 1,
    seller: seller.address,
    token: "QOR",
    lines,
    recipient: { kind: "account", address: buyer.address },
    gift: false,
    tip: "0",
    discountCode: null,
    reviewHash: reviewHashOf("buyer-secret-0123456789"),
    nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(16))),
    ...extra,
  };
}
const line = (p: Published, extra: Partial<OrderRequest["lines"][number]> = {}) => ({
  productId: p.def.id,
  productVersion: p.def.version,
  versionId: null,
  quantity: 1,
  chosen: null,
  slot: null,
  ...extra,
});

/** A real payment from the buyer to the seller with the order's memo; returns the tx hash. */
async function pay(amount: bigint, ref: string, from: ReadyPersona = buyer): Promise<string> {
  const sent = await sendTx(from, [msgSend(from.address, seller.address, DENOMS.QOR.denom, amount)], `mzk:ord:${ref}`);
  await waitForTx(sent.txHash);
  return sent.txHash;
}

beforeAll(async () => {
  await runMigrations(DB);
  const postgres = (await import("postgres")).default;
  const sql = postgres(DB);
  await sql`truncate products, orders, order_slots, discounts, reviews, payments, escrow_deposits, escrow_address_intents, sessions, auth_nonces, cards, blobs, media`;
  const cfg = loadConfig({
    ...process.env,
    NODE_ENV: "test",
    DATABASE_URL: DB,
    BLOB_DIR: mkdtempSync(join(tmpdir(), "mzk-shop-")),
  });
  ({ app, close } = await buildServer(cfg));
  await app.listen({ host: "127.0.0.1", port: 0 });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  seller = (await ensurePersona("shop-api-seller", { name: "mzk-shop-api" })) as ReadyPersona & { name: string };
  buyer = await ensurePersona("shop-api-buyer", { minQor: 3n });
  helper = await ensurePersona("shop-api-helper");
  for (const p of [seller, buyer, helper])
    await app.inject({ method: "PUT", url: "/cards", headers: await auth(p), payload: { card: p.card } });
  await sql`insert into names (name, name_hash, address, evm, "primary", claimed_tx, claimed_block) values (${seller.name}, ${`test:${seller.name}`}, ${seller.address}, ${seller.evm}, true, 'x', 1) on conflict do nothing`;
  await sql.end();
}, 600_000);

afterAll(async () => close());

describe("shop: publishing", () => {
  it("refuses a record not signed by the seller, a missing content, and another's name; publishes a valid one", async () => {
    const id = "prrefused1";
    const draft = await put(
      sealItem({
        purpose: Purpose.product(id),
        readers: [recipientOf(seller.seal)],
        plaintext: utf8("{}"),
        context: "draft",
      }).envelope,
    );
    const def = ProductDefSchema.parse({
      v: 1,
      id,
      owner: seller.address,
      name: seller.name,
      slug: "refused",
      kind: "file",
      title: "X",
      price: { token: "QOR", amount: "1" },
      content: null,
      version: 1,
      updatedAt: new Date().toISOString(),
    });
    // Signed by the buyer's keys but claiming to be the seller's record.
    const forged = {
      ...signRecord({ kind: "product", body: def, signer: buyer.address, classical: buyer.classical, pq: buyer.pq }),
      signer: seller.address,
    };
    const r1 = await app.inject({
      method: "PUT",
      url: "/products",
      headers: await auth(seller),
      payload: { id, slug: "refused", kind: "file", draftEnvelope: draft, publish: forged },
    });
    expect(r1.json<{ error: { code: string } }>().error.code).toBe("NO_CONTENT");
    const withContent = {
      ...def,
      content: await put(
        await sealContent(newProductKey(), id, {
          v: 1,
          pages: [{ id: "pageone", title: "", blocks: [{ t: "text", text: "hi" }] }],
        }),
      ),
    };
    const forged2 = {
      ...signRecord({
        kind: "product",
        body: withContent,
        signer: buyer.address,
        classical: buyer.classical,
        pq: buyer.pq,
      }),
      signer: seller.address,
    };
    const r2 = await app.inject({
      method: "PUT",
      url: "/products",
      headers: await auth(seller),
      payload: { id, slug: "refused", kind: "file", draftEnvelope: draft, publish: forged2 },
    });
    expect(r2.json<{ error: { code: string } }>().error.code).toBe("BAD_SIGNATURE");
    const p = await publishProduct(
      { slug: "recordings" },
      { v: 1, pages: [{ id: "pageone", title: "Start", blocks: [{ t: "text", text: "Thank you for buying." }] }] },
    );
    const pub = await app.inject({ url: `/products/${seller.name}/recordings` });
    expect(pub.json<{ record: { body: ProductDef } }>().record.body.id).toBe(p.def.id);
    expect(
      (await app.inject({ url: `/shop/${seller.name}` })).json<{ products: unknown[] }>().products.length,
    ).toBeGreaterThan(0);
  });
});

describe("shop: orders, payment and delivery by the seller's device", () => {
  let p: Published;
  let ref = "";
  let req: OrderRequest;
  beforeAll(async () => {
    p = await publishProduct(
      { slug: "tape-loops", limits: { maxSales: 2, quantity: false, showSales: true } },
      { v: 1, pages: [{ id: "pageone", title: "Loops", blocks: [{ t: "text", text: "Here are the loops." }] }] },
    );
  });

  it("prices with the shared total and refuses a stale product version", async () => {
    const stale = await app.inject({
      method: "POST",
      url: "/orders",
      payload: { request: request([line(p, { productVersion: 9 })]) },
    });
    expect(stale.json<{ error: { code: string } }>().error.code).toBe("PRICE");
    req = request([line(p)]);
    const r = await app.inject({ method: "POST", url: "/orders", payload: { request: req } });
    expect(r.statusCode, r.body).toBe(201);
    const o = r.json<{ ref: string; dueNow: string; memo: string; status: string }>();
    ref = o.ref;
    expect(ref).toBe(orderRef(req));
    expect(o.dueNow).toBe(QOR("0.02").toString());
    expect(o.memo).toBe(`mzk:ord:${ref}`);
    expect(o.status).toBe("awaiting");
  });

  it("an underpayment leaves it unpaid; the full payment, read from chain, marks it paid", async () => {
    const short = await pay(QOR("0.01"), ref);
    const after1 = (await app.inject({ method: "POST", url: `/orders/${ref}/tx`, payload: { txHash: short } })).json<{
      status: string;
      seen: boolean;
    }>();
    expect(after1.seen).toBe(true);
    expect(after1.status).toBe("awaiting");
    const rest = await pay(QOR("0.01"), ref);
    const after2 = (await app.inject({ method: "POST", url: `/orders/${ref}/tx`, payload: { txHash: rest } })).json<{
      status: string;
    }>();
    expect(after2.status).toBe("paid");
  }, 240_000);

  it("only the seller (or their helper) delivers; a swapped buyer key is caught before sealing", async () => {
    const o = (await app.inject({ url: `/orders/${ref}` })).json<DeliverableOrder & { records: unknown[] }>();
    // A server that swapped the buyer for its own key: the reference no longer matches the request.
    const swapped = {
      ...o,
      request: { ...o.request, recipient: { kind: "account" as const, address: helper.address } },
    };
    await expect(
      prepareDelivery({
        order: swapped,
        products: [p.def],
        keys: new Map([[p.def.id, { key: p.key, content: p.def.content }]]),
        discount: null,
        cardOf,
      }),
    ).rejects.toBeInstanceOf(DeliveryRefused);
    // Two transfers paid it in full: the deliverer reads both from the chain and adds them up, so it delivers (before
    // W7.4 it read only the first and refused an order the server showed as paid).
    const { envelope } = await prepareDelivery({
      order: o,
      products: [p.def],
      keys: new Map([[p.def.id, { key: p.key, content: p.def.content }]]),
      discount: null,
      cardOf,
    });
    expect(envelope.length).toBeGreaterThan(0);
  });

  it("a single full payment is delivered by the seller's device and opens only with the buyer's key", async () => {
    const req2 = request([line(p)]);
    const o0 = (await app.inject({ method: "POST", url: "/orders", payload: { request: req2 } })).json<{
      ref: string;
    }>();
    const tx = await pay(QOR("0.02"), o0.ref);
    await app.inject({ method: "POST", url: `/orders/${o0.ref}/tx`, payload: { txHash: tx } });
    const o = (await app.inject({ url: `/orders/${o0.ref}` })).json<DeliverableOrder & { status: string }>();
    expect(o.status).toBe("paid");
    const { envelope } = await prepareDelivery({
      order: o,
      products: [p.def],
      keys: new Map([[p.def.id, { key: p.key, content: p.def.content }]]),
      discount: null,
      cardOf,
    });
    const h = await put(envelope);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/orders/${o0.ref}/deliver`,
          headers: await auth(buyer),
          payload: { envelope: h },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/orders/${o0.ref}/deliver`,
          headers: await auth(seller),
          payload: { envelope: h },
        })
      ).statusCode,
    ).toBe(200);
    const done = (await app.inject({ url: `/orders/${o0.ref}` })).json<{ status: string; delivery: string }>();
    expect(done.status).toBe("delivered");
    const env = Buffer.from((await app.inject({ url: `/blobs/${done.delivery}` })).rawPayload);
    const d = readDelivery(
      openItem({ chainId: CHAIN_ID, purpose: Purpose.order(o0.ref), envelope: new Uint8Array(env), keys: buyer.seal }),
    );
    const content = await openContent(
      d.keys[0]?.key ?? new Uint8Array(32),
      p.def.id,
      new Uint8Array(Buffer.from((await app.inject({ url: `/blobs/${p.def.content ?? ""}` })).rawPayload)),
    );
    expect(content.pages[0]?.blocks[0]).toEqual({ t: "text", text: "Here are the loops." });
    expect(() =>
      openItem({ chainId: CHAIN_ID, purpose: Purpose.order(o0.ref), envelope: new Uint8Array(env), keys: seller.seal }),
    ).toThrow();
    // The stock limit of 2 is used (both orders paid): a third is sold out.
    const third = await app.inject({ method: "POST", url: "/orders", payload: { request: request([line(p)]) } });
    expect(third.json<{ error: { code: string } }>().error.code).toBe("SOLD_OUT");
    // Verified-purchase review: the wrong secret is refused, the buyer's is accepted.
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/orders/${o0.ref}/review`,
          payload: { secret: "not-the-secret-000", productId: p.def.id, rating: 5 },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/orders/${o0.ref}/review`,
          payload: { secret: "buyer-secret-0123456789", productId: p.def.id, rating: 5, text: "Lovely" },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (await app.inject({ url: `/products/${seller.name}/tape-loops` })).json<{ rating: { count: number } }>().rating
        .count,
    ).toBe(1);
    // A refund is recorded only when QoreChain shows it with the order's refund memo.
    const wrong = await sendTx(
      seller,
      [msgSend(seller.address, buyer.address, DENOMS.QOR.denom, QOR("0.01"))],
      `mzk:ord:${o0.ref}`,
    );
    await waitForTx(wrong.txHash);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/orders/${o0.ref}/refund`,
          headers: await auth(seller),
          payload: { txHash: wrong.txHash },
        })
      ).statusCode,
    ).toBe(409);
    const right = await sendTx(
      seller,
      [msgSend(seller.address, buyer.address, DENOMS.QOR.denom, QOR("0.02"))],
      `mzk:ord:${refundRef(o0.ref)}`,
    );
    await waitForTx(right.txHash);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/orders/${o0.ref}/refund`,
          headers: await auth(seller),
          payload: { txHash: right.txHash },
        })
      ).json<{ ok: boolean }>().ok,
    ).toBe(true);
    expect((await app.inject({ url: `/orders/${o0.ref}` })).json<{ status: string }>().status).toBe("refunded");
  }, 300_000);
});

describe("shop: discounts, call slots and a commission", () => {
  it("a bad code is refused; a good one is applied by the server", async () => {
    const p = await publishProduct(
      { slug: "presets-pack" },
      { v: 1, pages: [{ id: "pageone", title: "", blocks: [{ t: "text", text: "Presets" }] }] },
    );
    await app.inject({
      method: "PUT",
      url: "/owner/discounts",
      headers: await auth(seller),
      payload: {
        id: "dischalf01",
        code: "half",
        percent: 50,
        amountOff: null,
        token: null,
        productIds: [],
        maxUses: 5,
        expiresAt: null,
      },
    });
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/discounts/check",
          payload: { seller: seller.address, code: "nope", token: "QOR" },
        })
      ).statusCode,
    ).toBe(404);
    const bad = await app.inject({
      method: "POST",
      url: "/orders",
      payload: { request: request([line(p)], { discountCode: "nope" }) },
    });
    expect(bad.json<{ error: { code: string } }>().error.code).toBe("NO_DISCOUNT");
    const ok = (
      await app.inject({
        method: "POST",
        url: "/orders",
        payload: { request: request([line(p)], { discountCode: "HALF" }) },
      })
    ).json<{ total: string }>();
    expect(ok.total).toBe(QOR("0.01").toString());
  });

  it("an order made free by a 100% code is delivered with no payment to read (QA round 2)", async () => {
    const p = await publishProduct(
      { slug: "free-presets" },
      { v: 1, pages: [{ id: "pageone", title: "", blocks: [{ t: "text", text: "Free presets" }] }] },
    );
    await app.inject({
      method: "PUT",
      url: "/owner/discounts",
      headers: await auth(seller),
      payload: {
        id: "discfree01",
        code: "gift",
        percent: 100,
        amountOff: null,
        token: null,
        productIds: [],
        maxUses: 5,
        expiresAt: null,
      },
    });
    const { discount } = (
      await app.inject({
        method: "POST",
        url: "/discounts/check",
        payload: { seller: seller.address, code: "GIFT", token: "QOR" },
      })
    ).json<{ discount: Discount }>();
    const req = request([line(p)], { discountCode: "GIFT" });
    const placed = (await app.inject({ method: "POST", url: "/orders", payload: { request: req } })).json<{
      ref: string;
      total: string;
    }>();
    expect(placed.total).toBe("0");
    const o = (await app.inject({ url: `/orders/${placed.ref}` })).json<DeliverableOrder & { status: string }>();
    expect(o.status).toBe("paid");
    const { envelope, escrow } = await prepareDelivery({
      order: o,
      products: [p.def],
      keys: new Map([[p.def.id, { key: p.key, content: p.def.content }]]),
      discount,
      cardOf,
    });
    expect(escrow).toEqual([]);
    const h = await put(envelope);
    const r = await app.inject({
      method: "POST",
      url: `/orders/${placed.ref}/deliver`,
      headers: await auth(seller),
      payload: { envelope: h },
    });
    expect(r.statusCode, r.body).toBe(200);
    // Without the code the same order is not free, and is refused until paid.
    await expect(
      prepareDelivery({
        order: o,
        products: [p.def],
        keys: new Map([[p.def.id, { key: p.key, content: p.def.content }]]),
        discount: null,
        cardOf,
      }),
    ).rejects.toThrow(DeliveryRefused);
  }, 240_000);

  it("one call slot can be booked once", async () => {
    const p = await publishProduct(
      {
        slug: "intro-call",
        kind: "call",
        content: null,
        booking: {
          minutes: 30,
          timezone: "UTC",
          hours: [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, from: 0, to: 1440 })),
          place: "Mizuhiki room",
        },
      },
      null,
    );
    const slot = new Date(Date.UTC(2031, 0, 6, 10, 0)).toISOString();
    expect(
      (await app.inject({ method: "POST", url: "/orders", payload: { request: request([line(p, { slot })]) } }))
        .statusCode,
    ).toBe(201);
    const again = await app.inject({
      method: "POST",
      url: "/orders",
      payload: { request: request([line(p, { slot })]) },
    });
    expect(again.json<{ error: { code: string } }>().error.code).toBe("SLOT_TAKEN");
    expect(
      (await app.inject({ url: `/products/${seller.name}/intro-call` })).json<{ booked: string[] }>().booked,
    ).toEqual([slot]);
  });

  it("a commission is in progress after the deposit and paid after the rest", async () => {
    const p = await publishProduct(
      {
        slug: "portrait",
        kind: "commission",
        commission: { depositPercent: 50 },
        price: { token: "QOR", amount: QOR("0.04").toString(), pwyw: null },
      },
      { v: 1, pages: [{ id: "pageone", title: "", blocks: [{ t: "text", text: "Your portrait" }] }] },
    );
    const o = (await app.inject({ method: "POST", url: "/orders", payload: { request: request([line(p)]) } })).json<{
      ref: string;
      dueNow: string;
      dueLater: string;
    }>();
    expect([o.dueNow, o.dueLater]).toEqual([QOR("0.02").toString(), QOR("0.02").toString()]);
    const t1 = await pay(QOR("0.02"), o.ref);
    expect(
      (await app.inject({ method: "POST", url: `/orders/${o.ref}/tx`, payload: { txHash: t1 } })).json<{
        status: string;
      }>().status,
    ).toBe("in_progress");
    await app.inject({ method: "POST", url: `/orders/${o.ref}/balance`, headers: await auth(seller) });
    const t2 = await pay(QOR("0.02"), balanceRef(o.ref));
    const after = (await app.inject({ method: "POST", url: `/orders/${o.ref}/tx`, payload: { txHash: t2 } })).json<{
      status: string;
      balanceRequested: boolean;
    }>();
    expect(after.status).toBe("paid");
    expect(after.balanceRequested).toBe(true);
  }, 240_000);
});

describe("shop: Instant delivery by the helper", () => {
  it("publishes the helper's own sealing card when the server has none", async () => {
    const { sql: q } = makeDb(DB);
    await q`delete from cards where address = ${helper.address}`;
    await q.end();
    expect((await app.inject({ method: "GET", url: `/cards/${helper.address}` })).statusCode).toBe(404);
    const agent = new DeliveryAgent({ api: base, phrase: helper.phrase, log: () => undefined });
    expect(await agent.ensureCard()).toBe("published");
    const got = await app.inject({ method: "GET", url: `/cards/${helper.address}` });
    expect(got.statusCode).toBe(200);
    expect(got.json<{ card: { address: string } }>().card.address).toBe(helper.address);
    expect(await agent.ensureCard()).toBe("present");
  });

  it("a buyer key (no account) pays and the helper seals it at once", async () => {
    const p = await publishProduct(
      { slug: "instant-report", kind: "report", delivery: "instant", agent: helper.address },
      { v: 1, pages: [{ id: "pageone", title: "", blocks: [{ t: "text", text: "Q3 report" }] }] },
    );
    const buyerKey = recipientOf(buyer.seal);
    const req = request([line(p)], {
      recipient: {
        kind: "key",
        mlkem: toHex(buyerKey.mlkemPublicKey),
        x25519: toHex(buyerKey.x25519PublicKey ?? new Uint8Array()),
      },
    });
    const o = (await app.inject({ method: "POST", url: "/orders", payload: { request: req } })).json<{ ref: string }>();
    const tx = await pay(QOR("0.02"), o.ref);
    await app.inject({ method: "POST", url: `/orders/${o.ref}/tx`, payload: { txHash: tx } });
    const agent = new DeliveryAgent({ api: base, phrase: helper.phrase, log: () => undefined });
    expect(await agent.pass()).toContain(o.ref);
    // With nothing left to deliver, later passes download no envelopes at all (they used to fetch and unseal every
    // product's helper envelope every four seconds).
    const seen: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      seen.push(String(input instanceof Request ? input.url : input));
      return real(input, init);
    };
    try {
      expect(await agent.pass()).toEqual([]);
      expect(await agent.pass()).toEqual([]);
    } finally {
      globalThis.fetch = real;
    }
    expect(seen.filter((u) => u.includes("/blobs/"))).toEqual([]);
    const keyHash = sha256Hex(
      utf8(
        canonicalJson({
          mlkem: toHex(buyerKey.mlkemPublicKey),
          x25519: toHex(buyerKey.x25519PublicKey ?? new Uint8Array()),
        }),
      ),
    );
    const mine = (await app.inject({ url: `/orders/by-key/${keyHash}` })).json<{
      orders: { ref: string; status: string }[];
    }>();
    expect(mine.orders.find((x) => x.ref === o.ref)?.status).toBe("delivered");
  }, 240_000);
});

describe("shop: protections", () => {
  it("one network address can hold only three unpaid orders of a scarce product with a seller", async () => {
    // Limited stock: unpaid orders hold units others cannot buy, so one network address may hold only three. (An
    // order that holds nothing scarce is not limited, so buyers sharing an address never block each other.)
    const p = await publishProduct(
      { slug: "hold-test", limits: { maxSales: 50, quantity: false, showSales: false } },
      { v: 1, pages: [{ id: "pageone", title: "", blocks: [{ t: "text", text: "x" }] }] },
    );
    // A clean slate: the limit counts every scarce product of this seller, and earlier tests left unpaid orders.
    {
      const postgres = (await import("postgres")).default;
      const sql = postgres(DB);
      await sql`update orders set expires_at = now() - interval '1 second' where seller = ${seller.address} and status = 'awaiting'`;
      await sql.end();
    }
    const codes: number[] = [];
    for (let i = 0; i < 5; i++)
      codes.push(
        (await app.inject({ method: "POST", url: "/orders", payload: { request: request([line(p)]) } })).statusCode,
      );
    expect(codes).toContain(429);
    const postgres = (await import("postgres")).default;
    const sql = postgres(DB);
    const [live] = await sql<
      { n: number }[]
    >`select count(*)::int as n from orders where seller = ${seller.address} and status = 'awaiting' and expires_at > now() and request::text like ${`%${p.def.id}%`}`;
    await sql`update orders set expires_at = now() - interval '1 second' where seller = ${seller.address} and status = 'awaiting'`;
    await sql.end();
    expect(live?.n).toBe(3);
  });

  it("unpaid orders that expire give a discount's use back, so nobody can use up a seller's code (review L2)", async () => {
    const p = await publishProduct(
      { slug: "once-code" },
      { v: 1, pages: [{ id: "pageone", title: "", blocks: [{ t: "text", text: "x" }] }] },
    );
    await app.inject({
      method: "PUT",
      url: "/owner/discounts",
      headers: await auth(seller),
      payload: {
        id: "discone001",
        code: "ONCE",
        percent: 10,
        amountOff: null,
        token: null,
        productIds: [],
        maxUses: 1,
        expiresAt: null,
      },
    });
    const order = () =>
      app.inject({
        method: "POST",
        url: "/orders",
        payload: { request: request([line(p)], { discountCode: "ONCE" }) },
      });
    expect((await order()).statusCode).toBe(201);
    // While that order is held, the single use is taken.
    expect((await order()).json<{ error: { code: string } }>().error.code).toBe("NO_DISCOUNT");
    const postgres = (await import("postgres")).default;
    const sql = postgres(DB);
    await sql`update orders set expires_at = now() - interval '1 second' where seller = ${seller.address} and status = 'awaiting'`;
    await sql.end();
    // It expired unpaid: the code works again.
    expect((await order()).statusCode).toBe(201);
    const list = (await app.inject({ url: "/owner/discounts", headers: await auth(seller) })).json<{
      discounts: { id: string; uses: number }[];
    }>().discounts;
    expect(list.find((d) => d.id === "discone001")?.uses).toBe(1);
  });

  it("a server cannot sell at an old, lower price: the deliverer refuses an old version paid long after it changed", async () => {
    const p = await publishProduct(
      { slug: "old-price", price: { token: "QOR", amount: QOR("0.02").toString(), pwyw: null } },
      { v: 1, pages: [{ id: "pageone", title: "", blocks: [{ t: "text", text: "x" }] }] },
    );
    const o0 = (await app.inject({ method: "POST", url: "/orders", payload: { request: request([line(p)]) } })).json<{
      ref: string;
    }>();
    const tx = await pay(QOR("0.02"), o0.ref);
    await app.inject({ method: "POST", url: `/orders/${o0.ref}/tx`, payload: { txHash: tx } });
    const o = (await app.inject({ url: `/orders/${o0.ref}` })).json<DeliverableOrder>();
    const keys = new Map([[p.def.id, { key: p.key, content: p.def.content }]]);
    // The seller's newer version was published two hours before this payment.
    const newer = {
      ...p.def,
      version: 2,
      price: { ...p.def.price, amount: QOR("5").toString() },
      updatedAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
    };
    await expect(
      prepareDelivery({ order: o, products: [p.def], keys, discount: null, cardOf, current: [newer] }),
    ).rejects.toThrow(/old version/);
    // A change published after the payment does not block it.
    const later = { ...newer, updatedAt: new Date(Date.now() + 60_000).toISOString() };
    await expect(
      prepareDelivery({ order: o, products: [p.def], keys, discount: null, cardOf, current: [later] }),
    ).resolves.toHaveProperty("envelope");
  }, 240_000);
});

describe("shop: unpaid orders only limit what is scarce", () => {
  it("one address may hold three unpaid orders of a limited product, but any number where nothing is limited", async () => {
    const body: Content = {
      v: 1,
      pages: [{ id: "pageone", title: "Notes", blocks: [{ t: "text", text: "Thanks." }] }],
    };
    const open = await publishProduct({ slug: "open-edition" }, body);
    const limited = await publishProduct(
      { slug: "limited-edition", limits: { maxSales: 50, quantity: false, showSales: false } },
      body,
    );
    // Start from no live holds for this seller (earlier tests and earlier runs leave unpaid orders for an hour).
    const sqlc = (await import("postgres")).default(DB);
    await sqlc`update orders set expires_at = now() - interval '1 minute' where seller = ${seller.address} and status = 'awaiting'`;
    await sqlc.end();
    const place = (p: Published) =>
      app.inject({ method: "POST", url: "/orders", payload: { request: request([line(p)]) } });
    // Nothing is limited: people sharing one network address never stop each other buying.
    for (let i = 0; i < 5; i++) expect((await place(open)).statusCode).toBe(201);
    // Stock is limited: the fourth unpaid order from the same address is refused, with nothing stored.
    for (let i = 0; i < 3; i++) expect((await place(limited)).statusCode).toBe(201);
    const fourth = await place(limited);
    expect(fourth.statusCode).toBe(429);
    expect(fourth.json<{ error: { code: string } }>().error.code).toBe("TOO_MANY_HOLDS");
    // And the open edition still sells to that address.
    expect((await place(open)).statusCode).toBe(201);
  });
});

describe("shop: payments held by the escrow (ARCHITECTURE 8s, W7.4)", () => {
  // This test server runs no relay, and an earlier test's delivery helper points the chain library at one: contract
  // actions here are sent from each account itself, as a copy with no relay sends them.
  beforeAll(() => {
    configureRelay(undefined);
  });
  /** Pay `ref`'s order into the escrow from the buyer, under terms made as the buyer's browser makes them. */
  async function payIntoEscrow(
    req: OrderRequest,
    ref: string,
    defs: ProductDef[],
    amount: bigint,
    change: Partial<EscrowTerms> = {},
    token: "QOR" | "fUSD" = "QOR",
  ): Promise<{ tx: string; id: Hex; secret: Hex }> {
    const plan = escrowPlanFor(req, defs);
    const now = await chainNow();
    const secret = toHexPrefixed(crypto.getRandomValues(new Uint8Array(32)));
    const terms: EscrowTerms = {
      orderRef: escrowOrderRef(ref),
      seller: evmAddressOf(seller.address),
      deliverer: ZERO_ADDRESS,
      token: escrowToken(token),
      amount,
      deliverBy: BigInt(deliverByFor(plan, Number(now))),
      refundSeconds: BigInt(plan.refundSeconds),
      refundTo: evmAddressOf(buyer.address),
      buyerSecretHash: plan.refundSeconds > 0 ? secretHashOf(secret) : `0x${"0".repeat(64)}`,
      salt: toHexPrefixed(crypto.getRandomValues(new Uint8Array(32))),
      ...change,
    };
    const sent = await sendTx(buyer, escrowPayMessages(buyer.address, terms), `mzk:ord:${ref}`);
    // Both nodes have it before it is reported, as a browser reports it once it is confirmed.
    for (let i = 0; i < 30 && !(await readDeposit(sent.txHash).catch(() => null)); i++)
      await new Promise((r) => setTimeout(r, 1000));
    return { tx: sent.txHash, id: escrowIdOf(terms), secret };
  }
  const order = (ref: string) =>
    app
      .inject({ url: `/orders/${ref}` })
      .then((r) =>
        r.json<
          DeliverableOrder & { status: string; escrow: { status: string; counts: boolean; problem: string | null }[] }
        >(),
      );
  const asOwner = (p: ReadyPersona): Owner => ({
    address: p.address,
    classical: p.classical,
    pq: p.pq,
    evm: p.evm,
  });

  it("held until delivered, then a guaranteed refund taken by the buyer alone, read from the contract", async () => {
    const p = await publishProduct(
      {
        slug: "held-loops",
        protection: "escrow",
        deliverDays: 2,
        refund: { days: 7, finePrint: "", guaranteed: true },
      },
      { v: 1, pages: [{ id: "pageone", title: "", blocks: [{ t: "text", text: "Held loops." }] }] },
    );
    const req = request([line(p)]);
    const placed = (await app.inject({ method: "POST", url: "/orders", payload: { request: req } })).json<{
      ref: string;
      escrowContract: string;
    }>();
    expect(placed.escrowContract.toLowerCase()).toBe(CONTRACTS.shopEscrow.toLowerCase());
    const sellerBefore = await balanceOf(seller.address, DENOMS.QOR.denom);
    const { tx, id, secret } = await payIntoEscrow(req, placed.ref, [p.def], QOR("0.02"));
    await app.inject({ method: "POST", url: `/orders/${placed.ref}/tx`, payload: { txHash: tx } });
    const o = await order(placed.ref);
    expect(o.status).toBe("paid");
    expect(o.escrow).toEqual([expect.objectContaining({ status: "held", counts: true, problem: null })]);
    expect((await readEscrowEntry(id)).status).toBe("held");
    // Nothing reached the seller: the contract holds it.
    expect(await balanceOf(seller.address, DENOMS.QOR.denom)).toBe(sellerBefore);

    // The seller's device delivers, then records the delivery on the contract with the envelope's hash.
    const { envelope, escrow } = await prepareDelivery({
      order: o,
      products: [p.def],
      keys: new Map([[p.def.id, { key: p.key, content: p.def.content }]]),
      discount: null,
      cardOf,
    });
    expect(escrow).toEqual([id]);
    const h = await put(envelope);
    const deliver = async () =>
      app.inject({
        method: "POST",
        url: `/orders/${placed.ref}/deliver`,
        headers: await auth(seller),
        payload: { envelope: h },
      });
    // Not delivered while the contract still holds the payment without this delivery recorded (QA round 2).
    const early = await deliver();
    expect(early.json<{ error: { code: string } }>().error.code).toBe("ESCROW_NOT_RECORDED");
    expect((await order(placed.ref)).status).toBe("paid");
    await recordEscrowDelivery(asOwner(seller), id, `0x${h}`);
    const ok = await deliver();
    expect(ok.statusCode, ok.body).toBe(200);
    expect((await order(placed.ref)).status).toBe("delivered");
    expect((await order(placed.ref)).escrow).toEqual([expect.objectContaining({ status: "delivered" })]);
    const delivered = await readEscrowEntry(id);
    expect(delivered.status).toBe("delivered");
    expect(delivered.deliveryHash).toBe(`0x${h}`);
    // Within the guarantee the seller is not paid yet: release is refused by the contract.
    await expect(releaseEscrow(asOwner(buyer), id)).rejects.toThrow();

    // The buyer takes it back alone with the secret kept at checkout; a wrong secret is refused.
    await expect(claimEscrowRefund(asOwner(buyer), id, `0x${"11".repeat(32)}`)).rejects.toThrow();
    await claimEscrowRefund(asOwner(buyer), id, secret);
    expect((await readEscrowEntry(id)).status).toBe("refunded");
    await app.inject({ method: "POST", url: `/orders/${placed.ref}/tx`, payload: { txHash: tx } });
    expect((await order(placed.ref)).status).toBe("refunded");
    // The payment never reached the seller: their balance only lost the network fee of recording the delivery
    // themselves (this test runs no relay), well under the 0.02 QOR paid.
    const sellerAfter = await balanceOf(seller.address, DENOMS.QOR.denom);
    expect(sellerAfter).toBeLessThanOrEqual(sellerBefore);
    expect(sellerBefore - sellerAfter).toBeLessThan(QOR("0.2"));
  }, 600_000);

  it("without a guarantee the seller is paid on release; a seller refund goes through the contract", async () => {
    const p = await publishProduct(
      { slug: "released-loops", protection: "escrow", deliverDays: 2 },
      { v: 1, pages: [{ id: "pageone", title: "", blocks: [{ t: "text", text: "Released loops." }] }] },
    );
    // Delivered, then released by anyone (the keeper does this): the seller gets exactly the amount.
    const req = request([line(p)]);
    const a = (await app.inject({ method: "POST", url: "/orders", payload: { request: req } })).json<{ ref: string }>();
    const paidA = await payIntoEscrow(req, a.ref, [p.def], QOR("0.02"));
    await app.inject({ method: "POST", url: `/orders/${a.ref}/tx`, payload: { txHash: paidA.tx } });
    const oA = await order(a.ref);
    const { envelope } = await prepareDelivery({
      order: oA,
      products: [p.def],
      keys: new Map([[p.def.id, { key: p.key, content: p.def.content }]]),
      discount: null,
      cardOf,
    });
    const h = await put(envelope);
    await app.inject({
      method: "POST",
      url: `/orders/${a.ref}/deliver`,
      headers: await auth(seller),
      payload: { envelope: h },
    });
    await recordEscrowDelivery(asOwner(seller), paidA.id, `0x${h}`);
    const before = await balanceOf(seller.address, DENOMS.QOR.denom);
    await releaseEscrow(asOwner(buyer), paidA.id);
    expect((await readEscrowEntry(paidA.id)).status).toBe("released");
    expect((await balanceOf(seller.address, DENOMS.QOR.denom)) - before).toBe(QOR("0.02"));

    // Another order: the seller gives part back, then the rest, signed with the seller's key; the order follows.
    const req2 = request([line(p)]);
    const b = (await app.inject({ method: "POST", url: "/orders", payload: { request: req2 } })).json<{
      ref: string;
    }>();
    const paidB = await payIntoEscrow(req2, b.ref, [p.def], QOR("0.02"));
    await app.inject({ method: "POST", url: `/orders/${b.ref}/tx`, payload: { txHash: paidB.tx } });
    // Another account cannot refund it in the seller's name.
    await expect(refundEscrow(asOwner(buyer), paidB.id, QOR("0.01"))).rejects.toThrow();
    const part = await refundEscrow(asOwner(seller), paidB.id, QOR("0.005"));
    const r1 = await app.inject({
      method: "POST",
      url: `/orders/${b.ref}/refund`,
      headers: await auth(seller),
      payload: { txHash: part.txHash },
    });
    expect(r1.json<{ status: string }>().status, r1.body).toBe("paid");
    const rest = await refundEscrow(asOwner(seller), paidB.id, QOR("0.015"));
    const r2 = await app.inject({
      method: "POST",
      url: `/orders/${b.ref}/refund`,
      headers: await auth(seller),
      payload: { txHash: rest.txHash },
    });
    expect(r2.json<{ status: string }>().status).toBe("refunded");
    expect((await readEscrowEntry(paidB.id)).refunded).toBe(QOR("0.02"));
  }, 600_000);

  it("a deposit under terms the product does not offer does not pay for the order, and the deliverer says why", async () => {
    const p = await publishProduct(
      { slug: "strict-loops", protection: "escrow", deliverDays: 5 },
      { v: 1, pages: [{ id: "pageone", title: "", blocks: [{ t: "text", text: "Strict loops." }] }] },
    );
    const req = request([line(p)]);
    const placed = (await app.inject({ method: "POST", url: "/orders", payload: { request: req } })).json<{
      ref: string;
    }>();
    // A day to deliver, where the product offers five.
    const now = await chainNow();
    const short = await payIntoEscrow(req, placed.ref, [p.def], QOR("0.02"), { deliverBy: now + 86_400n });
    await app.inject({ method: "POST", url: `/orders/${placed.ref}/tx`, payload: { txHash: short.tx } });
    const o = await order(placed.ref);
    expect(o.status).toBe("awaiting");
    expect(o.escrow[0]).toMatchObject({ counts: false });
    expect(o.escrow[0]?.problem).toContain("less time to deliver");
    // The buyer gets it back after the short deadline; nothing reached the seller (Foundry tests cover the timing).
    expect((await readEscrowEntry(short.id)).status).toBe("held");
  }, 600_000);

  it("fUSD: held, released to the seller as fUSD's ERC-20, then moved back to the bank coin", async () => {
    // The buyer buys a little fUSD on the testnet pool first (test personas are funded in QOR).
    const pool = await findPool(DENOMS.QOR.denom, DENOMS.fUSD.denom);
    if (!pool) throw new Error("no QOR/fUSD pool on testnet");
    const want = 60_000n;
    if ((await balanceOf(buyer.address, DENOMS.fUSD.denom)) < want) {
      const q = await quoteExactOut(pool.id, DENOMS.fUSD.denom, want);
      await sendTx(
        buyer,
        [
          msgSwapExactOut({
            sender: buyer.address,
            poolId: pool.id,
            denomIn: DENOMS.QOR.denom,
            tokenOut: { denom: DENOMS.fUSD.denom, amount: want },
            maxIn: maxInFor(q.amountIn),
          }),
        ],
        "mzk:test-fund:escrow-fusd",
      );
    }
    const p = await publishProduct(
      {
        slug: "dollar-loops",
        protection: "escrow",
        deliverDays: 2,
        price: { token: "fUSD", amount: "50000", pwyw: null },
      },
      { v: 1, pages: [{ id: "pageone", title: "", blocks: [{ t: "text", text: "Dollar loops." }] }] },
    );
    const req = request([line(p)], { token: "fUSD" });
    const placed = (await app.inject({ method: "POST", url: "/orders", payload: { request: req } })).json<{
      ref: string;
    }>();
    const paid = await payIntoEscrow(req, placed.ref, [p.def], 50_000n, {}, "fUSD");
    await app.inject({ method: "POST", url: `/orders/${placed.ref}/tx`, payload: { txHash: paid.tx } });
    const o = await order(placed.ref);
    expect(o.status).toBe("paid");
    const { envelope } = await prepareDelivery({
      order: o,
      products: [p.def],
      keys: new Map([[p.def.id, { key: p.key, content: p.def.content }]]),
      discount: null,
      cardOf,
    });
    const h = await put(envelope);
    await app.inject({
      method: "POST",
      url: `/orders/${placed.ref}/deliver`,
      headers: await auth(seller),
      payload: { envelope: h },
    });
    await recordEscrowDelivery(asOwner(seller), paid.id, `0x${h}`);
    const erc20Before = await stableErc20Of(seller.address);
    await releaseEscrow(asOwner(buyer), paid.id);
    expect((await readEscrowEntry(paid.id)).status).toBe("released");
    // The escrow pays fUSD as its ERC-20; the seller moves it back to the bank coin in one transaction.
    expect((await stableErc20Of(seller.address)) - erc20Before).toBe(50_000n);
    const bankBefore = await balanceOf(seller.address, DENOMS.fUSD.denom);
    const erc20 = await stableErc20Of(seller.address);
    await moveStableToBank(asOwner(seller), erc20);
    expect(await stableErc20Of(seller.address)).toBe(0n);
    expect((await balanceOf(seller.address, DENOMS.fUSD.denom)) - bankBefore).toBe(erc20);
  }, 600_000);

  /** Terms for `ref`'s order as the checkout makes them, refunding to `payer`. */
  async function termsFor(req: OrderRequest, ref: string, defs: ProductDef[], amount: bigint, payer = buyer) {
    const plan = escrowPlanFor(req, defs);
    const now = await chainNow();
    const secret = toHexPrefixed(crypto.getRandomValues(new Uint8Array(32)));
    const terms: EscrowTerms = {
      orderRef: escrowOrderRef(ref),
      seller: evmAddressOf(seller.address),
      deliverer: ZERO_ADDRESS,
      token: escrowToken("QOR"),
      amount,
      deliverBy: BigInt(deliverByFor(plan, Number(now))),
      refundSeconds: BigInt(plan.refundSeconds),
      refundTo: evmAddressOf(payer.address),
      buyerSecretHash: plan.refundSeconds > 0 ? secretHashOf(secret) : `0x${"0".repeat(64)}`,
      salt: toHexPrefixed(crypto.getRandomValues(new Uint8Array(32))),
    };
    return { terms, secret };
  }

  it("W8.1: a plain send to the order's one-time address is held by the escrow once opened, and delivers", async () => {
    const p = await publishProduct(
      { slug: "address-loops", protection: "escrow", deliverDays: 2 },
      { v: 1, pages: [{ id: "pageone", title: "", blocks: [{ t: "text", text: "Address loops." }] }] },
    );
    const req = request([line(p)]);
    const placed = (await app.inject({ method: "POST", url: "/orders", payload: { request: req } })).json<{
      ref: string;
    }>();
    const { terms } = await termsFor(req, placed.ref, [p.def], QOR("0.02"));
    const id = escrowIdOf(terms);
    const sellerBefore = await balanceOf(seller.address, DENOMS.QOR.denom);
    // What QoreX signs: one bank send, nothing else.
    const sent = await sendTx(buyer, depositAddressMessages(buyer.address, terms), `mzk:ord:${placed.ref}`);
    await waitForTx(sent.txHash);
    const report = { txHash: sent.txHash, terms: escrowTermsToJson(terms) };

    // Reported without the terms, it is not recognised; with them, it is waiting at its address and does not count.
    await app.inject({ method: "POST", url: `/orders/${placed.ref}/tx`, payload: { txHash: sent.txHash } });
    expect((await order(placed.ref)).status).not.toBe("paid");
    await app.inject({ method: "POST", url: `/orders/${placed.ref}/tx`, payload: report });
    const waiting = await order(placed.ref);
    expect(waiting.status).not.toBe("paid");
    expect(waiting.escrow).toEqual([expect.objectContaining({ status: "pending", entryId: id.toLowerCase() })]);
    expect((await readEscrowEntry(id)).status).toBe("none");
    expect(await balanceOf(qorOf(escrowDepositAddress(terms)), DENOMS.QOR.denom)).toBe(QOR("0.02"));
    // A delivery refuses an order whose payment is still at its address.
    await expect(
      prepareDelivery({
        order: waiting,
        products: [p.def],
        keys: new Map([[p.def.id, { key: p.key, content: p.def.content }]]),
        discount: null,
        cardOf,
      }),
    ).rejects.toThrow(DeliveryRefused);

    // Anyone may open it (this test runs no relay, so the seller's account sends it); the money is now held.
    await openDepositAddress(terms, asOwner(seller));
    expect((await readEscrowEntry(id)).status).toBe("held");
    expect(await balanceOf(qorOf(escrowDepositAddress(terms)), DENOMS.QOR.denom)).toBe(0n);
    await app.inject({ method: "POST", url: `/orders/${placed.ref}/tx`, payload: report });
    const o = await order(placed.ref);
    expect(o.status).toBe("paid");
    expect(o.escrow).toEqual([expect.objectContaining({ status: "held", counts: true, problem: null })]);

    // The seller's device checks it on chain from the terms the order carries, delivers, and is paid on release.
    const { envelope, escrow } = await prepareDelivery({
      order: o,
      products: [p.def],
      keys: new Map([[p.def.id, { key: p.key, content: p.def.content }]]),
      discount: null,
      cardOf,
    });
    expect(escrow).toEqual([id]);
    const h = await put(envelope);
    await recordEscrowDelivery(asOwner(seller), id, `0x${h}`);
    const before = await balanceOf(seller.address, DENOMS.QOR.denom);
    await releaseEscrow(asOwner(buyer), id);
    expect((await balanceOf(seller.address, DENOMS.QOR.denom)) - before).toBe(QOR("0.02"));
    expect(before).toBeLessThanOrEqual(sellerBefore);
  }, 600_000);

  it("W8.1: terms naming another payer are refused; a short payment goes back to the buyer on opening", async () => {
    const p = await publishProduct(
      { slug: "short-loops", protection: "escrow", deliverDays: 2 },
      { v: 1, pages: [{ id: "pageone", title: "", blocks: [{ t: "text", text: "Short loops." }] }] },
    );
    const req = request([line(p)]);
    const placed = (await app.inject({ method: "POST", url: "/orders", payload: { request: req } })).json<{
      ref: string;
    }>();
    // Terms refunding the seller, paid by the buyer: the payer is not the account they refund to, so not a deposit.
    const other = await termsFor(req, placed.ref, [p.def], QOR("0.02"), seller);
    const odd = await sendTx(
      buyer,
      [msgSend(buyer.address, qorOf(escrowDepositAddress(other.terms)), DENOMS.QOR.denom, QOR("0.02"))],
      `mzk:ord:${placed.ref}`,
    );
    await waitForTx(odd.txHash);
    await app.inject({
      method: "POST",
      url: `/orders/${placed.ref}/tx`,
      payload: { txHash: odd.txHash, terms: escrowTermsToJson(other.terms) },
    });
    expect((await order(placed.ref)).escrow).toEqual([]);
    // Opening it still does only what the terms say: the escrow holds it for the account they refund to (the seller
    // here), and it never counts for this order, whoever reports it.
    await openDepositAddress(other.terms, asOwner(buyer));
    expect((await readEscrowEntry(escrowIdOf(other.terms))).status).toBe("held");
    await app.inject({
      method: "POST",
      url: `/orders/${placed.ref}/tx`,
      payload: { txHash: odd.txHash, terms: escrowTermsToJson(other.terms) },
    });
    expect((await order(placed.ref)).escrow).toEqual([]);
    expect((await order(placed.ref)).status).not.toBe("paid");

    // Less than the terms' amount: on opening, nothing enters the escrow and all of it returns to the buyer.
    const { terms } = await termsFor(req, placed.ref, [p.def], QOR("0.02"));
    const short = await sendTx(
      buyer,
      [msgSend(buyer.address, qorOf(escrowDepositAddress(terms)), DENOMS.QOR.denom, QOR("0.01"))],
      `mzk:ord:${placed.ref}`,
    );
    await waitForTx(short.txHash);
    await app.inject({
      method: "POST",
      url: `/orders/${placed.ref}/tx`,
      payload: { txHash: short.txHash, terms: escrowTermsToJson(terms) },
    });
    expect((await order(placed.ref)).status).not.toBe("paid");
    const buyerBefore = await balanceOf(buyer.address, DENOMS.QOR.denom);
    await openDepositAddress(terms, asOwner(seller));
    expect((await readEscrowEntry(escrowIdOf(terms))).status).toBe("none");
    expect(await balanceOf(buyer.address, DENOMS.QOR.denom)).toBe(buyerBefore + QOR("0.01"));
    expect((await order(placed.ref)).status).not.toBe("paid");

    // Opened after its delivery time: the escrow refuses it, the address returns it all, and the order says so
    // (and stops asking the keeper to open it).
    const late = (await termsFor(req, placed.ref, [p.def], QOR("0.02"))).terms;
    late.deliverBy = (await chainNow()) + 20n;
    const lateSent = await sendTx(buyer, depositAddressMessages(buyer.address, late), `mzk:ord:${placed.ref}`);
    await waitForTx(lateSent.txHash);
    const lateReport = { txHash: lateSent.txHash, terms: escrowTermsToJson(late) };
    await app.inject({ method: "POST", url: `/orders/${placed.ref}/tx`, payload: lateReport });
    expect((await order(placed.ref)).escrow).toEqual([
      expect.objectContaining({ entryId: escrowIdOf(late).toLowerCase(), status: "pending", counts: false }),
    ]);
    while ((await chainNow()) <= late.deliverBy) await new Promise((r) => setTimeout(r, 2000));
    const back = await balanceOf(buyer.address, DENOMS.QOR.denom);
    await openDepositAddress(late, asOwner(seller));
    expect((await readEscrowEntry(escrowIdOf(late))).status).toBe("none");
    expect(await balanceOf(buyer.address, DENOMS.QOR.denom)).toBe(back + QOR("0.02"));
    await app.inject({ method: "POST", url: `/orders/${placed.ref}/tx`, payload: lateReport });
    const after = await order(placed.ref);
    expect(after.escrow).toEqual([expect.objectContaining({ status: "returned" })]);
    expect(after.status).not.toBe("paid");
  }, 600_000);

  it("W8.1: an announced address is found and stored by the keeper's watch, with no report from the buyer", async () => {
    const p = await publishProduct(
      { slug: "watched-loops", protection: "escrow", deliverDays: 2 },
      { v: 1, pages: [{ id: "pageone", title: "", blocks: [{ t: "text", text: "Watched loops." }] }] },
    );
    const req = request([line(p)]);
    const placed = (await app.inject({ method: "POST", url: "/orders", payload: { request: req } })).json<{
      ref: string;
    }>();
    const { terms } = await termsFor(req, placed.ref, [p.def], QOR("0.02"));
    const announce = (t: EscrowTerms) =>
      app.inject({
        method: "POST",
        url: `/orders/${placed.ref}/escrow-address`,
        payload: { terms: escrowTermsToJson(t) },
      });
    // Only terms that could pay this order are noted.
    expect((await announce({ ...terms, seller: evmAddressOf(buyer.address) })).statusCode).toBe(400);
    expect((await announce({ ...terms, orderRef: escrowOrderRef("zzzzzzzzzzzzzzzzzzzzzz") })).statusCode).toBe(400);
    expect((await announce({ ...terms, token: escrowToken("fUSD") })).statusCode).toBe(400);
    const ok = await announce(terms);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json<{ address: string }>().address).toBe(escrowDepositAddress(terms));

    // The buyer pays and closes the tab: nothing is reported.
    const sent = await sendTx(buyer, depositAddressMessages(buyer.address, terms), `mzk:ord:${placed.ref}`);
    await waitForTx(sent.txHash);
    expect((await order(placed.ref)).escrow).toEqual([]);
    const { db: d, sql: q } = makeDb(DB);
    try {
      // The watch reads every announced address not yet opened (earlier tests' too); this payment must be among them.
      for (let i = 0; i < 20 && (await order(placed.ref)).escrow.length === 0; i++) {
        await watchDepositAddresses(d, 0);
        if ((await order(placed.ref)).escrow.length === 0) await new Promise((r) => setTimeout(r, 2000));
      }
    } finally {
      await q.end();
    }
    expect((await order(placed.ref)).escrow).toEqual([
      expect.objectContaining({ status: "pending", txHash: sent.txHash.toUpperCase() }),
    ]);
    await openDepositAddress(terms, asOwner(seller));
    await app.inject({ method: "POST", url: `/orders/${placed.ref}/tx`, payload: { txHash: sent.txHash } });
    // Reported without terms after the keeper stored it: the stored row is refreshed from the chain.
    const o = await order(placed.ref);
    expect(o.status).toBe("paid");
    expect(o.escrow).toEqual([expect.objectContaining({ status: "held", counts: true })]);

    // A second send after it was opened: the watch reports it, and opening again returns it to the buyer.
    const at = qorOf(escrowDepositAddress(terms));
    const again = await sendTx(buyer, [msgSend(buyer.address, at, DENOMS.QOR.denom, QOR("0.005"))], "");
    await waitForTx(again.txHash);
    const { db: d2, sql: q2 } = makeDb(DB);
    try {
      await q2`update escrow_address_intents set checked_at = to_timestamp(0)`;
      let strays: EscrowTerms[] = [];
      for (let i = 0; i < 20 && strays.length === 0; i++) {
        strays = (await watchDepositAddresses(d2, 0)).strays;
        if (strays.length === 0) await new Promise((r) => setTimeout(r, 2000));
      }
      expect(strays.map(escrowIdOf)).toContain(escrowIdOf(terms));
    } finally {
      await q2.end();
    }
    const back = await balanceOf(buyer.address, DENOMS.QOR.denom);
    await openDepositAddress(terms, asOwner(seller));
    expect(await balanceOf(buyer.address, DENOMS.QOR.denom)).toBe(back + QOR("0.005"));
    expect(await balanceOf(at, DENOMS.QOR.denom)).toBe(0n);
    expect((await readEscrowEntry(escrowIdOf(terms))).status).toBe("held");
  }, 600_000);
});

describe("shop: fixes found while mapping the shop for the escrow (ARCHITECTURE 8s, W7.4)", () => {
  const order = (ref: string) =>
    app
      .inject({ url: `/orders/${ref}` })
      .then((r) => r.json<DeliverableOrder & { status: string; slotTaken: boolean; refunded: string }>());
  const sqlRun = async (run: (sql: import("postgres").Sql) => Promise<unknown>) => {
    const postgres = (await import("postgres")).default;
    const sql = postgres(DB);
    try {
      await run(sql);
    } finally {
      await sql.end();
    }
  };

  it("a payment in two parts is delivered: the deliverer adds the parts up from the chain", async () => {
    const p = await publishProduct(
      { slug: "two-parts" },
      { v: 1, pages: [{ id: "pageone", title: "", blocks: [{ t: "text", text: "Two parts." }] }] },
    );
    const req = request([line(p)]);
    const placed = (await app.inject({ method: "POST", url: "/orders", payload: { request: req } })).json<{
      ref: string;
    }>();
    for (const part of [QOR("0.01"), QOR("0.01")]) {
      const tx = await pay(part, placed.ref);
      await app.inject({ method: "POST", url: `/orders/${placed.ref}/tx`, payload: { txHash: tx } });
    }
    const o = await order(placed.ref);
    expect(o.status).toBe("paid");
    expect(o.paymentTxs?.now).toHaveLength(2);
    const { envelope } = await prepareDelivery({
      order: o,
      products: [p.def],
      keys: new Map([[p.def.id, { key: p.key, content: p.def.content }]]),
      discount: null,
      cardOf,
    });
    expect(envelope.length).toBeGreaterThan(0);
  }, 300_000);

  it("refunds add up: a part leaves the order open, the rest closes it, the same transaction counts once", async () => {
    const p = await publishProduct(
      { slug: "refund-parts" },
      { v: 1, pages: [{ id: "pageone", title: "", blocks: [{ t: "text", text: "Refund parts." }] }] },
    );
    const placed = (
      await app.inject({ method: "POST", url: "/orders", payload: { request: request([line(p)]) } })
    ).json<{
      ref: string;
    }>();
    const tx = await pay(QOR("0.02"), placed.ref);
    await app.inject({ method: "POST", url: `/orders/${placed.ref}/tx`, payload: { txHash: tx } });
    const back = async (amount: bigint) => {
      const r = await sendTx(
        seller,
        [msgSend(seller.address, buyer.address, DENOMS.QOR.denom, amount)],
        `mzk:ord:${refundRef(placed.ref)}`,
      );
      await waitForTx(r.txHash);
      return r.txHash;
    };
    const report = async (txHash: string) =>
      (
        await app.inject({
          method: "POST",
          url: `/orders/${placed.ref}/refund`,
          headers: await auth(seller),
          payload: { txHash },
        })
      ).json<{ status: string; refunded: string }>();
    const half = await back(QOR("0.01"));
    expect(await report(half)).toMatchObject({ status: "paid", refunded: QOR("0.01").toString() });
    expect(await report(half)).toMatchObject({ status: "paid", refunded: QOR("0.01").toString() });
    expect(await report(await back(QOR("0.01")))).toMatchObject({
      status: "refunded",
      refunded: QOR("0.02").toString(),
    });
    expect((await order(placed.ref)).status).toBe("refunded");
  }, 300_000);

  it("a code at its last use: the order holding it is not counted against itself when it is delivered", async () => {
    await app.inject({
      method: "PUT",
      url: "/owner/discounts",
      headers: await auth(seller),
      payload: {
        id: "dislastone",
        code: "LASTONE",
        percent: 10,
        amountOff: null,
        token: null,
        productIds: [],
        maxUses: 1,
        expiresAt: null,
      },
    });
    const p = await publishProduct(
      { slug: "last-code" },
      { v: 1, pages: [{ id: "pageone", title: "", blocks: [{ t: "text", text: "Last code." }] }] },
    );
    const placed = (
      await app.inject({
        method: "POST",
        url: "/orders",
        payload: { request: request([line(p)], { discountCode: "LASTONE" }) },
      })
    ).json<{ ref: string; dueNow: string }>();
    await pay(BigInt(placed.dueNow), placed.ref).then((tx) =>
      app.inject({ method: "POST", url: `/orders/${placed.ref}/tx`, payload: { txHash: tx } }),
    );
    const check = (ref?: string) =>
      app.inject({
        method: "POST",
        url: "/discounts/check",
        payload: { seller: seller.address, code: "LASTONE", token: "QOR", ...(ref ? { ref } : {}) },
      });
    // A new buyer may not use it any more; the delivery of the order that used it still may.
    expect((await check()).statusCode).toBe(404);
    expect((await check(placed.ref)).statusCode).toBe(200);
  }, 300_000);

  it("a late payment for a call whose time someone else booked meanwhile is marked, never booked twice", async () => {
    const p = await publishProduct(
      {
        slug: "late-call",
        kind: "call",
        content: null,
        price: { token: "QOR", amount: QOR("0.02").toString(), pwyw: null },
        booking: {
          minutes: 30,
          timezone: "UTC",
          hours: [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, from: 0, to: 1440 })),
          place: "Mizuhiki room",
        },
      },
      null,
    );
    const slot = new Date(Date.UTC(2031, 2, 3, 9, 0)).toISOString();
    // A clean slate: one network address may hold three unpaid orders of scarce products, and earlier tests left some.
    await sqlRun(
      (sql) =>
        sql`update orders set expires_at = now() - interval '1 second' where seller = ${seller.address} and status = 'awaiting'`,
    );
    const late = (
      await app.inject({ method: "POST", url: "/orders", payload: { request: request([line(p, { slot })]) } })
    ).json<{ ref: string }>();
    // Its hold ends unpaid: the slot is released, and someone else books and pays for the same time.
    await sqlRun((sql) => sql`update orders set expires_at = now() - interval '1 second' where ref = ${late.ref}`);
    expect((await order(late.ref)).status).toBe("expired");
    const other = (
      await app.inject({
        method: "POST",
        url: "/orders",
        payload: {
          request: request([line(p, { slot })], { nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(16))) }),
        },
      })
    ).json<{ ref: string }>();
    expect(other.ref).toMatch(/^[A-Za-z0-9_-]{22}$/);
    // The first buyer pays late: the money counts, the time does not come back to them.
    const tx = await pay(QOR("0.02"), late.ref);
    await app.inject({ method: "POST", url: `/orders/${late.ref}/tx`, payload: { txHash: tx } });
    const o = await order(late.ref);
    expect(o.status).toBe("paid");
    expect(o.slotTaken).toBe(true);
    expect(
      (await app.inject({ url: `/products/${seller.name}/late-call` })).json<{ booked: string[] }>().booked,
    ).toEqual([slot]);
  }, 300_000);
});
