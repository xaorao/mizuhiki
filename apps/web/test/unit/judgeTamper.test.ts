/** /judge, section 4: one byte, a key that is not a reader, a replay: each refused by the product's own openItem. */
import { describe, expect, it } from "vitest";
import { generateSealKeys } from "@qorechain/qoreseal";
import {
  KINDS,
  flipByte,
  makeSample,
  regionAt,
  regionsOf,
  replaysFor,
  sweepEveryByte,
  tryOpen,
  type SampleKind,
} from "../../src/judge/tamper";

const TEXT = "Hello Aria. This note was sealed on the check-it-yourself page.";

describe.each(Object.keys(KINDS) as SampleKind[])("a %s sealed here", (kind) => {
  const sample = makeSample(kind, TEXT);
  const env = sample.sealed.envelope;

  it("opens for both of its readers and for nobody else", () => {
    for (const keys of sample.readers) expect(tryOpen(sample, env, { keys })).toEqual({ opened: true, text: TEXT });
    expect(tryOpen(sample, env, { keys: generateSealKeys() })).toMatchObject({
      opened: false,
      code: "NOT_A_READER",
      qoreseal: { code: "DECRYPTION_FAILED" },
    });
  });

  it("names every byte of the envelope in exactly one part", () => {
    const regions = regionsOf(env);
    expect(regions[0]?.from).toBe(0);
    expect(regions[regions.length - 1]?.to).toBe(env.length);
    regions.forEach((r, i) => {
      if (i > 0) expect(r.from, r.id).toBe(regions[i - 1]!.to);
    });
    expect(regionAt(regions, env.length - 1)?.id).toBe("tag");
    expect(regionAt(regions, env.length - 17)?.id).toBe("cipher");
    expect(regionAt(regions, 0)?.id).toBe("magic");
  });

  it("refuses a flipped byte in each part, as the product and as QoreSeal", () => {
    for (const r of regionsOf(env)) {
      const at = Math.floor((r.from + r.to) / 2);
      const a = tryOpen(sample, flipByte(env, at), { keys: sample.readers[0] });
      expect(a.opened, `${r.id} byte ${at}`).toBe(false);
      if (!a.opened) expect(a.qoreseal, r.id).not.toBeNull();
    }
    // The message and its tag are reported as changed, not as a wrong reader.
    const cipher = regionsOf(env).find((r) => r.id === "cipher")!;
    expect(tryOpen(sample, flipByte(env, cipher.from + 3), { keys: sample.readers[0] })).toMatchObject({
      code: "TAMPERED",
    });
    expect(tryOpen(sample, flipByte(env, env.length - 1), { keys: sample.readers[1] })).toMatchObject({
      code: "TAMPERED",
    });
  });

  it("refuses every replay, and the right use still opens", () => {
    for (const r of replaysFor(sample)) {
      const a = tryOpen(sample, env, r.how);
      expect(a.opened, r.id).toBe(false);
    }
    expect(tryOpen(sample, env, { keys: sample.readers[0] }).opened).toBe(true);
  });

  it("flipping a byte changes the envelope's id and nothing else", () => {
    const bad = flipByte(env, 100);
    expect(bad.length).toBe(env.length);
    expect(bad.filter((b, i) => b !== env[i])).toHaveLength(1);
    expect(() => flipByte(env, env.length)).toThrow(RangeError);
    expect(() => flipByte(env, -1)).toThrow(RangeError);
  });
});

describe("a replay is told by what it was sealed for", () => {
  it("a message cannot be replayed as a file, a note, a room's message, on another network, or with a context", () => {
    const sample = makeSample("message", TEXT);
    const by = Object.fromEntries(
      replaysFor(sample).map((r) => [r.id, tryOpen(sample, sample.sealed.envelope, r.how)]),
    );
    expect(Object.keys(by).sort()).toEqual(["chain", "context", "file", "paynote", "room"]);
    for (const id of ["file", "paynote", "room", "chain"]) expect(by[id], id).toMatchObject({ code: "NOT_A_READER" });
    expect(by.context).toMatchObject({ code: "TAMPERED" });
  });

  it("an invoice bound to INV-0007 does not open as INV-0008, with no number, or as another invoice", () => {
    const sample = makeSample("invoice", TEXT);
    const by = Object.fromEntries(
      replaysFor(sample).map((r) => [r.id, tryOpen(sample, sample.sealed.envelope, r.how)]),
    );
    expect(by.number).toMatchObject({ opened: false, code: "TAMPERED" });
    expect(by.nonumber).toMatchObject({ opened: false, code: "TAMPERED" });
    expect(by.otherInvoice).toMatchObject({ opened: false, code: "NOT_A_READER" });
    expect(by.message).toMatchObject({ opened: false, code: "NOT_A_READER" });
  });
});

describe("trying every byte", () => {
  it("opens none of the changed copies, accounts for every byte, and can be stopped", async () => {
    const sample = makeSample("message", TEXT);
    const total = sample.sealed.envelope.length;
    const sweep = await sweepEveryByte(
      sample,
      () => undefined,
      () => false,
    );
    expect(sweep).not.toBeNull();
    expect(sweep!.total).toBe(total);
    expect(sweep!.opened).toBe(0);
    expect(Object.values(sweep!.byCode).reduce((a, b) => a + b, 0)).toBe(total);
    expect(sweep!.byRegion.reduce((a, r) => a + r.tried, 0)).toBe(total);
    expect(sweep!.byRegion.every((r) => r.refused === r.tried)).toBe(true);
    let calls = 0;
    const stopped = await sweepEveryByte(
      sample,
      () => undefined,
      () => ++calls > 0,
    );
    expect(stopped).toBeNull();
  }, 120_000);
});
