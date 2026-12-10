/**
 * The Shop on this device (spec 5.11, ARCHITECTURE 8b).
 *
 * Seller: a product is a working copy sealed to the owner (editor state, the
 * content page and the product key K). Publishing seals the content page under
 * K, signs the public record with the owner's hybrid key and, for "Instant
 * delivery" only, seals K to the helper. The seller's device delivers paid
 * orders: it checks the payment on QoreChain and seals K to the buyer.
 *
 * Buyer: an order request binds the recipient key; the payment carries
 * `mzk:ord:<ref>`. A buyer without an account gets a 12-word buyer key made
 * here (never registered on chain). Purchases open on the device: the delivery
 * envelope gives K, K opens the content page, file keys inside it open files.
 */
import {
  CHAIN_ID,
  ContentSchema,
  ProductDefSchema,
  Purpose,
  BUYER_PHRASE_WORDS,
  ab,
  canonicalJson,
  formatAmount,
  fromBase64Url,
  fromUtf8,
  newPhrase,
  newProductKey,
  normalizePhrase,
  openContent,
  openItem,
  orderRef,
  publicRecipient,
  randomBytes,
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
  verifyRecord,
  type Content,
  type Discount,
  type OrderRequest,
  type ProductDef,
  deliverByFor,
  escrowPlanFor,
  type EscrowPlan,
  type ProductKind,
  type RecipientCard,
  type ShopToken,
  type Signed,
} from "@mizuhiki/core";
import { deriveSealKeys, type SealKeyPair } from "@qorechain/qoreseal";
import {
  DeliveryRefused,
  denomBySymbol,
  msgSend,
  pqKeyOnChain,
  prepareDelivery,
  recordEscrowFirst,
  readEscrowEntry,
  refundEscrow,
  CONTRACTS,
  ZERO_ADDRESS,
  chainNow,
  escrowDepositAddress,
  escrowIdOf,
  escrowTermsToJson,
  escrowOrderRef,
  escrowToken,
  evmAddressOf,
  secretHashOf,
  type EscrowTerms,
  resolveOwner,
  sendTx,
  waitForTx,
  assertOwnsName,
  isUnreachable,
} from "@mizuhiki/chain";
import type { Hex } from "viem";
import type { Account } from "@/account/AccountProvider";
import { rememberEscrow } from "./buyer/store";
import { api, ApiFailure } from "@/lib/api";
import { idb } from "@/lib/idb";
import { cardOf } from "@/lib/send";
import type { PreparedPayment } from "@/lib/pay";
import { failureText } from "@/lib/failure";

export type Tokened = Account & { token: string };
export const withToken = (account: Account, token: string): Tokened => ({ ...account, token });
const T = (a: Tokened) => ({ token: a.token });

// ---- shapes from the API -------------------------------------------------------------------

export interface OwnerProduct {
  id: string;
  slug: string;
  kind: ProductKind;
  status: "draft" | "published" | "unpublished";
  version: number;
  record: Signed<ProductDef> | null;
  draftEnvelope: string;
  agentEnvelope: string | null;
  sales: number;
  revenue: string;
  updatedAt: string;
}

export interface PublicProduct {
  record: Signed<ProductDef>;
  status: string;
  /** Sales count, when the seller shows it. */
  sales: number | null;
  /** Left in stock (total limit), or null for no limit. */
  left: number | null;
  versionsLeft: Record<string, number | null>;
  rating: { average: number | null; count: number };
  reviews: { rating: number; text: string; at: string }[];
  /** Call slots already taken (UTC ISO). */
  booked: string[];
}

export type OrderStatus = "awaiting" | "in_progress" | "paid" | "delivered" | "refunded" | "expired";
export interface OrderView {
  ref: string;
  seller: string;
  request: OrderRequest;
  /** The signed product records this order was priced with. */
  records: Signed<ProductDef>[];
  token: ShopToken;
  total: string;
  dueNow: string;
  dueLater: string;
  status: OrderStatus;
  payer: string | null;
  depositTx: string | null;
  balanceTx: string | null;
  refundTx: string | null;
  delivery: string | null;
  deliveredBy: string | null;
  balanceRequested: boolean;
  /** Paid after its hold ended, and its call time was booked by someone else meanwhile. */
  slotTaken?: boolean;
  /** What the seller has sent back so far from their wallet, base units. */
  refunded?: string;
  createdAt: string;
  paidAt: string | null;
  deliveredAt: string | null;
  expiresAt: string;
  payTo: string;
  memo: string;
  /** The order's payments into the shop escrow (ARCHITECTURE 8s, W7.4), as the server last read them. */
  escrow?: EscrowEntryView[];
  /** The escrow the order may be paid into, as the server names it (checked against this app's own record). */
  escrowContract?: string;
}

