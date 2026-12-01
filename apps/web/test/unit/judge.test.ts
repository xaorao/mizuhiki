import { describe, expect, it } from "vitest";
import {
  CHAIN_ID,
  deriveAccount,
  openItem,
  Purpose,
  sealItem,
  signRecord,
  utf8,
  publicRecipient,
  type AccountKeys,
  type Manifest,
  type Signed,
} from "@mizuhiki/core";
import { signRecipientCard, verifyRecipientCard } from "@qorechain/qoreseal";
import { addressFromPublicKey } from "@qorechain/qoresign";
import { entropyBitsPerByte, hexGroups, indexOfBytes, plaintextTrace, TRACE_WINDOW } from "../../src/judge/bytes";
import {
  FAKE_BIO,
  cardNamesKey,
  compare,
  editPage,
  honest,
  impostorPage,
  otherAccountsCard,
  refused,
  short,
  signatureState,
  storingRequests,
  swapSealingKey,
  watchUploads,
  type ChainView,
  type LieResult,
  type Served,
} from "../../src/judge/lies";
import { analyseStored, passLabelsFor } from "../../src/judge/stored";
import { PQC, STOLEN, amountText, evmVerdict, nativeVerdict, nothingLeft, stolenKey } from "../../src/judge/thief";
import { verifyPage, type PageChainReads } from "../../src/public/verifyPage";

// ---- bytes ----------------------------------------------------------------------------------------------------------

describe("byte tools", () => {
  it("groups hex so a long run can wrap", () => {
    expect(hexGroups(Uint8Array.from([0, 1, 2, 3, 4, 5, 250]))).toBe("00010203 0405fa");
    expect(hexGroups(new Uint8Array())).toBe("");
  });

  it("entropy: constant bytes carry none, all 256 values carry 8 bits, English sits near 4", () => {
    expect(entropyBitsPerByte(new Uint8Array(500))).toBe(0);
    expect(entropyBitsPerByte(Uint8Array.from({ length: 256 * 4 }, (_, i) => i % 256))).toBeCloseTo(8, 10);
    expect(entropyBitsPerByte(new Uint8Array())).toBe(0);
    const english = utf8("Hello Aria. This note was sealed on the check-it-yourself page. Please read it soon.");
    expect(entropyBitsPerByte(english)).toBeGreaterThan(3.5);
    expect(entropyBitsPerByte(english)).toBeLessThan(5);
  });

  it("finds a byte run, from any start, and says -1 when it is absent", () => {
    const hay = Uint8Array.from([9, 1, 2, 3, 1, 2, 3, 4]);
    expect(indexOfBytes(hay, Uint8Array.from([1, 2, 3, 4]))).toBe(4);
    expect(indexOfBytes(hay, Uint8Array.from([1, 2, 3]))).toBe(1);
    expect(indexOfBytes(hay, Uint8Array.from([1, 2, 3]), 2)).toBe(4);
    expect(indexOfBytes(hay, Uint8Array.from([7]))).toBe(-1);
    expect(indexOfBytes(hay, Uint8Array.from([4, 5]))).toBe(-1);
  });

  it("looks for the whole message and for every run of it, and refuses a message too short to mean anything", () => {
    const text = "The meeting is moved to Thursday at nine";
    const plain = utf8(text);
    const noise = Uint8Array.from({ length: 2000 }, (_, i) => (i * 131 + 17) % 251);
    expect(plaintextTrace(noise, plain)).toBeNull();
    // The whole message sitting in the bytes is found...
    const withWhole = Uint8Array.from([...noise.subarray(0, 100), ...plain, ...noise.subarray(100)]);
    expect(plaintextTrace(withWhole, plain)).toEqual({ at: 100, length: plain.length });
    // ...and so is a piece of it kept on its own.
    const piece = plain.subarray(10, 10 + TRACE_WINDOW);
    const withPiece = Uint8Array.from([...noise.subarray(0, 300), ...piece, ...noise.subarray(300)]);
    expect(plaintextTrace(withPiece, plain)).toEqual({ at: 300, length: TRACE_WINDOW });
    expect(plaintextTrace(noise, utf8("hi"))).toBe("too-short");
  });
});

