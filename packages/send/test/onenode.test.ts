/**
 * Going on with one QoreChain node is the person's choice, never the default. The consent is set for the length of one
 * check and cleared after, whatever the outcome.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const consent = vi.hoisted(() => ({ calls: [] as (((q: { missing: string }) => Promise<boolean>) | undefined)[] }));
vi.mock("@mizuhiki/chain", async (orig) => ({
  ...(await orig<typeof import("@mizuhiki/chain")>()),
  setOneNodeConsent: (f: ((q: { missing: string }) => Promise<boolean>) | undefined) => consent.calls.push(f),
}));

import { resolveRecipient } from "../src";
import { EXIT, runCli, type CliIo } from "../src/run";
import { setup } from "./world";

beforeEach(() => {
  consent.calls.length = 0;
});

describe("one node", () => {
  it("is refused unless the caller opts in: no consent is ever set by default", async () => {
    const { api, chain } = setup();
    await resolveRecipient(api, "aria", { chain });
    expect(consent.calls).toEqual([]);
  });

  it("is set only for the check when the caller opts in, and cleared after, also when the check fails", async () => {
    const { api, chain } = setup();
    const ask = () => Promise.resolve(true);
    await resolveRecipient(api, "aria", { chain, onOneNode: ask });
    expect(consent.calls).toEqual([ask, undefined]);
    consent.calls.length = 0;
    chain.names.set("aria", "qor1someoneelse");
    await expect(resolveRecipient(api, "aria", { chain, onOneNode: ask })).rejects.toThrow();
    expect(consent.calls).toEqual([ask, undefined]);
  });

  it("is what --allow-one-node does, and the command says it went on", async () => {
    const w = setup();
    let err = "";
    const io: CliIo = {
      out: () => undefined,
      err: (t) => (err += t),
      stdin: () => Promise.resolve(new Uint8Array()),
      env: {},
      cwd: "/",
      openFile: () => Promise.reject(new Error("no files")),
      discover: () => Promise.resolve("https://api.example.org"),
      connect: () => w.api,
      chain: w.chain,
    };
    expect(await runCli(["send", "@aria", "-m", "hi", "--allow-one-node"], io)).toBe(EXIT.ok);
    const ask = consent.calls[0];
    expect(ask).toBeTypeOf("function");
    expect(await ask?.({ missing: "node 2" })).toBe(true);
    expect(err).toContain(
      "Only one QoreChain node answered (node 2 did not). Going on, because you passed --allow-one-node.",
    );

    consent.calls.length = 0;
    expect(await runCli(["send", "@aria", "-m", "hi"], io)).toBe(EXIT.ok);
    expect(consent.calls).toEqual([]);
  });
});