export interface EscrowEntryView {
  txHash: string;
  entryId: string;
  part: "deposit" | "rest";
  /**
   * "pending": paid to the order's one-time deposit address, not in the escrow yet; "returned": that address sent it
   * back to the buyer when opened (W8.1).
   */
  status: "held" | "delivered" | "refunded" | "released" | "pending" | "returned";
  amount: string;
  held: string;
  deliverBy: number;
  refundUntil: number;
  refundTo: string;
  deliverer: string;
  /** Whether the deposit's terms honour the order's offer; one that does not, does not pay for the order. */
  counts: boolean;
  problem: string | null;
  /** How it was paid: by the buyer's own deposit call, or to a one-time deposit address (W8.1). */
  via?: "call" | "address";
  /** For a deposit-address payment: its terms, as JSON (escrowTermsFromJson). */
  terms?: Record<string, string>;
}

export interface DiscountRow {
  id: string;
  code: string;
  percent: number | null;
  amountOff: string | null;
  token: ShopToken | null;
  productIds: string[];
  maxUses: number | null;
  uses: number;
  expiresAt: string | null;
  active: boolean;
}

// ---- seller: the working copy ----------------------------------------------------------------

/** What the editor works on. Sealed to the owner only; holds the product key. */
export interface ProductDraft {
  v: 1;
  /** The record being edited (unsigned). `version` is the last published one; publish signs version + 1. */
  def: ProductDef;
  content: Content;
  /** base64url product key K. */
  key: string;
  savedAt: string;
}

export const newId = (prefix: string) => `${prefix}${toHex(randomBytes(8))}`;

export function newDraft(args: {
  owner: string;
  name: string;
  kind: ProductKind;
  title: string;
  token: ShopToken;
  amount: bigint;
}): ProductDraft {
  const id = newId("pr");
  const def = ProductDefSchema.parse({
    v: 1,
    id,
    owner: args.owner,
    name: args.name,
    slug: slugify(args.title) || id.slice(2, 10),
    kind: args.kind,
    title: args.title,
    price: {
      token: args.token,
      amount: args.amount.toString(),
      pwyw: args.kind === "tip" ? { min: args.amount.toString(), suggested: args.amount.toString() } : null,
    },
    cta: args.kind === "call" ? "Book a time" : args.kind === "tip" ? "Support" : "I want this!",
    commission: args.kind === "commission" ? { depositPercent: 50 } : null,
    // New products hold the buyer's payment in the escrow until delivery (ARCHITECTURE 8s, W7.4); a tip has nothing
    // to deliver, so it goes straight to the seller. Commissions get a month; a call is due a day after it happens.
    protection: args.kind === "tip" ? "direct" : "escrow",
    deliverDays: args.kind === "commission" ? 30 : args.kind === "call" ? 1 : 3,
    booking:
      args.kind === "call"
        ? {
            minutes: 30,
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            hours: [1, 2, 3, 4, 5].map((day) => ({ day, from: 600, to: 1020 })),
            place: "",
          }
        : null,
    version: 1,
    updatedAt: new Date().toISOString(),
  });
  return {
    v: 1,
    // A never-published product carries version 0 so the first publish signs version 1.
    def: { ...def, version: 0 },
    content: { v: 1, pages: [{ id: newId("pg"), title: "", blocks: [{ t: "text", text: "" }] }] },
    key: toBase64Url(newProductKey()),
    savedAt: new Date().toISOString(),
  };
}

