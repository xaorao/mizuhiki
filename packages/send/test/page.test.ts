import { describe, expect, it } from "vitest";
import { verifyPage, type PageChainReads } from "../src";
import { chainFor, makeOwner, manifestOf, signPage } from "./world";

const served = (o: ReturnType<typeof makeOwner>, version = 1) => ({
  record: signPage(o, manifestOf(o, version)),
  registry: { owner: o.address, cardHash: "00" },
});

describe("verifyPage", () => {
  it("returns the page when the name, the signer and the signature all check against QoreChain", async () => {
    const o = makeOwner();
    const m = await verifyPage("aria", served(o), chainFor(o));
    expect(m.name).toBe("aria");
    expect(m.address).toBe(o.address);
  });

  it("refuses a page for a different name", async () => {
    const o = makeOwner();
    await expect(verifyPage("bob", served(o), chainFor(o))).rejects.toThrow("This page is for a different name.");
  });

  it("refuses a page signed by someone other than the account our server says owns the name", async () => {
    const o = makeOwner();
    const other = makeOwner();
    const s = served(o);
    await expect(
      verifyPage("aria", { ...s, registry: { owner: other.address, cardHash: "00" } }, chainFor(o)),
    ).rejects.toThrow("not signed by the account that owns the name");
  });

  it("refuses when QoreChain says the name belongs to another account", async () => {
    const o = makeOwner();
    const chain = chainFor(o);
    chain.names.set("aria", makeOwner().address);
    await expect(verifyPage("aria", served(o), chain)).rejects.toThrow("someone else's");
  });

  it("refuses when the owner's signing key is not registered, or its possession is not proven", async () => {
    const o = makeOwner();
    const none = chainFor(o);
    none.registered = null;
    await expect(verifyPage("aria", served(o), none)).rejects.toThrow("signing key is not registered");
    const unproven = chainFor(o);
    unproven.registered = { publicKey: o.acct.pq.publicKey, possessionProven: false };
    await expect(verifyPage("aria", served(o), unproven)).rejects.toThrow("signing key is not registered");
  });

  it("refuses a page changed after it was signed", async () => {
    const o = makeOwner();
    const s = served(o);
    s.record.body.displayName = "Someone Else";
    await expect(verifyPage("aria", s, chainFor(o))).rejects.toThrow("does not match the owner's key on chain");
  });

  it("refuses a page signed with a key other than the one registered on QoreChain", async () => {
    const o = makeOwner();
    const chain = chainFor(o);
    chain.registered = { publicKey: makeOwner().acct.pq.publicKey, possessionProven: true };
    await expect(verifyPage("aria", served(o), chain)).rejects.toThrow("does not match the owner's key on chain");
  });

  it("lets a chain that cannot answer through as that error, not as a mismatch", async () => {
    const o = makeOwner();
    const down: PageChainReads = {
      assertOwnsName: () => Promise.reject(new TypeError("fetch failed")),
      pqKey: () => Promise.reject(new TypeError("fetch failed")),
    };
    await expect(verifyPage("aria", served(o), down)).rejects.toBeInstanceOf(TypeError);
  });
  it("asks QoreChain for the owner and for the key together, so a phone waits for one round of answers, not two", async () => {
    const o = makeOwner();
    const real = chainFor(o);
    const started: string[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const reads: PageChainReads = {
      assertOwnsName: async (n, a) => {
        started.push("owner");
        await gate;
        return real.assertOwnsName(n, a);
      },
      pqKey: async (a) => {
        started.push("key");
        await gate;
        return real.pqKey(a);
      },
    };
    const done = verifyPage("aria", served(o), reads);
    // Neither answer is in yet, and both reads have gone out.
    await Promise.resolve();
    expect(started.sort()).toEqual(["key", "owner"]);
    release();
    expect((await done).name).toBe("aria");
  });

  it("says the same thing as before when both reads fail: the owner first, then the key, and no unhandled rejection", async () => {
    const o = makeOwner();
    const reads: PageChainReads = {
      assertOwnsName: () => Promise.reject(new Error("This name belongs to someone else.")),
      pqKey: () => Promise.reject(new TypeError("fetch failed")),
    };
    await expect(verifyPage("aria", served(o), reads)).rejects.toThrow("belongs to someone else");
    const keyDown: PageChainReads = { assertOwnsName: () => Promise.resolve(), pqKey: () => reads.pqKey("") };
    await expect(verifyPage("aria", served(o), keyDown)).rejects.toBeInstanceOf(TypeError);
  });
});
