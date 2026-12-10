import { describe, expect, it } from "vitest";
import {
  Purpose,
  checkPow,
  envelopeFacts,
  decryptFile,
  fromUtf8,
  openItem,
  parseFileFacts,
  recipientFromCard,
  sha256Hex,
  newPhrase,
  utf8,
  type FileFacts,
} from "@mizuhiki/core";
import {
  ApiError,
  FRESH_MS,
  MAX_TEXT_CHARS,
  SendError,
  checkInput,
  keysCheckedLine,
  parseRecipientAddress,
  resolveRecipient,
  sendSealed,
  sendTo,
  type MessagePayload,
  type SendStep,
} from "../src";
import { apiFor, chainFor, makeOwner, manifestOf, messageBlock, passKey, setup, signPage } from "./world";
import { NETWORK, assembleReaderCard, readerCardFields, readerCardText } from "@mizuhiki/chain";
import { deriveSealKeys } from "@qorechain/qoreseal";
import { signMessage } from "@qorechain/qoresign";

const failure = async (p: Promise<unknown>): Promise<SendError> => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(SendError);
    return e as SendError;
  }
  throw new Error("expected a refusal");
};

/** What the owner sees: the stored envelope, opened with the owner's own key. */
function openStored(api: ReturnType<typeof setup>["api"], hash: string, keys: Parameters<typeof openItem>[0]["keys"]) {
  const envelope = api.envelopes.get(hash);
  if (!envelope) throw new Error("the server holds no such envelope");
  return JSON.parse(fromUtf8(openItem({ purpose: Purpose.message, envelope, keys }))) as MessagePayload;
}