// ---- the stored copy ------------------------------------------------------------------------------------------------

const aria = deriveAccount(
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
);
const rohan = deriveAccount("legal winner thank year wave sausage worth useful legal winner thank yellow");
const STRANGER_PHRASE = "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong";

describe("analysing the copy our server stored", () => {
  const text = "Please send the signed contract by Friday evening.";
  const sealed = sealItem({
    purpose: Purpose.message,
    readers: [publicRecipient(aria.seal)],
    plaintext: utf8(JSON.stringify({ v: 1, kind: "message", text })),
    anonymous: true,
  });

  it("an envelope sealed to the owner: it is the copy named, nothing of the text shows, a stranger's key fails", () => {
    const a = analyseStored(sealed.envelope, text, sealed.hash);
    expect(a.size).toBe(sealed.envelope.length);
    expect(a.hashMatches).toBe(true);
    expect(a.trace).toBeNull();
    expect(a.entropy.stored).toBeGreaterThan(7.5);
    expect(a.entropy.plain).toBeLessThan(5);
    expect(a.header).toEqual({ readers: 1, anonymous: true });
    expect(a.stranger.opened).toBe(false);
    expect(a.stranger.message).toMatch(/not sealed to your key/);
  });

  it("control: the owner's own key does open it, so the stranger's failure means something", () => {
    const opened = openItem({ purpose: Purpose.message, envelope: sealed.envelope, keys: aria.seal });
    expect(new TextDecoder().decode(opened)).toContain(text);
  });

  it("a different copy than the receipt names is not reported as the same", () => {
    const flipped = Uint8Array.from(sealed.envelope);
    flipped[flipped.length - 1] = (flipped[flipped.length - 1] ?? 0) ^ 1;
    expect(analyseStored(flipped, text, sealed.hash).hashMatches).toBe(false);
    expect(analyseStored(sealed.envelope, text, "0".repeat(64)).hashMatches).toBe(false);
  });

  it("bytes that are not an envelope have no header, and plaintext stored as it was is found", () => {
    const plain = utf8(`prefix ${text} suffix`);
    const a = analyseStored(plain, text, "0".repeat(64));
    expect(a.header).toBeNull();
    expect(a.trace).not.toBeNull();
    expect(a.trace).not.toBe("too-short");
  });

  it("lists the pass keys a page authorises for messages at that moment, from the page's own list", () => {
    const at = new Date("2026-11-30T12:00:00Z");
    const key = (label: string, kinds: string[], from: string, until?: string) => ({
      label,
      kinds,
      from,
      ...(until ? { until } : {}),
      index: 1,
      mlkem: "00",
      x25519: "00",
    });
    const m = {
      periodKeys: [
        key("Accountant", ["messages", "payments"], "2026-10-01T00:00:00Z", "2027-01-01T00:00:00Z"),
        key("Payments only", ["payments"], "2026-10-01T00:00:00Z", "2027-01-01T00:00:00Z"),
        key("Last year", ["messages"], "2025-10-01T00:00:00Z", "2026-01-01T00:00:00Z"),
      ],
    } as unknown as Pick<Manifest, "periodKeys">;
    expect(passLabelsFor(m, at)).toEqual(["Accountant"]);
    expect(passLabelsFor({ periodKeys: [] }, at)).toEqual([]);
  });
});

// ---- lies and the checks that refuse them ---------------------------------------------------------------------------

function pageFor(acct: AccountKeys, name: string): Served {
  const body = {
    v: 1,
    name,
    address: acct.address.bech32,
    displayName: "Aria Kapoor",
    bio: "Brand designer. Briefs and payments come through here, sealed to me.",
    blocks: [],
    periodKeys: [],
  } as unknown as Manifest;
  const record: Signed<Manifest> = signRecord({
    kind: "manifest",
    body,
    signer: acct.address.bech32,
    classical: acct.classical,
    pq: acct.pq,
  });
  const card = signRecipientCard({
    chainId: CHAIN_ID,
    address: acct.address.bech32,
    keys: acct.seal,
    classicalKey: acct.classical,
    pqKey: acct.pq,
  });
  return { record, card, registry: { owner: acct.address.bech32, cardHash: "ab".repeat(32) } };
}