export function slugify(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

export function sealDraft(account: Account, d: ProductDraft): { envelope: Uint8Array; hash: string } {
  const s = sealItem({
    purpose: Purpose.product(d.def.id),
    readers: [publicRecipient(account.keys.seal)],
    plaintext: utf8(JSON.stringify({ ...d, savedAt: new Date().toISOString() })),
    context: "draft",
  });
  return { envelope: s.envelope, hash: s.hash };
}

export async function openDraft(account: Account, p: OwnerProduct): Promise<ProductDraft> {
  const env = await api.blob(p.draftEnvelope);
  const d = JSON.parse(
    fromUtf8(openItem({ purpose: Purpose.product(p.id), envelope: env, keys: account.keys.seal, context: "draft" })),
  ) as ProductDraft;
  return { ...d, content: ContentSchema.parse(d.content) };
}

export async function listMyProducts(a: Tokened): Promise<OwnerProduct[]> {
  return (await api.get<{ products: OwnerProduct[] }>("/owner/products", T(a))).products;
}

/** The sealed file pieces a content page points at, so the server keeps them with the product. */
export const contentChunks = (c: Content): string[] => [
  ...new Set(
    c.pages.flatMap((p) =>
      p.blocks.flatMap((b) =>
        b.t === "file" && Array.isArray(b.file.chunks)
          ? (b.file.chunks as unknown[]).filter((h): h is string => typeof h === "string" && /^[0-9a-f]{64}$/.test(h))
          : [],
      ),
    ),
  ),
];

/**
 * Save the working copy (nothing public changes). Pass the product's current
 * `agentEnvelope` so a published "Instant delivery" product keeps its helper copy.
 */
export async function saveDraft(a: Tokened, d: ProductDraft, agentEnvelope: string | null = null): Promise<void> {
  const s = sealDraft(a, d);
  await api.put("/blobs", s.envelope, T(a));
  await api.put(
    "/products",
    {
      id: d.def.id,
      slug: d.def.slug,
      kind: d.def.kind,
      draftEnvelope: s.hash,
      agentEnvelope,
      files: contentChunks(d.content),
    },
    T(a),
  );
}

/** The delivery helper this Mizuhiki offers for "Instant delivery", if any. */
export const offeredHelper = async (): Promise<string | null> =>
  (await api.get<{ address: string | null }>("/shop/helper")).address;

/** Problems that stop publishing, in plain words (empty = ready). */
export function publishProblems(d: ProductDraft): string[] {
  const out: string[] = [];
  const def = d.def;
  if (!def.title.trim()) out.push("Give the product a name.");
  if (!/^[a-z0-9-]{1,48}$/.test(def.slug)) out.push("The link may use lowercase letters, numbers and dashes.");
  if (
    !["tip", "commission", "call", "bundle"].includes(def.kind) &&
    !d.content.pages.some((p) => p.blocks.some((b) => (b.t === "text" ? b.text.trim() : true)))
  )
    out.push("Add what the buyer gets in Content.");
  if (def.kind === "bundle" && (def.bundle?.productIds.length ?? 0) < 2)
    out.push("A bundle needs two or more of your published products.");
  if (def.kind === "call" && (def.booking?.hours.length ?? 0) === 0) out.push("Add the hours people can book.");
  if (def.price.pwyw && BigInt(def.price.pwyw.suggested) < BigInt(def.price.pwyw.min))
    out.push("The suggested amount must be at least the minimum.");
  if (def.delivery === "instant" && !def.agent) out.push("Instant delivery needs a helper's address.");
  return out;
}

/** Seal the content, sign the record (version + 1) and publish it. Returns the new working copy. */
export async function publish(
  a: Tokened,
  d: ProductDraft,
  onStep: (s: "content" | "sign" | "upload") => void = () => undefined,
): Promise<ProductDraft> {
  const problems = publishProblems(d);
  if (problems.length) throw new Error(problems[0]);
  const key = fromBase64Url(d.key);
  onStep("content");
  const hasContent = d.content.pages.some((p) => p.blocks.some((b) => (b.t === "text" ? b.text.trim() : true)));
  let content: string | null = null;
  if (hasContent) {
    const blob = await sealContent(key, d.def.id, d.content);
    content = (await api.put<{ hash: string }>("/blobs", blob, T(a))).hash;
  }
  let agentEnvelope: string | null = null;
  if (d.def.delivery === "instant" && d.def.agent) {
    const recipient = await resolveOwner(d.def.agent, await cardOf(d.def.agent));
    const s = sealItem({
      purpose: Purpose.product(d.def.id),
      readers: [recipient],
      plaintext: utf8(JSON.stringify({ key: d.key, content })),
      context: "agent",
    });
    agentEnvelope = (await api.put<{ hash: string }>("/blobs", s.envelope, T(a))).hash;
  }
  onStep("sign");
  const def = ProductDefSchema.parse({
    ...d.def,
    content,
    version: d.def.version + 1,
    updatedAt: new Date().toISOString(),
  });
  const record = signRecord({
    kind: "product",
    body: def,
    signer: a.owner.address,
    classical: a.keys.classical,
    pq: a.keys.pq,
  });
  const next: ProductDraft = { ...d, def };
  const s = sealDraft(a, next);
  onStep("upload");
  await api.put("/blobs", s.envelope, T(a));
  await api.put(
    "/products",
    {
      id: def.id,
      slug: def.slug,
      kind: def.kind,
      draftEnvelope: s.hash,
      agentEnvelope,
      publish: record,
      files: contentChunks(d.content),
    },
    T(a),
  );
  return next;
}

export const setProductStatus = (a: Tokened, id: string, status: "published" | "unpublished") =>
  api.patch(`/owner/products/${id}`, { status }, T(a));
export const deleteProduct = (a: Tokened, id: string) => api.del(`/owner/products/${id}`, T(a));

/** Public images (covers, thumbnails): the same media store pages use. */
export async function uploadImage(a: Tokened, file: File): Promise<{ hash: string; type: string }> {
  return api.put<{ hash: string; type: string }>("/media", new Uint8Array(await file.arrayBuffer()), T(a));
}

// ---- seller: discounts -------------------------------------------------------------------------

export const listDiscounts = async (a: Tokened) =>
  (await api.get<{ discounts: DiscountRow[] }>("/owner/discounts", T(a))).discounts;
export const saveDiscount = (a: Tokened, d: Omit<DiscountRow, "uses">) => api.put("/owner/discounts", d, T(a));
export const deleteDiscount = (a: Tokened, id: string) => api.del(`/owner/discounts/${id}`, T(a));

// ---- seller: orders and delivery -----------------------------------------------------------------

export const listSales = async (a: Tokened) => (await api.get<{ orders: OrderView[] }>("/owner/orders", T(a))).orders;
export const requestBalance = (a: Tokened, ref: string) => api.post(`/orders/${ref}/balance`, {}, T(a));

/**
 * Deliver every paid order this device can: the seller's own device by default.
 * Returns what happened per order, in plain words.
 */
export async function deliverPaid(
  a: Tokened,
  orders: OrderView[],
  mine: OwnerProduct[],
): Promise<{ ref: string; ok: boolean; why?: string }[]> {
  const waiting = orders.filter((o) => o.status === "paid" && !o.delivery);
  if (waiting.length === 0) return [];
  const keys = new Map<string, { key: Uint8Array; content: string | null }>();
  for (const p of mine) {
    try {
      const d = await openDraft(a, p);
      keys.set(p.id, { key: fromBase64Url(d.key), content: null });
    } catch {
      // A product whose working copy does not open here cannot be delivered from this device.
    }
  }
  const discounts = await listDiscounts(a).catch(() => [] as DiscountRow[]);
  const out: { ref: string; ok: boolean; why?: string }[] = [];
  for (const o of waiting) {
    try {
      // Price with the records the buyer saw, each checked against this seller's key on chain.
      const products: ProductDef[] = [];
      for (const r of o.records) {
        const def = await verifyProduct(r);
        if (def.owner !== a.owner.address) throw new DeliveryRefused("This order names a product that is not yours.");
        products.push(def);
      }
      const code = o.request.discountCode?.trim().toUpperCase();
      const d = code ? discounts.find((x) => x.code === code) : undefined;
      if (code && !d) throw new DeliveryRefused(`The discount code ${code} is not one of yours. Nothing was sealed.`);
      const discount: Discount | null = d
        ? { percent: d.percent, amountOff: d.amountOff, productIds: d.productIds }
        : null;
      // Each product key goes out with the content hash of the record the buyer bought.
      const forOrder = new Map(
        [...keys].map(([id, k]) => [id, { key: k.key, content: products.find((p) => p.id === id)?.content ?? null }]),
      );
      const { envelope, escrow } = await prepareDelivery({
        order: o,
        products,
        keys: forOrder,
        discount,
        cardOf,
        current: mine.flatMap((p) => (p.record ? [p.record.body] : [])),
      });
      // A payment held by the escrow: the delivery is recorded on the contract first (ARCHITECTURE 8s, W7.4), with the
      // sealed envelope's hash; only then is the envelope handed over.
      const h = sha256Hex(envelope);
      await recordEscrowFirst(a.owner, escrow, h);
      const stored = (await api.put<{ hash: string }>("/blobs", envelope, T(a))).hash;
      if (stored !== h)
        throw new Error("The server stored something other than what was sealed. Nothing was delivered.");
      await api.post(`/orders/${o.ref}/deliver`, { envelope: h }, T(a));
      out.push({ ref: o.ref, ok: true });
    } catch (e) {
      out.push({
        ref: o.ref,
        ok: false,
        why: failureText(e, "This order could not be sealed here."),
      });
    }
  }
  return out;
}

/** A refund: the seller sends the money back from their own wallet with the order's refund memo, then records it. */
export async function refund(
  a: Tokened,
  o: OrderView,
  amount: bigint,
  onStage: (s: "signing" | "submitted" | "confirmed") => void,
): Promise<string> {
  if (!o.payer) throw new Error("This order has no payer on record.");
  // A payment the escrow still holds is given back by the contract, signed with the seller's key (ARCHITECTURE 8s,
  // W7.4): it goes to the buyer's refund address, and the contract keeps the count. The entry is read on both nodes.
  const held = (o.escrow ?? []).filter((e) => e.counts && (e.status === "held" || e.status === "delivered"));
  if (held.length > 0) {
    let left = amount;
    let last = "";
    onStage("signing");
    for (const e of held) {
      if (left === 0n) break;
      const entry = await readEscrowEntry(e.entryId as Hex);
      if (entry.status !== "held" && entry.status !== "delivered") continue;
      const part = left < entry.held ? left : entry.held;
      if (part === 0n) continue;
      last = (await refundEscrow(a.owner, e.entryId as Hex, part)).txHash;
      left -= part;
      onStage("submitted");
      await api.post(`/orders/${o.ref}/refund`, { txHash: last }, T(a));
    }
    if (!last) throw new Error("The escrow no longer holds this payment. Nothing was sent.");
    onStage("confirmed");
    return last;
  }
  const denom = denomBySymbol(o.token);
  if (!denom) throw new Error("Unknown token.");
  onStage("signing");
  const sent = await sendTx(
    a.owner,
    [msgSend(a.owner.address, o.payer, denom.denom, amount)],
    `mzk:ord:${refundRef(o.ref)}`,
  );
  onStage("submitted");
  await waitForTx(sent.txHash);
  onStage("confirmed");
  await api.post(`/orders/${o.ref}/refund`, { txHash: sent.txHash }, T(a));
  return sent.txHash;
}

// ---- public: product records -------------------------------------------------------------------

/** Fetch and verify a product against its owner's key on QoreChain. */
export async function loadProduct(name: string, slug: string): Promise<PublicProduct & { def: ProductDef }> {
  const p = await api.get<PublicProduct>(`/products/${encodeURIComponent(name)}/${encodeURIComponent(slug)}`);
  return { ...p, def: await verifyProduct(p.record, name) };
}

// Chain reads behind product checks, kept for a minute: a shop of a hundred products is one owner and one key,
// not two hundred round trips.
const CHAIN_TTL = 60_000;
const ownerReads = new Map<string, { at: number; v: Promise<void> }>();
const keyReads = new Map<string, { at: number; v: Promise<Uint8Array> }>();
function once<T>(m: Map<string, { at: number; v: Promise<T> }>, key: string, load: () => Promise<T>): Promise<T> {
  const hit = m.get(key);
  if (hit && Date.now() - hit.at < CHAIN_TTL) return hit.v;
  const v = load().catch((e: unknown) => {
    m.delete(key);
    throw e;
  });
  m.set(key, { at: Date.now(), v });
  return v;
}
const sellerKey = (signer: string) =>
  once(keyReads, signer, async () => {
    const pq = await pqKeyOnChain(signer);
    if (!pq.registered || !pq.publicKey || !pq.possessionProven)
      throw new Error("The seller's key is not on QoreChain, so this product cannot be checked.");
    return pq.publicKey;
  });

/** Verify a product record; with `name`, also that QoreChain says that name belongs to its signer. */
export async function verifyProduct(record: Signed<ProductDef>, name?: string): Promise<ProductDef> {
  if (name) await once(ownerReads, `${name} ${record.signer}`, () => assertOwnsName(name, record.signer));
  const body = verifyRecord(record, {
    kind: "product",
    signer: record.signer,
    pqPublicKey: await sellerKey(record.signer),
  });
  const def = ProductDefSchema.parse(body);
  if (def.owner !== record.signer) throw new Error("This product is signed by someone other than its seller.");
  return def;
}

export async function loadShop(name: string): Promise<{ def: ProductDef; rating: PublicProduct["rating"] }[]> {
  const r = await api.get<{ products: { record: Signed<ProductDef>; rating: PublicProduct["rating"] }[] }>(
    `/shop/${encodeURIComponent(name)}`,
  );
  // QoreChain is asked who holds the name, and for that account's key, once; each signature is then checked here.
  const out: { def: ProductDef; rating: PublicProduct["rating"] }[] = [];
  for (const p of r.products) {
    try {
      out.push({ def: await verifyProduct(p.record, name), rating: p.rating });
    } catch (e) {
      // A product that does not verify is not shown; QoreChain not answering is an error for the whole shop.
      if (isUnreachable(e)) throw e;
    }
  }
  return out;
}

export async function checkDiscount(seller: string, code: string, token: ShopToken): Promise<Discount | null> {
  try {
    return (await api.post<{ discount: Discount }>("/discounts/check", { seller, code, token })).discount;
  } catch (e) {
    if (e instanceof ApiFailure && e.status === 404) return null;
    throw e;
  }
}

// ---- buyer keys (no account) -------------------------------------------------------------------

export interface BuyerKey {
  phrase: string;
  keys: SealKeyPair;
  /** SHA-256 of the public parts: how the library finds its purchases. */
  hash: string;
  recipient: { kind: "key"; mlkem: string; x25519: string };
}

export function buyerKeyFrom(phraseInput: string): BuyerKey {
  const phrase = normalizePhrase(phraseInput);
  const keys = deriveSealKeys({ mnemonic: phrase, index: 0 });
  const mlkem = toHex(keys.mlkemPublicKey);
  const x25519 = toHex(keys.x25519PublicKey);
  return {
    phrase,
    keys,
    hash: sha256Hex(utf8(canonicalJson({ mlkem, x25519 }))),
    recipient: { kind: "key", mlkem, x25519 },
  };
}
export const newBuyerKey = (): BuyerKey => buyerKeyFrom(newPhrase(BUYER_PHRASE_WORDS));

/**
 * Buyer keys stay on this device, wrapped by a browser key that cannot be
 * exported (so a copied database is useless elsewhere). The 12 words are the way back on another device.
 */
async function deviceWrapKey(): Promise<CryptoKey> {
  const existing = await idb.get<CryptoKey>("shop:wrap").catch(() => undefined);
  if (existing) return existing;
  const k = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  await idb.set("shop:wrap", k);
  return k;
}
export async function rememberBuyerKey(k: BuyerKey): Promise<void> {
  const wrap = await deviceWrapKey();
  const all = await buyerKeyRecords();
  if (all.some((x) => x.hash === k.hash)) return;
  const iv = randomBytes(12);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: ab(iv) }, wrap, ab(utf8(k.phrase))));
  await idb.set("shop:buyer-keys", [...all, { hash: k.hash, iv, ct }]);
}
async function buyerKeyRecords(): Promise<{ hash: string; iv: Uint8Array; ct: Uint8Array }[]> {
  return (
    (await idb.get<{ hash: string; iv: Uint8Array; ct: Uint8Array }[]>("shop:buyer-keys").catch(() => undefined)) ?? []
  );
}
export async function buyerKeys(): Promise<BuyerKey[]> {
  const wrap = await deviceWrapKey().catch(() => null);
  if (!wrap) return [];
  const out: BuyerKey[] = [];
  for (const r of await buyerKeyRecords()) {
    try {
      out.push(
        buyerKeyFrom(
          fromUtf8(new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: ab(r.iv) }, wrap, ab(r.ct)))),
        ),
      );
    } catch {
      // Unreadable here (storage from another browser profile); the 12 words still work.
    }
  }
  return out;
}
export async function forgetBuyerKey(hash: string): Promise<void> {
  await idb.set(
    "shop:buyer-keys",
    (await buyerKeyRecords()).filter((r) => r.hash !== hash),
  );
}

