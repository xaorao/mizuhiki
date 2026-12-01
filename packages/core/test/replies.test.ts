import { describe, expect, it } from "vitest";
import { generateSealKeys, recipientOf } from "@qorechain/qoreseal";
import {
  Purpose,
  fromUtf8,
  newReplySeed,
  openItem,
  parseStatusFragment,
  recipientOfAddress,
  replyAddress,
  replyKeys,
  replyRecipient,
  replyStatusId,
  sealItem,
  statusIdHash,
  statusLink,
  STATUS_KINDS,
  isStatusKind,
  toBase64Url,
  utf8,
} from "../src";

// The status link of a reply to an anonymous sender (replies.ts): one seed makes the reply key and the status id, the
// seed travels only in the link's fragment, and a reply opens only with the key from that seed.
const OWNER = "qor1rc4djqytss4540lpgllxvanr90ktxl6vxgf054";
const seed = new Uint8Array(32).fill(7);

describe("status link", () => {
  it("is made from the seed alone, and the seed is only in the fragment", () => {
    const url = statusLink("https://example.test/", seed, OWNER);
    const u = new URL(url);
    expect(u.pathname).toBe(`/status/${replyStatusId(seed)}`);
    expect(u.search).toBe("");
    // What a browser sends is everything before '#': it carries the id, never the seed.
    const sent = url.split("#")[0] ?? "";
    expect(sent).not.toContain(toBase64Url(seed));
    expect(sent).not.toContain(OWNER);
    expect(u.hash).toBe(`#k=${toBase64Url(seed)}&o=${OWNER}`);
  });

  it("reads back the seed and the owner, and refuses anything incomplete or damaged", () => {
    const frag = new URL(statusLink("https://example.test", seed, OWNER)).hash;
    const read = parseStatusFragment(frag);
    expect(read?.owner).toBe(OWNER);
    expect([...(read?.seed ?? [])]).toEqual([...seed]);
    expect(parseStatusFragment("")).toBeNull();
    expect(parseStatusFragment(`#k=${toBase64Url(seed)}`)).toBeNull(); // no owner
    expect(parseStatusFragment(`#o=${OWNER}`)).toBeNull(); // no key
    expect(parseStatusFragment(`#k=${toBase64Url(seed).slice(1)}&o=${OWNER}`)).toBeNull(); // short key
    expect(parseStatusFragment(`#k=${toBase64Url(seed)}&o=qor1notanaddress`)).toBeNull();
    expect(parseStatusFragment(`#k=${"!".repeat(43)}&o=${OWNER}`)).toBeNull();
  });

  it("gives every seed its own id, and the id does not reveal the seed or the key", () => {
    const a = newReplySeed();
    const b = newReplySeed();
    expect(a.length).toBe(32);
    expect(replyStatusId(a)).toMatch(/^[0-9a-f]{32}$/);
    expect(replyStatusId(a)).not.toBe(replyStatusId(b));
    expect(replyStatusId(seed)).toBe(replyStatusId(seed));
    const id = replyStatusId(seed);
    const k = replyKeys(seed);
    expect(toBase64Url(k.mlkemPublicKey)).not.toContain(id);
    // The stored form is a one-way hash of the id.
    expect(statusIdHash(id)).toMatch(/^[0-9a-f]{64}$/);
    expect(statusIdHash(id)).not.toContain(id);
    expect(statusIdHash(id)).not.toBe(statusIdHash(replyStatusId(b)));
  });

  it("refuses a seed of the wrong length", () => {
    expect(() => replyKeys(new Uint8Array(31))).toThrow();
    expect(() => replyStatusId(new Uint8Array(33))).toThrow();
    expect(() => statusLink("https://example.test", new Uint8Array(5), OWNER)).toThrow();
  });
});

describe("reply address", () => {
  it("carries the id and the public half of the reply key, and never the secret half", () => {
    const a = replyAddress(seed);
    const k = replyKeys(seed);
    expect(a.id).toBe(replyStatusId(seed));
    const text = JSON.stringify(a);
    expect(text).not.toContain(toBase64Url(k.seed));
    expect(text).not.toContain(toBase64Url(k.mlkemSecretKey));
    expect(text).not.toContain(toBase64Url(k.x25519SecretKey));
    expect(text).not.toContain(toBase64Url(seed));
  });

  it("gives back exactly the recipient the visitor's key opens, and refuses a damaged one", () => {
    const a = replyAddress(seed);
    const { recipient, id } = recipientOfAddress(a);
    expect(id).toBe(a.id);
    expect([...recipient.mlkemPublicKey]).toEqual([...replyKeys(seed).mlkemPublicKey]);
    expect(() => recipientOfAddress({ ...a, mlkem: a.mlkem.slice(4) })).toThrow();
    expect(() => recipientOfAddress({ ...a, x25519: toBase64Url(new Uint8Array(31)) })).toThrow();
    expect(() => recipientOfAddress({ ...a, id: "not-an-id" })).toThrow();
    expect(() => recipientOfAddress({ ...a, v: 2 })).toThrow();
    expect(() => recipientOfAddress(null)).toThrow();
    // An all-0xff "encapsulation key" fails the FIPS 203 check.
    expect(() => recipientOfAddress({ ...a, mlkem: toBase64Url(new Uint8Array(1568).fill(255)) })).toThrow();
  });
});