const real = pageFor(aria, "aria");
const other = pageFor(rohan, "rohan.law");
const chain: ChainView = {
  owner: aria.address.bech32,
  pq: { registered: true, publicKey: aria.pq.publicKey, possessionProven: true },
  kem: { registered: true, publicKey: aria.seal.mlkemPublicKey },
  check: { nodes: 2, height: 1n },
};
/** A chain that holds what Aria's real keys say, for the page check to read. */
const reads: PageChainReads = {
  assertOwnsName: (name, owner) => {
    if (name !== "aria") return Promise.reject(new Error(`Nobody holds @${name} on QoreChain. Nothing was sent.`));
    if (owner !== aria.address.bech32)
      return Promise.reject(
        new Error("QoreChain says @aria belongs to a different account than the one shown. Nothing was sent."),
      );
    return Promise.resolve();
  },
  pqKey: () => Promise.resolve(chain.pq),
};
const cardCheck = (card: Served["card"]) => () =>
  verifyRecipientCard({
    card: card!,
    chainId: CHAIN_ID,
    address: aria.address.bech32,
    pqPublicKey: aria.pq.publicKey,
    mlkemPublicKey: aria.seal.mlkemPublicKey,
  });
const differs = (s: Served) =>
  compare(chain, s)
    .filter((r) => !r.match)
    .map((r) => r.label);

describe("the page check (verifyPage, as the public page runs it)", () => {
  it("control: the real answer passes", async () => {
    await expect(verifyPage("aria", honest(real).served, reads)).resolves.toMatchObject({ name: "aria" });
    expect(differs(honest(real).served)).toEqual([]);
  });

  it("a page changed after it was signed is refused, and the comparison names the signature", async () => {
    const t = editPage(real);
    expect(t.served.record.body.bio).toBe(FAKE_BIO);
    expect(real.record.body.bio).not.toBe(FAKE_BIO); // the original answer is untouched
    await expect(verifyPage("aria", t.served, reads)).rejects.toThrow(
      "This signature does not match the owner's key on chain.",
    );
    expect(signatureState(chain, t.served)).toBe("broken");
    expect(differs(t.served)).toEqual(["Who signed the page"]);
    expect(t.changed).toContain(FAKE_BIO);
  });

  it("a stranger's page, validly signed by the stranger and named as owner, is refused by the chain's answer", async () => {
    const t = impostorPage(real, STRANGER_PHRASE);
    const stranger = t.served.registry.owner;
    expect(stranger).not.toBe(aria.address.bech32);
    expect(t.served.record.signer).toBe(stranger);
    // Its own signature is fine against its own key: it is the ownership that fails.
    await expect(verifyPage("aria", t.served, reads)).rejects.toThrow(
      "belongs to a different account than the one shown",
    );
    expect(signatureState(chain, t.served)).toBe("stranger");
    expect(differs(t.served)).toEqual(["Who owns @aria", "Who signed the page"]);
  });

  it("a page whose owner or name does not agree with itself is refused before the chain is asked", async () => {
    const wrongName = honest(real).served;
    await expect(verifyPage("rohan.law", wrongName, reads)).rejects.toThrow("This page is for a different name.");
    const split = honest(real).served;
    split.registry = { ...split.registry, owner: rohan.address.bech32 };
    await expect(verifyPage("aria", split, reads)).rejects.toThrow("not signed by the account that owns the name");
  });

  it("an owner whose signing key is not registered is refused", async () => {
    const none: PageChainReads = {
      ...reads,
      pqKey: () => Promise.resolve({ registered: false, possessionProven: false }),
    };
    await expect(verifyPage("aria", real, none)).rejects.toThrow("signing key is not registered");
  });
});