// ---- buyer: ordering and paying ----------------------------------------------------------------

/**
 * The review secret is derived from the recipient's own sealing seed and the order nonce,
 * so the buyer can review from any device that holds the same key.
 */
export function reviewSecret(seal: SealKeyPair, nonce: string): string {
  return sha256Hex(new Uint8Array([...seal.seed, ...utf8(`mzk:review-secret:${nonce}`)]));
}

export function newNonce(): string {
  return toBase64Url(randomBytes(16));
}

export interface Checkout {
  seller: string;
  token: ShopToken;
  lines: OrderRequest["lines"];
  /** Who it is sealed to: the buyer's account, a buyer key, or a gift's receiver. */
  recipient: OrderRequest["recipient"];
  gift: boolean;
  tip: bigint;
  discountCode: string | null;
  /** The sealing key that will open it (to derive the review secret); null for gifts sealed to someone else. */
  reviewKeys: SealKeyPair | null;
}

export function buildRequest(c: Checkout): { request: OrderRequest; ref: string } {
  const nonce = newNonce();
  const secret = c.reviewKeys ? reviewSecret(c.reviewKeys, nonce) : toHex(randomBytes(32));
  const request: OrderRequest = {
    v: 1,
    seller: c.seller,
    token: c.token,
    lines: c.lines,
    recipient: c.recipient,
    gift: c.gift,
    tip: c.tip.toString(),
    discountCode: c.discountCode,
    reviewHash: reviewHashOf(secret),
    nonce,
  };
  return { request, ref: orderRef(request) };
}

