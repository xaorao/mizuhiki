import { describe, expect, it } from "vitest";
import { signRecipientCard } from "@qorechain/qoreseal";
import { CHAIN_ID, publicRecipient } from "@mizuhiki/core";
import { ChainError } from "@mizuhiki/chain";
import { ApiError, fetchPage, isSendError, parseName, resolveRecipient, resolveServed, SendError } from "../src";
import { CHECK, apiFor, chainFor, makeOwner, manifestOf, messageBlock, passKey, setup, signPage } from "./world";

const rejection = async (p: Promise<unknown>): Promise<SendError> => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(SendError);
    return e as SendError;
  }
  throw new Error("expected a refusal");
};

describe("parseName", () => {
  it("takes @name, name and NAME", () => {
    expect(parseName("@aria")).toBe("aria");
    expect(parseName("  Aria ")).toBe("aria");
  });
  it("refuses what cannot be a name instead of tidying it into a different one", () => {
    for (const bad of ["", "@", "a", "@ar/ia", "ar ia", "@@aria", "admin", ".aria", "x".repeat(31)]) {
      expect(() => parseName(bad), bad).toThrow(SendError);
    }
    try {
      parseName("@ar/ia");
    } catch (e) {
      expect((e as SendError).kind).toBe("usage");
      expect((e as SendError).message).toContain("Nothing was sent");
    }
  });
});

