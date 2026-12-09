import { describe, expect, it } from "vitest";
import { Purpose, fromUtf8, openItem, utf8 } from "@mizuhiki/core";
import { ChainError } from "@mizuhiki/chain";
import { EXIT, runCli, typeOfFile, type CliIo } from "../src/run";
import { ApiError, SendError } from "../src";
import { setup } from "./world";

interface Run {
  code: number;
  out: string;
  err: string;
}

/** Runs the command against the in-memory world; files and standard input are given as text. */
async function cli(
  argv: string[],
  w = setup(),
  extra: { stdin?: string; files?: Record<string, string>; env?: Record<string, string>; io?: Partial<CliIo> } = {},
): Promise<Run & { w: ReturnType<typeof setup> }> {
  let out = "";
  let err = "";
  const io: CliIo = {
    out: (t) => (out += t),
    err: (t) => (err += t),
    stdin: () => Promise.resolve(utf8(extra.stdin ?? "")),
    env: extra.env ?? {},
    cwd: "/work",
    openFile: (path) => {
      const content = extra.files?.[path];
      if (content === undefined)
        throw new SendError("usage", `“${path}” cannot be read: no such file. Nothing was sent.`);
      return Promise.resolve({ size: content.length, source: new Blob([content]) });
    },
    discover: (site) => Promise.resolve(`https://api.for.${new URL(site).hostname}`),
    connect: () => w.api,
    chain: w.chain,
    ...extra.io,
  };
  const code = await runCli(argv, io);
  return { code, out, err, w };
}

const opened = (w: ReturnType<typeof setup>, hash: string) =>
  JSON.parse(
    fromUtf8(
      openItem({
        purpose: Purpose.message,
        envelope: w.api.envelopes.get(hash) ?? new Uint8Array(),
        keys: w.owner.acct.seal,
      }),
    ),
  ) as { text: string; contact: string; files: { name: string; type: string; size: number }[] };

describe("mizuhiki send", () => {
  it("sends a message and prints the receipt on stdout and the steps on stderr", async () => {
    const r = await cli(["send", "@aria", "--message", "hello Aria"]);
    expect(r.code).toBe(EXIT.ok);
    const hash = /envelope\s+([0-9a-f]{64})/.exec(r.out)?.[1] ?? "";
    expect(hash).toHaveLength(64);
    expect(r.out).toContain("Sealed for Aria Kapoor (@aria). Only they can open it.");
    expect(r.out).toContain("readers       1");
    expect(r.out).toContain("keys checked  On both QoreChain nodes at block 1,234,567");
    expect(r.err).toContain("Checking @aria on QoreChain...");
    expect(r.err).toContain("Sealing it so only they can open it...");
    expect(r.err).toContain("Uploading the sealed copy...");
    expect(opened(r.w, hash).text).toBe("hello Aria");
  });

  it("sends a file from a path relative to where the command was run, with its name and type", async () => {
    const r = await cli(["send", "@aria", "contract.pdf", "-m", "signed"], setup(), {
      files: { "/work/contract.pdf": "%PDF-1.7 fake" },
    });
    expect(r.code).toBe(EXIT.ok);
    const o = opened(r.w, /envelope\s+([0-9a-f]{64})/.exec(r.out)?.[1] ?? "");
    expect(o.text).toBe("signed");
    expect(o.files).toMatchObject([{ name: "contract.pdf", type: "application/pdf", size: 13 }]);
    expect(r.out).toContain("files         1");
  });

  it("reads the message from standard input with -", async () => {
    const r = await cli(["send", "aria", "-"], setup(), { stdin: "line one\nline two\n" });
    expect(r.code).toBe(EXIT.ok);
    expect(opened(r.w, /envelope\s+([0-9a-f]{64})/.exec(r.out)?.[1] ?? "").text).toBe("line one\nline two\n");
  });

  it("prints the receipt as JSON with --json, and nothing else on stdout", async () => {
    const r = await cli(["send", "@aria", "--message", "hi", "--json", "--quiet", "--contact", "Dana"]);
    expect(r.code).toBe(EXIT.ok);
    expect(r.err).toBe("");
    const j = JSON.parse(r.out) as {
      hash: string;
      to: { name: string };
      keysChecked: { nodes: number; block: number };
      readers: number;
    };
    expect(j).toMatchObject({ to: { name: "aria" }, keysChecked: { nodes: 2, block: 1_234_567 }, readers: 1 });
    expect(opened(r.w, j.hash).contact).toBe("Dana");
  });

  it("finds the API from the site, or takes --api, or the environment", async () => {
    const used: string[] = [];
    const w = setup();
    const io = { connect: (u: string) => (used.push(u), w.api) };
    await cli(["send", "@aria", "-m", "a"], w, { io });
    await cli(["send", "@aria", "-m", "b", "--site", "https://other.example"], w, { io });
    await cli(["send", "@aria", "-m", "c", "--api", "https://given.example/"], w, { io });
    await cli(["send", "@aria", "-m", "d"], w, { io, env: { MIZUHIKI_API: "http://127.0.0.1:4051" } });
    expect(used).toEqual([
      "https://api.for.mizuhiki-app.vercel.app",
      "https://api.for.other.example",
      "https://given.example",
      "http://127.0.0.1:4051",
    ]);
  });
});

