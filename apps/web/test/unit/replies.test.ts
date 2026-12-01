import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Purpose,
  deriveAccount,
  fromBase64Url,
  fromUtf8,
  newPhrase,
  openItem,
  replyAddress,
  replyKeys,
  replyStatusId,
  sha256Hex,
  statusIdHash,
  toBase64Url,
  verifyRecord,
  type ReplySignature,
  type Signed,
} from "@mizuhiki/core";
import type { Account } from "@/account/AccountProvider";
import { API_URL } from "@/lib/api";
import { SITE_URL } from "@/lib/site";
import {
  checkReplySignature,
  fetchStatus,
  newStatusLink,
  openServedReply,
  readLink,
  sendAnonymousReply,
} from "@/replies/model";

// The device side of replies to anonymous senders (ARCHITECTURE 8n): what the visitor's browser sends and does not send,
// and what the owner's device posts.
const keys = deriveAccount(newPhrase());
const account = { keys, owner: { address: keys.address.bech32 } } as unknown as Account;
const OWNER = keys.address.bech32;

interface Seen {
  url: string;
  init: RequestInit | undefined;
}
function stubFetch(answer: (s: Seen) => unknown): Seen[] {
  const seen: Seen[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      const s = { url, init };
      seen.push(s);
      const body = answer(s);
      return Promise.resolve(
        body instanceof Uint8Array
          ? new Response(body as BodyInit, { status: 200 })
          : new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }),
      );
    }),
  );
  return seen;
}
afterEach(() => vi.unstubAllGlobals());

/** The JSON body a request was sent with. */
function bodyOf(init: RequestInit | undefined): string {
  if (typeof init?.body !== "string") throw new Error("expected a JSON body");
  return init.body;
}

describe("the status link", () => {
  it("puts the seed only after the #, the id in the path, and reads back to the same key", () => {
    const l = newStatusLink(OWNER);
    const u = new URL(l.url);
    expect(l.url.startsWith(`${SITE_URL}/status/`)).toBe(true);
    const seed = toBase64Url(l.seed);
    expect(l.url.split("#")[0]).not.toContain(seed);
    expect(u.hash).toContain(seed);
    expect(l.address.id).toBe(replyStatusId(l.seed));
    const back = readLink(l.address.id, u.hash);
    expect(back).not.toBe("no-key");
    expect(back).not.toBe("mismatch");
    if (typeof back === "string") throw new Error("link not read");
    expect(back.owner).toBe(OWNER);
    expect([...back.seed]).toEqual([...l.seed]);
  });

  it("says what is wrong with a link that has no key, or whose key does not match its address", () => {
    const l = newStatusLink(OWNER);
    const hash = new URL(l.url).hash;
    expect(readLink(l.address.id, "")).toBe("no-key");
    expect(readLink(l.address.id, "#k=short&o=" + OWNER)).toBe("no-key");
    expect(readLink("0".repeat(32), hash)).toBe("mismatch");
    expect(readLink(newStatusLink(OWNER).address.id, hash)).toBe("mismatch");
  });
});

describe("what the visitor's browser sends", () => {
  it("asks for the status by id only: the key is in no part of the request", async () => {
    const l = newStatusLink(OWNER);
    const seen = stubFetch(() => ({
      deliveredAt: new Date().toISOString(),
      expiresAt: new Date().toISOString(),
      owner: OWNER,
      openedShared: false,
      replies: [],
    }));
    await fetchStatus(l.address.id);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe(`${API_URL}/status/${l.address.id}`);
    const everything = JSON.stringify([seen[0]?.url, seen[0]?.init]);
    expect(everything).not.toContain(toBase64Url(l.seed));
    expect(everything).not.toContain("#");
    expect(everything).not.toContain(OWNER);
  });

  it("opens a served reply with the link's key and refuses bytes that are not what the server named", async () => {
    const l = newStatusLink(OWNER);
    const link = { seed: l.seed, owner: OWNER, id: l.address.id };
    // Bytes the server names by one hash but serves as another.
    stubFetch(() => new Uint8Array([1, 2, 3, 4]));
    await expect(
      openServedReply(link, { hash: "a".repeat(64), at: new Date().toISOString(), sig: {} as Signed<ReplySignature> }),
    ).rejects.toThrow(/other than the sealed (reply|item)/);
  });

  it("refuses a reply whose signature names another account, another reply or another status, before asking any node", async () => {
    const l = newStatusLink(OWNER);
    const link = { owner: OWNER, id: l.address.id };
    const good = (over: Partial<Signed<ReplySignature>> = {}, body: Partial<ReplySignature> = {}) =>
      ({
        kind: "reply",
        signer: OWNER,
        signature: {},
        body: {
          status: statusIdHash(l.address.id),
          envelope: "e".repeat(64),
          inReplyTo: "f".repeat(64),
          at: "",
          ...body,
        },
        ...over,
      }) as unknown as Signed<ReplySignature>;
    const hash = "e".repeat(64);
    expect(await checkReplySignature(link, { hash, sig: good({ signer: "qor1other" }) })).toBe("failed");
    expect(await checkReplySignature(link, { hash, sig: good({}, { envelope: "d".repeat(64) }) })).toBe("failed");
    expect(await checkReplySignature(link, { hash, sig: good({}, { status: statusIdHash("0".repeat(32)) }) })).toBe(
      "failed",
    );
  });
});