describe("resolveRecipient", () => {
  it("resolves a page that checks against QoreChain, with how its keys were read", async () => {
    const { owner, api, chain } = setup(3);
    const r = await resolveRecipient(api, "@aria", { chain });
    expect(r.name).toBe("aria");
    expect(r.address).toBe(owner.address);
    expect(r.displayName).toBe("Aria Kapoor");
    expect(r.pageVersion).toBe(3);
    expect(r.keyCheck).toEqual(CHECK);
    expect(r.extraReaders).toEqual([]);
    expect(r.limits).toEqual({ allowFiles: true, maxFileMB: 5, greeting: "Hi, send me anything private here." });
  });

  it("adds the readers the owner's page lists for messages, and only those", async () => {
    const owner = makeOwner();
    const messages = passKey(2_000_000);
    const payments = passKey(2_000_001);
    payments.entry.kinds = ["payments"];
    const expired = passKey(2_000_002);
    expired.entry.until = "2021-01-01T00:00:00.000Z";
    const record = signPage(
      owner,
      manifestOf(owner, 4, { periodKeys: [messages.entry, payments.entry, expired.entry] }),
    );
    const r = await resolveRecipient(apiFor(owner, record), "aria", { chain: chainFor(owner) });
    expect(r.extraReaders).toHaveLength(1);
    expect(r.extraReaders[0]?.mlkemPublicKey).toEqual(publicRecipient(messages.keys).mlkemPublicKey);
  });

  it("says there is no page when the server has none, or has moved it", async () => {
    const { api, chain } = setup();
    api.page = null;
    const e = await rejection(resolveRecipient(api, "aria", { chain }));
    expect(e.kind).toBe("not-found");
    expect(e.message).toBe("There is no Mizuhiki page called @aria. Nothing was sent.");
  });

  it("refuses a page the owner turned messages off on, naming the reason", async () => {
    const owner = makeOwner();
    const record = signPage(owner, manifestOf(owner, 2, { blocks: [messageBlock({ on: false })] }));
    const e = await rejection(resolveRecipient(apiFor(owner, record), "aria", { chain: chainFor(owner) }));
    expect(e.kind).toBe("not-found");
    expect(e.message).toBe("@aria does not take private messages on their page. Nothing was sent.");
  });

  it("refuses when our server names a different owner than the page's signer", async () => {
    const { api, chain } = setup();
    const page = api.page;
    if (!page) throw new Error("setup");
    page.registry = { owner: makeOwner().address, cardHash: "00" };
    const e = await rejection(resolveRecipient(api, "aria", { chain }));
    expect(e.kind).toBe("refused");
    expect(e.message).toContain("not signed by the account that owns the name");
  });

  it("refuses when QoreChain says the name is someone else's, whatever the server says", async () => {
    const { api, chain } = setup();
    chain.names.set("aria", makeOwner().address);
    const e = await rejection(resolveRecipient(api, "aria", { chain }));
    expect(e.kind).toBe("refused");
    expect(e.message).toContain("someone else's");
  });

  it("refuses a page whose signature does not match the key on QoreChain", async () => {
    const { api, chain } = setup();
    chain.registered = { publicKey: makeOwner().acct.pq.publicKey, possessionProven: true };
    const e = await rejection(resolveRecipient(api, "aria", { chain }));
    expect(e.kind).toBe("refused");
    expect(e.message).toContain("does not match the owner's key on chain");
  });

  it("refuses a page older than the floor its owner recorded, as a reason to try again", async () => {
    const { api, chain } = setup(3);
    chain.floor = { version: 4 };
    const e = await rejection(resolveRecipient(api, "aria", { chain }));
    expect(e.kind).toBe("retry");
    expect(e.message).toContain("older copy of this page");
  });

  it("asks QoreChain for the page, the floor and the keys together, and still refuses in the order it always did", async () => {
    const { owner, api, chain } = setup(3);
    const started: string[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const waiting: typeof chain = {
      ...chain,
      assertOwnsName: async (n, a) => {
        started.push("owner");
        await gate;
        return chain.assertOwnsName(n, a);
      },
      pqKey: async (a) => {
        started.push("key");
        await gate;
        return chain.pqKey(a);
      },
      pageFloor: async (a) => {
        started.push("floor");
        await gate;
        return chain.pageFloor(a);
      },
      resolveOwner: async (a, c) => {
        started.push("card");
        await gate;
        return chain.resolveOwner(a, c);
      },
    };
    const done = resolveRecipient(api, "@aria", { chain: waiting });
    await new Promise((r) => setTimeout(r, 0));
    expect(started.sort()).toEqual(["card", "floor", "key", "owner"]);
    release();
    expect((await done).address).toBe(owner.address);

    // With everything wrong at once, the page's own check is what is reported, then the floor, then the keys.
    const broken = setup(3);
    broken.chain.names.set("aria", makeOwner().address);
    broken.chain.floor = { version: 9 };
    broken.chain.resolveOwner = () => Promise.reject(new TypeError("fetch failed"));
    const first = await rejection(resolveRecipient(broken.api, "@aria", { chain: broken.chain }));
    expect(first.message).toContain("someone else's");
    broken.chain.names.set("aria", broken.owner.address);
    const second = await rejection(resolveRecipient(broken.api, "@aria", { chain: broken.chain }));
    expect(second.kind).toBe("retry");
  });

  it("accepts a page exactly at the floor", async () => {
    const { api, chain } = setup(4);
    chain.floor = { version: 4 };
    await expect(resolveRecipient(api, "aria", { chain })).resolves.toMatchObject({ pageVersion: 4 });
  });

  it("refuses a card whose sealing key is not the one on QoreChain (a server swapping the key it seals to)", async () => {
    const { api, chain, owner } = setup();
    const attacker = makeOwner();
    // A card for the owner's address but the attacker's sealing key, signed by the attacker's keys.
    const forged = signRecipientCard({
      chainId: CHAIN_ID,
      address: owner.address,
      keys: attacker.acct.seal,
      classicalKey: owner.acct.classical,
      pqKey: attacker.acct.pq,
    });
    if (api.page) api.page.card = forged;
    const e = await rejection(resolveRecipient(api, "aria", { chain }));
    expect(e.kind).toBe("refused");
    expect(e.message).toContain("does not match the key on QoreChain");
  });

  it("fetches the card when the page came without one, and refuses when there is none", async () => {
    const a = setup();
    if (a.api.page) a.api.page.card = null;
    await expect(resolveRecipient(a.api, "aria", { chain: a.chain })).resolves.toMatchObject({ name: "aria" });
    expect(a.api.calls).toContain(`GET /cards/${a.owner.address}`);

    const b = setup();
    if (b.api.page) b.api.page.card = null;
    b.api.cards.clear();
    const e = await rejection(resolveRecipient(b.api, "aria", { chain: b.chain }));
    expect(e.kind).toBe("refused");
    expect(e.message).toContain("has not set up sealing yet");
  });

  it("refuses what is not a page at all", async () => {
    const { api, chain } = setup();
    api.get = () => Promise.resolve({ hello: "world" } as never);
    const e = await rejection(resolveRecipient(api, "aria", { chain }));
    expect(e.kind).toBe("refused");
  });

  it("treats the nodes disagreeing, or neither answering, as a reason to try again and never as a forgery", async () => {
    const a = setup();
    a.chain.resolveOwner = () =>
      Promise.reject(
        new ChainError(
          "REFUSED",
          "QoreChain's two public nodes give different answers about this account, so nothing was sealed. Try again in a minute.",
          {
            detail: "NODES_DISAGREE",
          },
        ),
      );
    expect((await rejection(resolveRecipient(a.api, "aria", { chain: a.chain }))).kind).toBe("retry");

    const b = setup();
    b.chain.assertOwnsName = () =>
      Promise.reject(
        new ChainError("NETWORK", "Neither QoreChain node answered, so nothing was sealed. Try again in a moment."),
      );
    expect((await rejection(resolveRecipient(b.api, "aria", { chain: b.chain }))).kind).toBe("retry");

    const c = setup();
    c.chain.pqKey = () => Promise.reject(new TypeError("fetch failed"));
    expect((await rejection(resolveRecipient(c.api, "aria", { chain: c.chain }))).kind).toBe("retry");
  });

  it("treats the API being down as a reason to try again", async () => {
    const { api, chain } = setup();
    api.get = () =>
      Promise.reject(
        new ApiError(
          503,
          "CHAIN_UNREACHABLE",
          "QoreChain could not be reached just now. Nothing was changed.",
          "nothing-changed",
        ),
      );
    const e = await rejection(resolveRecipient(api, "aria", { chain }));
    expect(isSendError(e, "retry")).toBe(true);
    expect(e.message).toContain("QoreChain could not be reached just now");
  });

  it("checks a page the caller's own server already fetched, without asking the API for it again", async () => {
    const { api, chain, owner } = setup(3);
    const served = await fetchPage(api, "@aria");
    expect(api.calls).toEqual(["GET /pages/aria"]);
    api.calls.length = 0;
    const r = await resolveServed(api, "aria", served, { chain });
    expect(r.address).toBe(owner.address);
    expect(api.calls).toEqual([]);
    // What it was handed is checked as hard as what it fetched itself.
    chain.names.set("aria", makeOwner().address);
    const e = await rejection(resolveServed(api, "aria", served, { chain }));
    expect(e.kind).toBe("refused");
  });

  it("fetchPage says what the server said: no page, a moved page, or not a page", async () => {
    const { api } = setup();
    api.page = null;
    expect((await rejection(fetchPage(api, "aria"))).kind).toBe("not-found");
    api.get = () => Promise.reject(new ApiError(410, "MOVED", "This @aria no longer points here.", "nothing-changed"));
    expect((await rejection(fetchPage(api, "aria"))).message).toBe(
      "@aria no longer points at that page. Nothing was sent.",
    );
    api.get = () => Promise.resolve("<html>" as never);
    expect((await rejection(fetchPage(api, "aria"))).kind).toBe("refused");
  });
});