describe("the sealing-card check (QoreSeal's verifyRecipientCard against the keys the chain holds)", () => {
  it("control: Aria's real card verifies and names the key on chain", () => {
    expect(cardCheck(real.card)).not.toThrow();
    expect(cardNamesKey(real.card!, aria.seal.mlkemPublicKey)).toBe(true);
    expect(differs(real)).toEqual([]);
  });

  it("another account's card is refused, and says whose it is", () => {
    const t = otherAccountsCard(real, other, "rohan.law");
    expect(t.served.card?.address).toBe(rohan.address.bech32);
    expect(cardCheck(t.served.card)).toThrow(/the card is for qor1/);
    expect(differs(t.served)).toEqual(["Whose sealing card", "Sealing key the card names"]);
    expect(t.changed).toContain("@rohan.law's");
  });

  it("Aria's card with a key of the server's own is refused, and the page itself is still honest", async () => {
    const t = swapSealingKey(real);
    expect(t.served.card?.address).toBe(aria.address.bech32);
    expect(t.served.card?.mlkemKeySha3).not.toBe(real.card?.mlkemKeySha3);
    expect(t.served.card?.x25519PublicKey).not.toBe(real.card?.x25519PublicKey);
    expect(cardNamesKey(t.served.card!, aria.seal.mlkemPublicKey)).toBe(false);
    expect(cardCheck(t.served.card)).toThrow(/different ML-KEM-1024 key than the registered one/);
    await expect(verifyPage("aria", t.served, reads)).resolves.toBeDefined(); // only the card was changed
    expect(differs(t.served)).toEqual(["Sealing key the card names"]);
  });

  it("a card edited in any other field fails its signature", () => {
    const edited = { ...real.card!, x25519PublicKey: other.card!.x25519PublicKey };
    expect(cardCheck(edited)).toThrow(/signature does not verify/);
  });

  it("tampering works on a copy: the real answer is never changed", () => {
    const before = JSON.stringify(real);
    otherAccountsCard(real, other, "rohan.law");
    swapSealingKey(real);
    editPage(real);
    impostorPage(real);
    expect(JSON.stringify(real)).toBe(before);
  });

  it("a borrowed card needs a card to borrow", () => {
    expect(() => otherAccountsCard(real, { ...other, card: null }, "rohan.law")).toThrow(/no sealing card/);
  });
});

describe("what is shown", () => {
  const result = (page: LieResult["page"], seal: LieResult["seal"]): LieResult => ({
    id: "otherCard",
    changed: "",
    rows: [],
    page,
    seal,
    uploads: 0,
  });
  it("an answer is refused when any step refuses it", () => {
    expect(refused(result({ state: "passed", note: "" }, { state: "refused", message: "no" }))).toBe(true);
    expect(refused(result({ state: "refused", message: "no" }, { state: "skipped", note: "" }))).toBe(true);
    expect(refused(result({ state: "passed", note: "" }, { state: "passed", note: "" }))).toBe(false);
  });

  it("counts only requests that store: a drop to an account and a blob, never the drop settings or a read of a copy", () => {
    const re = storingRequests("http://127.0.0.1:4000/");
    expect(re.test("http://127.0.0.1:4000/drop/qor1nvcuhyqlyghsll7d0hdqx8qxmk3qqxlqka0r6v")).toBe(true);
    expect(re.test("http://127.0.0.1:4000/blobs")).toBe(true);
    expect(re.test("http://127.0.0.1:4000/drop/config")).toBe(false);
    expect(re.test(`http://127.0.0.1:4000/blobs/${"a".repeat(64)}`)).toBe(false);
    expect(re.test("http://127.0.0.1:4000/pages/aria")).toBe(false);
    expect(re.test("https://other.example/drop/qor1x")).toBe(false);
    // The dots in the address are not wildcards.
    expect(storingRequests("http://a.b").test("http://aXb/blobs")).toBe(false);
  });

  it("counts what the browser reports, and says nothing when it cannot report requests", () => {
    const API = "http://127.0.0.1:4000";
    // A browser that reports three requests, one of them stores something and one is delivered at stop().
    const fake = (delivered: string[], pending: string[]) =>
      class {
        constructor(private readonly cb: (list: { getEntries(): { name: string }[] }) => void) {}
        observe() {
          this.cb({ getEntries: () => delivered.map((name) => ({ name })) });
        }
        takeRecords() {
          return pending.map((name) => ({ name }));
        }
        disconnect() {}
      } as unknown as typeof PerformanceObserver;
    const w = watchUploads(
      API,
      fake([`${API}/drop/qor1x`, `${API}/pages/aria`], [`${API}/blobs`, `${API}/blobs/${"b".repeat(64)}`]),
    );
    expect(w.stop()).toBe(2);
    expect(watchUploads(API, fake([], [])).stop()).toBe(0);
    // A browser without resource timing: a count of 0 would be a claim nobody measured.
    const unsupported = class {
      observe() {
        throw new TypeError("unsupported entry type");
      }
    } as unknown as typeof PerformanceObserver;
    expect(watchUploads(API, unsupported).stop()).toBeNull();
  });

  it("short() keeps the ends, and with no tail it does not repeat the whole string", () => {
    expect(short("qor1nvcuhyqlyghsll7d0hdqx8qxmk3qqxlqka0r6v", 12, 8)).toBe("qor1nvcuhyql…lqka0r6v");
    expect(short("abcdef0123456789abcdef", 6, 0)).toBe("abcdef…");
    expect(short("abc", 6, 0)).toBe("abc");
  });
});