describe("sendTo: a message", () => {
  it("seals to the owner's checked key, stamps it, and the stored envelope opens with the owner's key only", async () => {
    const { owner, api, chain } = setup();
    const steps: SendStep[] = [];
    const receipt = await sendTo(api, "@aria", {
      chain,
      text: "The signed contract is attached to the next message.",
      contact: " Dana, 555 0100 ",
      onStep: (s) => {
        if (steps.at(-1) !== s) steps.push(s);
      },
    });
    expect(steps).toEqual(["keys", "seal", "stamp", "send"]);
    expect(receipt).toMatchObject({
      to: { name: "aria", address: owner.address, displayName: "Aria Kapoor" },
      readers: 1,
      files: 0,
      keysChecked: { nodes: 2, block: 1_234_567 },
      pageVersion: 3,
    });
    expect(receipt.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(api.envelopes.size).toBe(1);
    expect(sha256Hex(api.envelopes.get(receipt.hash) ?? new Uint8Array())).toBe(receipt.hash);

    const opened = openStored(api, receipt.hash, owner.acct.seal);
    expect(opened).toMatchObject({
      v: 1,
      kind: "message",
      text: "The signed contract is attached to the next message.",
      contact: "Dana, 555 0100",
      files: [],
    });
    expect(Date.parse(opened.sentAt)).toBeGreaterThan(Date.now() - 60_000);

    // Nobody else can open it.
    const stranger = makeOwner();
    expect(() => openStored(api, receipt.hash, stranger.acct.seal)).toThrow();
  });

  it("solves the anti-spam stamp the server asks for, for exactly this envelope", async () => {
    const { owner, api, chain } = setup();
    api.powBits = 12;
    let seen: { minute: number; nonce: number; bits: number } | undefined;
    const post = api.post.bind(api);
    api.post = (path, body, o) => {
      seen = (body as { pow: typeof seen }).pow;
      return post(path, body, o);
    };
    const r = await sendTo(api, "aria", { chain, text: "hi" });
    expect(seen?.bits).toBeGreaterThanOrEqual(12);
    expect(checkPow(seen as NonNullable<typeof seen>, owner.address, r.hash, 12)).toBe(true);
    expect(checkPow(seen as NonNullable<typeof seen>, owner.address, "0".repeat(64), 12)).toBe(false);
  });

  it("also seals to the readers the owner's page adds, and they can open it", async () => {
    const owner = makeOwner();
    const pass = passKey(2_000_000);
    const record = signPage(owner, manifestOf(owner, 5, { periodKeys: [pass.entry] }));
    const api = apiFor(owner, record);
    const chain = chainFor(owner);
    const r = await sendTo(api, "aria", { chain, text: "for the accountant too" });
    expect(r.readers).toBe(2);
    expect(openStored(api, r.hash, pass.keys).text).toBe("for the accountant too");
    expect(openStored(api, r.hash, owner.acct.seal).text).toBe("for the accountant too");
    // The envelope names no reader (no recipient hints).
    const bytes = api.envelopes.get(r.hash) ?? new Uint8Array();
    expect(Buffer.from(bytes).includes(Buffer.from(owner.address))).toBe(false);
  });
});

describe("sendTo: files", () => {
  it("encrypts each file in pieces on this device, uploads only ciphertext, and the owner can decrypt them", async () => {
    const { owner, api, chain } = setup();
    const secret = utf8("PROJECT-ATLAS-BUDGET: 4,200,000".repeat(50_000)); // about 1.5 MB, more than one chunk? no: one
    const big = new Uint8Array(4 * 1024 * 1024 + 1000).map((_, i) => (i * 31) % 251); // two pieces
    const r = await sendTo(api, "aria", {
      chain,
      text: "two files",
      files: [
        { name: "budget.txt", type: "text/plain", source: secret },
        { name: "scan.bin", type: "application/octet-stream", source: new Blob([big]) },
      ],
    });
    expect(r.files).toBe(2);
    expect(api.blobs.size).toBe(3);
    // Nothing the server holds contains the plaintext.
    for (const b of api.blobs.values()) expect(Buffer.from(b).includes(Buffer.from("PROJECT-ATLAS"))).toBe(false);
    for (const b of api.envelopes.values()) expect(Buffer.from(b).includes(Buffer.from("PROJECT-ATLAS"))).toBe(false);

    const opened = openStored(api, r.hash, owner.acct.seal);
    expect(opened.files.map((f: FileFacts) => f.name)).toEqual(["budget.txt", "scan.bin"]);
    const fetchChunk = (hash: string) => {
      const b = api.blobs.get(hash);
      if (!b) throw new Error("missing piece");
      return Promise.resolve(b);
    };
    const parts = await decryptFile({ facts: opened.files[0] as FileFacts, fetchChunk });
    expect(Buffer.concat(parts).equals(Buffer.from(secret))).toBe(true);
    const parts2 = await decryptFile({ facts: opened.files[1] as FileFacts, fetchChunk });
    expect(Buffer.concat(parts2).equals(Buffer.from(big))).toBe(true);
    expect(parseFileFacts(utf8(JSON.stringify(opened.files[1]))).chunks).toHaveLength(2);
    expect(r.bytes).toBeGreaterThan(big.length);
  });

  it("refuses a file over the owner's limit, a file when the owner takes none, and an empty send, before anything leaves", async () => {
    const { api, chain } = setup();
    const to = await resolveRecipient(api, "aria", { chain });
    const tooBig = new Blob([new Uint8Array(5 * 1024 * 1024 + 1)]);
    const a = await failure(sendSealed({ api, to, chain, files: [{ name: "huge.bin", source: tooBig }] }));
    expect(a).toMatchObject({ kind: "usage" });
    expect(a.message).toBe("“huge.bin” is larger than the 5 MB @aria accepts. Nothing left this device.");
    const b = await failure(sendSealed({ api, to, chain }));
    expect(b.message).toBe("Write a note or add a file. Nothing left this device.");
    const c = await failure(sendSealed({ api, to, chain, text: "   " }));
    expect(c.kind).toBe("usage");
    const d = await failure(sendSealed({ api, to, chain, text: "x".repeat(MAX_TEXT_CHARS + 1) }));
    expect(d.message).toContain("longer than 20,000 characters");

    const owner = makeOwner();
    const record = signPage(owner, manifestOf(owner, 2, { blocks: [messageBlock({ allowFiles: false })] }));
    const w = apiFor(owner, record);
    const noFiles = await resolveRecipient(w, "aria", { chain: chainFor(owner) });
    const e = await failure(
      sendSealed({ api: w, to: noFiles, chain: chainFor(owner), files: [{ name: "a.txt", source: utf8("a") }] }),
    );
    expect(e.message).toBe("@aria does not take files on their page. Nothing left this device.");
    // None of the refusals above let anything leave: no upload, no drop.
    expect(api.calls.filter((x) => x.startsWith("PUT") || x.startsWith("POST"))).toEqual([]);
    expect(w.calls.filter((x) => x.startsWith("PUT") || x.startsWith("POST"))).toEqual([]);
  });

  it("checkInput lists every problem at once", () => {
    const to = { name: "aria", limits: { allowFiles: true, maxFileMB: 1, greeting: "" } };
    expect(checkInput(to, { text: "ok" })).toEqual([]);
    expect(checkInput(to, { text: "", files: [] })).toEqual(["Write a note or add a file."]);
    expect(
      checkInput(to, { contact: "c".repeat(201), files: [{ name: "a", source: new Uint8Array(2 * 1024 * 1024) }] }),
    ).toHaveLength(2);
  });
});

describe("checks right before sealing", () => {
  it("checks the owner again when the first check is old, and seals to what it finds now", async () => {
    const { owner, api, chain } = setup(3);
    const to = await resolveRecipient(api, "aria", { chain });
    // The owner publishes a newer page with a pass while the sender was typing.
    const pass = passKey(2_000_000);
    api.page = {
      record: signPage(owner, manifestOf(owner, 4, { periodKeys: [pass.entry] })),
      card: owner.card,
      registry: { owner: owner.address, cardHash: "00" },
    };
    const stale = { ...to, checkedAt: Date.now() - FRESH_MS - 1000 };
    const r = await sendSealed({ api, to: stale, chain, text: "after the owner changed their page" });
    expect(r.pageVersion).toBe(4);
    expect(r.readers).toBe(2);
    expect(openStored(api, r.hash, pass.keys).text).toBe("after the owner changed their page");
  });

  it("reuses a fresh check without asking the API for the page again", async () => {
    const { api, chain } = setup();
    const to = await resolveRecipient(api, "aria", { chain });
    const before = api.calls.filter((c) => c.startsWith("GET /pages")).length;
    await sendSealed({ api, to, chain, text: "quick" });
    expect(api.calls.filter((c) => c.startsWith("GET /pages")).length).toBe(before);
  });

  it("refuses when the name moved to another account while the sender was typing", async () => {
    const a = setup();
    const to = await resolveRecipient(a.api, "aria", { chain: a.chain });
    const b = setup(9);
    const e = await failure(sendSealed({ api: b.api, to: { ...to, checkedAt: 0 }, chain: b.chain, text: "hi" }));
    expect(e.kind).toBe("refused");
    expect(e.message).toContain("now belongs to a different account");
    expect(b.api.envelopes.size).toBe(0);
  });

  it("refuses to seal by a page the owner has since recorded as too old (a removed reader cannot come back)", async () => {
    const { api, chain } = setup(3);
    const to = await resolveRecipient(api, "aria", { chain });
    chain.floor = { version: 4 };
    const e = await failure(sendSealed({ api, to, chain, text: "hi" }));
    expect(e.kind).toBe("retry");
    expect(e.message).toContain("older than the one its owner last recorded");
    expect(api.envelopes.size).toBe(0);
  });
});

describe("what the server can do wrong", () => {
  it("is not believed when it answers with a different hash than what was sealed", async () => {
    const { api, chain } = setup();
    api.wrongHash = true;
    const e = await failure(sendTo(api, "aria", { chain, text: "hi" }));
    expect(e.kind).toBe("rejected");
    expect(e.message).toContain("Do not trust a receipt");
    expect(e.left).toBe("pieces");
  });

  it("refuses a drop the server rejects, with the server's own words", async () => {
    const { api, chain } = setup();
    api.failDrop = new ApiError(
      409,
      "FORM_CLOSED",
      "This page is not taking items. Nothing was stored.",
      "nothing-stored",
    );
    const e = await failure(sendTo(api, "aria", { chain, text: "hi" }));
    expect(e).toMatchObject({ kind: "rejected", message: "This page is not taking items. Nothing was stored." });
  });

  it("calls a rate limit or an outage a reason to try again, and says when file pieces were already uploaded", async () => {
    const { api, chain } = setup();
    api.failDrop = new ApiError(429, "RATE_LIMITED", "Too many requests. Try again in a minute.", "unknown");
    const e = await failure(
      sendTo(api, "aria", { chain, text: "hi", files: [{ name: "a.txt", source: utf8("hello") }] }),
    );
    expect(e.kind).toBe("retry");
    expect(e.left).toBe("pieces");
    api.failDrop = new ApiError(0, "OFFLINE", "Mizuhiki could not be reached.", "unknown");
    const f = await failure(sendTo(api, "aria", { chain, text: "hi" }));
    expect(f).toMatchObject({ kind: "retry", left: "nothing" });
  });

  it("stops on cancel, saying what was left behind", async () => {
    const { api, chain } = setup();
    const ctl = new AbortController();
    ctl.abort();
    const e = await failure(sendTo(api, "aria", { chain, text: "hi", signal: ctl.signal }));
    expect(e.message).toContain("Cancelled");
    expect(api.envelopes.size).toBe(0);
  });
});

describe("the receipt", () => {
  it("states how the keys were checked, on both nodes or on one", () => {
    expect(keysCheckedLine({ nodes: 2, block: 11_074_298 })).toBe("On both QoreChain nodes at block 11,074,298");
    expect(keysCheckedLine({ nodes: 1, block: 5 })).toBe(
      "On one QoreChain node at block 5: the other did not answer and you chose to go on",
    );
  });

  it("is plain data that survives JSON", async () => {
    const { api, chain } = setup();
    const r = await sendTo(api, "aria", { chain, text: "hi" });
    expect(JSON.parse(JSON.stringify(r))).toEqual(r);
  });

  it("opens on a key made from the card the owner published, not from anything in the page (sanity of the fixtures)", () => {
    const o = makeOwner();
    const r = recipientFromCard({
      card: o.card,
      address: o.address,
      pqPublicKey: o.acct.pq.publicKey,
      mlkemPublicKey: o.acct.seal.mlkemPublicKey,
    });
    expect(r.mlkemPublicKey).toEqual(o.acct.seal.mlkemPublicKey);
  });
});

describe("sendTo: a QoreChain address given directly (W7.3)", () => {
  it("with the address's card: hybrid, as for a page owner, with no page asked for", async () => {
    const { owner, api, chain } = setup();
    const receipt = await sendTo(api, owner.address, { chain, text: "Straight to your address." });
    expect(receipt).toMatchObject({ mode: "hybrid", pageVersion: 0, to: { name: "", address: owner.address } });
    expect(api.calls.some((c) => c.startsWith("GET /pages/"))).toBe(false);
    expect(envelopeFacts(api.envelopes.get(receipt.hash) ?? new Uint8Array()).mode).toBe("hybrid");
    expect(openStored(api, receipt.hash, owner.acct.seal).text).toBe("Straight to your address.");
  });

  it("with no card: ML-KEM-1024 alone, to the key the address registered, and it opens with that key", async () => {
    const { owner, api, chain } = setup();
    api.cards.clear();
    const hex = `0x${Buffer.from(owner.acct.address.hex.replace(/^0x/, ""), "hex").toString("hex")}`;
    const receipt = await sendTo(api, hex, { chain, text: "Sealed to your on-chain key alone." });
    expect(receipt.mode).toBe("mlkem");
    expect(receipt.to.address).toBe(owner.address);
    expect(envelopeFacts(api.envelopes.get(receipt.hash) ?? new Uint8Array()).mode).toBe("mlkem");
    expect(openStored(api, receipt.hash, owner.acct.seal).text).toBe("Sealed to your on-chain key alone.");
    expect(() => openStored(api, receipt.hash, makeOwner().acct.seal)).toThrow();
  });

  it("with a reader card (W8.2): hybrid to the card's keys, files allowed, opened with the 12-word keys alone", async () => {
    const { owner, api, chain } = setup();
    api.cards.clear();
    const keys = deriveSealKeys({ mnemonic: newPhrase(12), index: 0 });
    const fields = readerCardFields({ address: owner.address, site: "mizuhiki-app.vercel.app", keys });
    api.readerCards.set(
      owner.address,
      assembleReaderCard(
        fields,
        signMessage({
          chainId: NETWORK.chainId,
          signer: owner.address,
          data: readerCardText(fields),
          classicalKey: owner.acct.classical,
          pqKey: owner.acct.pq,
        }),
      ),
    );
    const receipt = await sendTo(api, owner.address, {
      chain,
      text: "Read it at /open.",
      files: [{ name: "note.txt", type: "text/plain", source: utf8("attached") }],
    });
    expect(receipt.mode).toBe("reader");
    expect(receipt.files).toBe(1);
    expect(envelopeFacts(api.envelopes.get(receipt.hash) ?? new Uint8Array()).mode).toBe("hybrid");
    expect(openStored(api, receipt.hash, keys).text).toBe("Read it at /open.");
    expect(() => openStored(api, receipt.hash, owner.acct.seal)).toThrow();
    // A card made on another site is refused, and nothing leaves.
    api.envelopes.clear();
    const elsewhere = { ...fields, site: "elsewhere.example" };
    api.readerCards.set(
      owner.address,
      assembleReaderCard(
        elsewhere,
        signMessage({
          chainId: NETWORK.chainId,
          signer: owner.address,
          data: readerCardText(elsewhere),
          classicalKey: owner.acct.classical,
          pqKey: owner.acct.pq,
        }),
      ),
    );
    expect((await failure(sendTo(api, owner.address, { chain, text: "x" }))).message).toMatch(/made on elsewhere/);
    expect(api.envelopes.size).toBe(0);
  });

  it("refuses an address that is not one, and one with no keys on QoreChain, before anything leaves", async () => {
    const { api, chain } = setup();
    expect(parseRecipientAddress("@aria")).toBeNull();
    expect(parseRecipientAddress("0xcafe")).toBeNull(); // short: a name, not an address
    const bad = `qor1${"q".repeat(38)}`;
    expect((await failure(sendTo(api, bad, { chain, text: "x" }))).kind).toBe("usage");
    const nobody = makeOwner();
    api.cards.clear();
    const e = await failure(sendTo(api, nobody.address, { chain, text: "x" }));
    expect(e.message).toMatch(/no post-quantum key on QoreChain yet/);
    expect(api.envelopes.size).toBe(0);
  });
});