describe("mizuhiki check", () => {
  it("runs the checks and sends nothing", async () => {
    const r = await cli(["check", "@aria"]);
    expect(r.code).toBe(EXIT.ok);
    expect(r.out).toBe("@aria can be sent to. Nothing was sealed or sent.\n");
    expect(r.w.api.calls.filter((c) => c.startsWith("POST") || c.startsWith("PUT"))).toEqual([]);
    expect(r.w.api.envelopes.size).toBe(0);
  });
  it("takes only a name", async () => {
    expect((await cli(["check", "@aria", "file.txt"])).code).toBe(EXIT.usage);
    expect((await cli(["check", "@aria", "-m", "x"])).code).toBe(EXIT.usage);
  });
});

describe("exit codes and what is said when it does not send", () => {
  const notSent = (r: Run) => expect(r.err).toMatch(/^(Checking [^\n]*\n( {2}[^\n]*\n)*)?mizuhiki: not sent\. /);

  it("2 for input that is wrong, and nothing is checked or sent", async () => {
    for (const argv of [
      [],
      ["frobnicate", "@aria"],
      ["send"],
      ["send", "@aria"],
      ["send", "@aria", "--nope"],
      ["send", "@ar/ia", "-m", "x"],
      ["send", "@aria", "-", "-"],
      ["send", "@aria", "-", "-m", "twice"],
      ["send", "@aria", "missing.txt"],
      ["send", "@aria", "-m", "x", "--api", "http://insecure.example"],
    ]) {
      const w = setup();
      const r = await cli(argv, w, { stdin: "x" });
      expect(r.code, argv.join(" ")).toBe(EXIT.usage);
      notSent(r);
      expect(
        w.api.calls.filter((c) => c.startsWith("GET /pages")),
        argv.join(" "),
      ).toEqual([]);
      expect(w.api.envelopes.size).toBe(0);
    }
  });

  it("2 for standard input that is not text", async () => {
    const r = await cli(["send", "@aria", "-"], setup(), {
      io: { stdin: () => Promise.resolve(new Uint8Array([0xff, 0xfe, 0x00])) },
    });
    expect(r.code).toBe(EXIT.usage);
    expect(r.err).toContain("not text");
  });

  it("3 when there is no such page", async () => {
    const w = setup();
    w.api.page = null;
    const r = await cli(["send", "@aria", "-m", "x"], w);
    expect(r.code).toBe(EXIT.notFound);
    expect(r.err).toContain("There is no Mizuhiki page called @aria. Nothing was sent.");
  });

  it("4 when a check fails, saying which, and nothing is uploaded", async () => {
    const w = setup();
    w.chain.names.set("aria", "qor1someoneelse");
    const r = await cli(["send", "@aria", "-m", "x"], w);
    expect(r.code).toBe(EXIT.refused);
    notSent(r);
    expect(r.err).toContain("someone else's");
    expect(w.api.calls.filter((c) => c.startsWith("POST") || c.startsWith("PUT"))).toEqual([]);

    const k = setup();
    k.chain.registered = null;
    expect((await cli(["send", "@aria", "-m", "x"], k)).code).toBe(EXIT.refused);
  });

  it("5 when QoreChain or the API cannot be reached, or the nodes disagree", async () => {
    const a = setup();
    a.chain.resolveOwner = () =>
      Promise.reject(
        new ChainError("NETWORK", "Neither QoreChain node answered, so nothing was sealed. Try again in a moment."),
      );
    expect((await cli(["send", "@aria", "-m", "x"], a)).code).toBe(EXIT.retry);
    const b = setup();
    b.chain.floor = { version: 99 };
    expect((await cli(["send", "@aria", "-m", "x"], b)).code).toBe(EXIT.retry);
    const c = await cli(["send", "@aria", "-m", "x"], setup(), {
      io: {
        discover: () =>
          Promise.reject(
            new SendError("retry", "https://x could not be reached to find out where its API is. Nothing was sent."),
          ),
      },
    });
    expect(c.code).toBe(EXIT.retry);
  });

  it("6 when the server will not take it, with the server's words", async () => {
    const w = setup();
    w.api.failDrop = new ApiError(
      409,
      "REQUEST_CLOSED",
      "This request is closed. Nothing was stored.",
      "nothing-stored",
    );
    const r = await cli(["send", "@aria", "-m", "x"], w);
    expect(r.code).toBe(EXIT.rejected);
    expect(r.err).toContain("mizuhiki: not sent. This request is closed. Nothing was stored.");
  });

  it("6 when the server answers with something other than what was sealed, and says pieces may remain", async () => {
    const v = setup();
    v.api.wrongHash = true;
    const s = await cli(["send", "@aria", "-m", "x"], v);
    expect(s.code).toBe(EXIT.rejected);
    expect(s.err).toContain("Do not trust a receipt");
    expect(s.err).toContain("deletes them within a day");
  });

  it("1 for something nobody expected, with the words a person can use", async () => {
    const w = setup();
    w.api.post = () => Promise.reject(new RangeError("boom"));
    const r = await cli(["send", "@aria", "-m", "x"], w);
    expect(r.code).toBe(EXIT.failed);
    expect(r.err).toContain("mizuhiki: not sent. This could not be sealed and sent. Nothing was sent.");
    expect(r.err).not.toContain("boom");
  });

  it("never prints a stack trace or a library's raw message for something unexpected", async () => {
    const w = setup();
    w.chain.pqKey = () => {
      throw new RangeError("Maximum call stack at node_modules/x/y.js:1:1");
    };
    const r = await cli(["send", "@aria", "-m", "x"], w);
    expect(r.err).not.toContain("node_modules");
    expect(r.err).toContain("mizuhiki: not sent.");
    expect(r.err).toContain("Nothing was sent.");
  });
});