export async function placeOrder(request: OrderRequest): Promise<OrderView & { lines?: unknown }> {
  return api.post<OrderView>("/orders", { request });
}

/** A payment for the part of an order due now (or the rest of a commission). */
export function orderPayment(o: OrderView, part: "now" | "rest" = "now"): PreparedPayment {
  const denom = denomBySymbol(o.token);
  if (!denom) throw new Error("This order asks for a token that is not accepted.");
  const units = BigInt(part === "now" ? o.dueNow : o.dueLater);
  const ref = part === "now" ? o.ref : `${o.ref}-2`;
  const shown = formatAmount(units, o.token).replace(` ${o.token}`, "");
  return {
    ref,
    memo: `mzk:ord:${ref}`,
    denom,
    units,
    amount: shown,
    tip: "0",
    total: shown,
    token: o.token,
    note: null,
  };
}

/**
 * How to pay this part of an order into the shop escrow, or null when the order is paid straight to the seller
 * (ARCHITECTURE 8s, W7.4). The plan comes from the order's product records, each checked against the seller's key
 * on QoreChain here, never from our server's word; the server's escrow address must be this app's own. The terms are
 * made once the paying address is known (it is where a refund goes), and the refund secret stays on this device.
 */
export async function escrowPaymentFor(
  o: OrderView,
  part: "now" | "rest",
): Promise<{ plan: EscrowPlan; termsFor: (payer: string) => EscrowTerms } | null> {
  const products: ProductDef[] = [];
  for (const r of o.records) {
    const def = await verifyProduct(r);
    if (def.owner !== o.seller) throw new Error("This order names a product of another seller. Nothing was charged.");
    products.push(def);
  }
  const plan = escrowPlanFor(o.request, products);
  if (plan.protection !== "escrow") return null;
  if (o.escrowContract && o.escrowContract.toLowerCase() !== CONTRACTS.shopEscrow.toLowerCase())
    throw new Error("Our server named an escrow other than the one this app knows. Nothing was charged.");
  // Chain time, carried forward by this machine's elapsed time when the terms are made: a checkout signed long after
  // it opened still gets a deadline the API's check accepts (security review of W7.4).
  const chainAt = Number(await chainNow());
  const readAt = Date.now();
  const deliverByNow = () => BigInt(deliverByFor(plan, chainAt + Math.floor((Date.now() - readAt) / 1000)));
  const ref = part === "now" ? o.ref : `${o.ref}-2`;
  const amount = BigInt(part === "now" ? o.dueNow : o.dueLater);
  const secret: Hex = `0x${toHex(randomBytes(32))}`;
  const salt: Hex = `0x${toHex(randomBytes(32))}`;
  return {
    plan,
    termsFor: (payer) => {
      const terms: EscrowTerms = {
        orderRef: escrowOrderRef(ref),
        seller: evmAddressOf(o.seller),
        deliverer: plan.agent ? evmAddressOf(plan.agent) : ZERO_ADDRESS,
        token: escrowToken(o.token),
        amount,
        deliverBy: deliverByNow(),
        refundSeconds: BigInt(plan.refundSeconds),
        refundTo: evmAddressOf(payer),
        buyerSecretHash: plan.refundSeconds > 0 ? secretHashOf(secret) : `0x${"0".repeat(64)}`,
        salt,
      };
      rememberEscrow({ ref: o.ref, part, entryId: escrowIdOf(terms), secret, at: new Date().toISOString() });
      return terms;
    },
  };
}