describe("a reply sealed to the status link's key", () => {
  const id = replyStatusId(seed);
  const sealed = sealItem({
    purpose: Purpose.reply(id),
    // Sealed to the visitor and to the owner (so the sent copy opens on the owner's devices).
    readers: [replyRecipient(seed), recipientOf(generateSealKeys())],
    plaintext: utf8(JSON.stringify({ v: 1, kind: "reply", text: "Thank you, got it." })),
    anonymous: true,
  });

  it("opens with the key from the link's seed", () => {
    const plain = openItem({ purpose: Purpose.reply(id), envelope: sealed.envelope, keys: replyKeys(seed) });
    expect(JSON.parse(fromUtf8(plain)).text).toBe("Thank you, got it.");
  });

  it("does not open with another seed, another account's keys, or the status id", () => {
    expect(() =>
      openItem({ purpose: Purpose.reply(id), envelope: sealed.envelope, keys: replyKeys(new Uint8Array(32).fill(8)) }),
    ).toThrow();
    expect(() =>
      openItem({ purpose: Purpose.reply(id), envelope: sealed.envelope, keys: generateSealKeys() }),
    ).toThrow();
    // The status id is public to the server; it must not be a key.
    expect(() =>
      openItem({ purpose: Purpose.reply(id), envelope: sealed.envelope, keys: replyKeys(utf8(id).slice(0, 32)) }),
    ).toThrow();
  });

  it("does not open as a reply to a different status, or as an ordinary message", () => {
    expect(() =>
      openItem({ purpose: Purpose.reply("0".repeat(32)), envelope: sealed.envelope, keys: replyKeys(seed) }),
    ).toThrow();
    expect(() => openItem({ purpose: Purpose.message, envelope: sealed.envelope, keys: replyKeys(seed) })).toThrow();
  });

  it("does not open once a byte is changed", () => {
    const bad = Uint8Array.from(sealed.envelope);
    bad[bad.length - 5] = (bad[bad.length - 5] ?? 0) ^ 1;
    expect(() => openItem({ purpose: Purpose.reply(id), envelope: bad, keys: replyKeys(seed) })).toThrow();
  });
});

describe("what a status link may be kept for", () => {
  it("is a message, uploaded files or a form answer, and nothing else", () => {
    expect([...STATUS_KINDS]).toEqual(["message", "filedrop", "form"]);
    for (const k of STATUS_KINDS) expect(isStatusKind(k)).toBe(true);
    // Everything an account sends, and everything the owner files for themselves, takes none.
    for (const k of [
      "paynote",
      "invoice",
      "order",
      "reply",
      "request",
      "proof",
      "formtags",
      "formsnaps",
      "",
      "Form",
      "form ",
      "messages",
    ])
      expect(isStatusKind(k)).toBe(false);
  });

  it("travels inside sealed form answers: the owner reads the address, and it names the visitor's key", () => {
    const owner = generateSealKeys();
    const sealed = sealItem({
      purpose: Purpose.form("frmcore01"),
      readers: [recipientOf(owner)],
      plaintext: utf8(JSON.stringify({ v: 1, formId: "frmcore01", answers: { q: "a" }, replyTo: replyAddress(seed) })),
      anonymous: true,
    });
    const opened = JSON.parse(
      fromUtf8(openItem({ purpose: Purpose.form("frmcore01"), envelope: sealed.envelope, keys: owner })),
    ) as { replyTo: unknown };
    const { recipient, id } = recipientOfAddress(opened.replyTo);
    expect(id).toBe(replyStatusId(seed));
    expect([...recipient.mlkemPublicKey]).toEqual([...replyRecipient(seed).mlkemPublicKey]);
    // The envelope carries no trace of the id or the seed to anyone without the owner's key.
    expect(Buffer.from(sealed.envelope).includes(Buffer.from(replyStatusId(seed)))).toBe(false);
    expect(Buffer.from(sealed.envelope).includes(Buffer.from(toBase64Url(seed)))).toBe(false);
  });
});
