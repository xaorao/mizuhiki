import { describe, expect, it } from "vitest";
import { recoveryDue } from "../../src/lib/recoveryKeeper";

const at = (status: "none" | "open" | "waiting" | "released" | "vetoed", releasesAt: bigint, time: bigint) => ({
  status,
  releasesAt,
  time,
});

describe("recovery keeper", () => {
  it("records a release only once the contract's wait has passed", () => {
    expect(recoveryDue(at("waiting", 1_000n, 999n), false)).toBeNull();
    expect(recoveryDue(at("waiting", 1_000n, 1_000n), false)).toBe("finalize");
    expect(recoveryDue(at("waiting", 1_000n, 5_000n), false)).toBe("finalize");
  });
  it("never finalizes a superseded wait (releasesAt 0), an open, vetoed or missing attempt", () => {
    expect(recoveryDue(at("waiting", 0n, 5_000n), false)).toBeNull();
    for (const s of ["none", "open", "vetoed"] as const) expect(recoveryDue(at(s, 1_000n, 5_000n), false)).toBeNull();
  });
  it("tells contacts about a release once", () => {
    expect(recoveryDue(at("released", 0n, 5_000n), false)).toBe("tell");
    expect(recoveryDue(at("released", 0n, 5_000n), true)).toBeNull();
  });
});