describe("help", () => {
  it("checks and sends to a QoreChain address with no card: sealed to its ML-KEM-1024 key alone (W7.3)", async () => {
    const w = setup();
    w.api.cards.clear();
    const check = await cli(["check", w.owner.address], w);
    expect(check.code, check.err).toBe(EXIT.ok);
    expect(check.out).toContain(`${w.owner.address} can be sent to.`);
    expect(check.err).toContain("sealed to its ML-KEM-1024 key on QoreChain alone");
    const sent = await cli(["send", w.owner.address, "--message", "To your key alone."], w);
    expect(sent.code, sent.err).toBe(EXIT.ok);
    expect(sent.out).toContain("ML-KEM-1024 alone, to the key this address registered on QoreChain");
    const [hash] = [...w.api.envelopes.keys()];
    const env = w.api.envelopes.get(hash ?? "") ?? new Uint8Array();
    expect(
      JSON.parse(fromUtf8(openItem({ purpose: Purpose.message, envelope: env, keys: w.owner.acct.seal }))),
    ).toMatchObject({
      text: "To your key alone.",
    });
    const badChecksum = `${w.owner.address.slice(0, -1)}${w.owner.address.endsWith("q") ? "p" : "q"}`;
    expect((await cli(["send", badChecksum, "--message", "x"], w)).code).toBe(EXIT.usage);
  });

  it("shows usage, the options and every exit code", async () => {
    const r = await cli(["--help"]);
    expect(r.code).toBe(EXIT.ok);
    for (const s of [
      "mizuhiki send <@name | qor1… | 0x…>",
      "ML-KEM-1024 key it registered on QoreChain alone",
      "--message",
      "--allow-one-node",
      "--json",
      "Exit codes",
      "0 sent",
      "6 the server",
    ])
      expect(r.out, s).toContain(s);
    expect((await cli(["send", "--help"])).out).toContain("Usage");
    expect((await cli(["--version"])).out).toMatch(/^\d+\.\d+\.\d+\n$/);
  });
});

describe("typeOfFile", () => {
  it("names common types and falls back to a plain binary", () => {
    expect(typeOfFile("/a/b/Scan.PDF")).toBe("application/pdf");
    expect(typeOfFile("photo.jpeg")).toBe("image/jpeg");
    expect(typeOfFile("noextension")).toBe("application/octet-stream");
    expect(typeOfFile("weird.xyz")).toBe("application/octet-stream");
  });
});