describe("what the owner's device posts", () => {
  const visitor = newStatusLink(OWNER);
  const original = { envelope: "c".repeat(64), text: "Is the studio free in March?", replyTo: visitor.address };

  it("posts sealed bytes and a signature, never the text: only the visitor's key (and the owner's) opens it", async () => {
    const seen = stubFetch((s) => {
      const b = JSON.parse(bodyOf(s.init)) as { envelope: string };
      return { hash: sha256Hex(fromBase64Url(b.envelope)) };
    });
    const text = "Yes, the 12th to the 16th. I will hold it.";
    const r = await sendAnonymousReply({ account, token: "session-token", original, text });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe(`${API_URL}/owner/inbox/${original.envelope}/reply`);
    expect((seen[0]?.init?.headers as Record<string, string>).authorization).toBe("Bearer session-token");
    const raw = bodyOf(seen[0]?.init);
    expect(raw).not.toContain(text);
    expect(raw).not.toContain(toBase64Url(visitor.seed));
    const body = JSON.parse(raw) as { envelope: string; sig: Signed<ReplySignature> };
    const bytes = fromBase64Url(body.envelope);
    expect(sha256Hex(bytes)).toBe(r.hash);
    // The visitor's key from the seed opens it; so does the owner's own key; another seed does not.
    const plain = JSON.parse(
      fromUtf8(
        openItem({ purpose: Purpose.reply(visitor.address.id), envelope: bytes, keys: replyKeys(visitor.seed) }),
      ),
    ) as { text: string; from: string; inReplyTo: string };
    expect(plain).toMatchObject({ text, from: OWNER, inReplyTo: original.envelope });
    expect(
      JSON.parse(fromUtf8(openItem({ purpose: Purpose.reply(visitor.address.id), envelope: bytes, keys: keys.seal })))
        .text,
    ).toBe(text);
    expect(() =>
      openItem({
        purpose: Purpose.reply(visitor.address.id),
        envelope: bytes,
        keys: replyKeys(newStatusLink(OWNER).seed),
      }),
    ).toThrow();
    // The signature names this reply, this status and that message, and checks against the owner's key.
    const signed = verifyRecord(body.sig, { kind: "reply", signer: OWNER, pqPublicKey: keys.pq.publicKey });
    expect(signed).toMatchObject({
      status: statusIdHash(visitor.address.id),
      envelope: r.hash,
      inReplyTo: original.envelope,
    });
  });

  it("refuses to seal to a damaged reply address, and sends nothing", async () => {
    const seen = stubFetch(() => ({}));
    for (const replyTo of [
      { ...replyAddress(visitor.seed), mlkem: "AAAA" },
      { ...replyAddress(visitor.seed), id: "nope" },
      null,
      "text",
    ])
      await expect(
        sendAnonymousReply({ account, token: "t", original: { ...original, replyTo }, text: "hi" }),
      ).rejects.toThrow();
    expect(seen).toHaveLength(0);
  });

  it("does not trust a receipt for something other than what was sealed", async () => {
    stubFetch(() => ({ hash: "0".repeat(64) }));
    await expect(sendAnonymousReply({ account, token: "t", original, text: "hi" })).rejects.toThrow(/Do not trust/);
  });
});