/**
 * Announce an order's one-time escrow address before paying it (W8.1). The address is computed here; an answer naming
 * any other is refused, and nothing is paid.
 */
export async function announceEscrowAddress(ref: string, terms: EscrowTerms): Promise<void> {
  const r = await api.post<{ address: string }>(`/orders/${ref}/escrow-address`, { terms: escrowTermsToJson(terms) });
  if (r.address.toLowerCase() !== escrowDepositAddress(terms).toLowerCase())
    throw new Error("Our server named another escrow address. Nothing was paid.");
}

/** Tell the server the payment's transaction, so it reads it from QoreChain now rather than at the next index pass. */
export const reportTx = (ref: string, txHash: string, terms?: EscrowTerms) =>
  api.post<OrderView & { seen: boolean }>(`/orders/${ref}/tx`, {
    txHash,
    // A payment to a one-time deposit address names the terms the address was computed from (W8.1).
    ...(terms ? { terms: escrowTermsToJson(terms) } : {}),
  });
export const getOrder = (ref: string) => api.get<OrderView>(`/orders/${ref}`);

// ---- buyer: purchases ---------------------------------------------------------------------------

export const myOrders = async (a: Tokened) => (await api.get<{ orders: OrderView[] }>("/orders/mine", T(a))).orders;
export const keyOrders = async (k: BuyerKey) =>
  (await api.get<{ orders: OrderView[] }>(`/orders/by-key/${k.hash}`)).orders;