// ---- the thief --------------------------------------------------------------------------------------------------------

describe("the published stolen key", () => {
  it("is the classical key of the published account", () => {
    expect(addressFromPublicKey(stolenKey().publicKey, "eth_secp256k1").bech32).toBe(STOLEN.address);
  });

  it("reads the chain's answer to a classical-only send: pqc code 20 is the post-quantum rule, nothing else is claimed as it", () => {
    const answer = {
      txhash: "AB",
      code: 20,
      codespace: "pqc",
      log: "account qor1x has a registered PQC key and must include the hybrid signature extension",
    };
    expect(nativeVerdict(answer, PQC.classicalOnly)).toMatchObject({
      stopped: true,
      byThePqRule: true,
      code: "pqc code 20",
    });
    // The same refusal is not the answer a forged layer must get.
    expect(nativeVerdict(answer, PQC.forgedLayer).byThePqRule).toBe(false);
    // Refused for another reason (sequence, fee): stopped, but never credited to the post-quantum rule.
    expect(nativeVerdict({ ...answer, codespace: "sdk", code: 32 }, PQC.classicalOnly)).toMatchObject({
      stopped: true,
      byThePqRule: false,
    });
    // An accepted send is reported as accepted, never as a refusal.
    expect(nativeVerdict({ ...answer, code: 0 }, PQC.classicalOnly)).toMatchObject({
      stopped: false,
      byThePqRule: false,
    });
  });

  it("reads the EVM answer: only the missing authorisation window counts", () => {
    const why =
      "failed to broadcast transaction: account qor1x has no open EVM authorisation window; open one with MsgOpenEVMWindow";
    expect(evmVerdict({ accepted: false, reason: why })).toMatchObject({ stopped: true, byThePqRule: true });
    expect(evmVerdict({ accepted: false, reason: "has no open EVM authorization window" }).byThePqRule).toBe(true);
    expect(evmVerdict({ accepted: false, reason: "insufficient fee" })).toMatchObject({
      stopped: true,
      byThePqRule: false,
    });
    expect(evmVerdict({ accepted: true, hash: "0xabc" })).toMatchObject({ stopped: false });
  });

  it("nothing left means neither balance fell; a top-up does not count against it", () => {
    const b = { qor: 1_969_149n, fusd: 25_000_000n };
    expect(nothingLeft(b, b)).toBe(true);
    expect(nothingLeft(b, { qor: b.qor + 5n, fusd: b.fusd })).toBe(true);
    expect(nothingLeft(b, { qor: b.qor - 1n, fusd: b.fusd })).toBe(false);
    expect(nothingLeft(b, { qor: b.qor, fusd: b.fusd - 1n })).toBe(false);
  });

  it("amounts read as people write them", () => {
    expect(amountText(1_969_149n, "QOR")).toBe("1.969149 QOR");
    expect(amountText(25_000_000n, "fUSD")).toBe("25 fUSD");
    expect(amountText(1_500_000n, "QOR")).toBe("1.5 QOR");
    expect(amountText(0n, "QOR")).toBe("0 QOR");
    expect(amountText(1_234_567_890_000n, "QOR")).toBe("1,234,567.89 QOR");
  });
});
