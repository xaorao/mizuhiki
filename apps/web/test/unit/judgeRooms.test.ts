/**
 * /judge, section 5 (rooms): the in-browser run on the room engine's own sealing code (rooms/crypto.ts), and what a
 * removed member can and cannot do with the keys they kept.
 */
import { describe, expect, it } from "vitest";
import {
  openKeyAs,
  openPostAs,
  openPostForcing,
  openPostRelabelled,
  personOf,
  post,
  relabelEpoch,
  remove,
  startRun,
  type Run,
} from "../../src/judge/roomsRun";

const FIRST = "Welcome, both of you. Offer figures below.";
const SECOND = "Cleo is out. Our floor is 84,000.";

function scenario(): Run {
  let run = startRun();
  run = post(run, "Ana", FIRST);
  run = remove(run, "Cleo");
  run = post(run, "Ana", SECOND);
  return run;
}

describe("a room run in the browser", () => {
  const run = scenario();
  const [m1, m2] = run.posts;
  const [e1, e2] = run.epochs;

  it("starts at epoch 1 for three people and moves to epoch 2 for two", () => {
    expect(run.epochs.map((e) => [e.epoch, e.members])).toEqual([
      [1, ["Ana", "Ben", "Cleo"]],
      [2, ["Ana", "Ben"]],
    ]);
    expect(run.posts.map((p) => p.epoch)).toEqual([1, 2]);
    expect(run.roomId).toMatch(/^[0-9a-f]{60}$/);
    expect(e1!.membershipHash).not.toBe(e2!.membershipHash);
    expect(e1!.distributionHash).not.toBe(e2!.distributionHash);
  });

  it("everyone opens epoch 1; only Ana and Ben open epoch 2", () => {
    for (const who of ["Ana", "Ben", "Cleo"] as const) {
      expect(openKeyAs(run, who, e1!).opened).toBe(true);
      expect(openPostAs(run, who, m1!)).toEqual({ opened: true, text: FIRST });
    }
    for (const who of ["Ana", "Ben"] as const) {
      expect(openKeyAs(run, who, e2!).opened).toBe(true);
      expect(openPostAs(run, who, m2!)).toEqual({ opened: true, text: SECOND });
    }
  });

  it("Cleo is refused by QoreSeal's own codes, three different ways", () => {
    const key = openKeyAs(run, "Cleo", e2!);
    expect(key).toMatchObject({ opened: false, code: "NOT_A_RECIPIENT" });
    const held = openPostAs(run, "Cleo", m2!);
    expect(held).toMatchObject({ opened: false, code: "UNKNOWN_EPOCH" });
    const cleo = personOf(run, "Cleo");
    expect([...cleo.keys.keys()]).toEqual([1n]);
    const forced = openPostForcing(run, m2!, cleo.keys.get(1n)!);
    expect(forced).toMatchObject({ opened: false, code: "DECRYPTION_FAILED" });
    const relabelled = openPostRelabelled(run, "Cleo", m2!, 1);
    expect(relabelled).toMatchObject({ opened: false, code: "DECRYPTION_FAILED" });
  });

  it("the epoch keys differ, and Ana holds both", () => {
    const ana = personOf(run, "Ana");
    expect([...ana.keys.keys()]).toEqual([1n, 2n]);
    expect(Buffer.from(ana.keys.get(1n)!).equals(Buffer.from(ana.keys.get(2n)!))).toBe(false);
    expect(Buffer.from(personOf(run, "Ben").keys.get(2n)!).equals(Buffer.from(ana.keys.get(2n)!))).toBe(true);
  });

  it("a message opens only when the author's signature is the author's", () => {
    // The same bytes with another author's key in the verifier are refused: the signature check is part of opening.
    const wrongAuthor = { ...m2!, author: "Ben" as const };
    expect(openPostAs(run, "Ben", wrongAuthor)).toMatchObject({ opened: false });
  });

  it("relabelling the epoch in the header changes only bytes 6 to 13", () => {
    const l = relabelEpoch(m2!.blob, 1);
    expect(l.length).toBe(m2!.blob.length);
    expect(Array.from(l.subarray(0, 6))).toEqual(Array.from(m2!.blob.subarray(0, 6)));
    expect(Array.from(l.subarray(14))).toEqual(Array.from(m2!.blob.subarray(14)));
    expect(new DataView(l.buffer).getBigUint64(6)).toBe(1n);
    expect(relabelEpoch(l, 2)).toEqual(m2!.blob);
  });
});