export interface OpenedPurchase {
  ref: string;
  products: { def: ProductDef; content: Content | null }[];
}

/** Open a delivered order on this device: the delivery gives each product key; the keys open the content pages. */
export async function openPurchase(
  o: OrderView,
  seal: SealKeyPair,
  defs: Map<string, ProductDef>,
): Promise<OpenedPurchase> {
  if (!o.delivery) throw new Error("This purchase has not been sealed to you yet.");
  const env = await api.blob(o.delivery);
  const d = readDelivery(openItem({ chainId: CHAIN_ID, purpose: Purpose.order(o.ref), envelope: env, keys: seal }));
  if (d.ref !== o.ref) throw new Error("This delivery belongs to another order.");
  const products: OpenedPurchase["products"] = [];
  for (const k of d.keys) {
    const def = defs.get(k.productId);
    if (!def) continue;
    const content = k.content ? await openContent(k.key, k.productId, await api.blob(k.content)) : null;
    products.push({ def, content });
  }
  return { ref: o.ref, products };
}

export async function postReview(
  ref: string,
  secret: string,
  productId: string,
  rating: number,
  text: string,
): Promise<void> {
  await api.post(`/orders/${ref}/review`, { secret, productId, rating, text });
}
export const orderReviews = async (ref: string) =>
  (await api.get<{ reviews: { productId: string; rating: number; text: string }[] }>(`/orders/${ref}/review`)).reviews;

/** The keys that open an order on this device: the account's own, or a remembered buyer key. */
export async function sealKeysFor(o: OrderView, account: Account | undefined): Promise<SealKeyPair | null> {
  const r = o.request.recipient;
  if (r.kind === "account") return account && account.owner.address === r.address ? account.keys.seal : null;
  for (const k of await buyerKeys())
    if (k.recipient.mlkem === r.mlkem && k.recipient.x25519 === r.x25519) return k.keys;
  return null;
}

export { cardOf };
export type { RecipientCard };
