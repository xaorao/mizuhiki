import { describe, expect, it } from "vitest";
import { EMPTY_SHA256, isEmptyTarget } from "@/proof/proof";

describe("what counts as an empty proof target", () => {
  it("is the fingerprint of zero bytes, however the target was made", () => {
    expect(isEmptyTarget({ hash: EMPTY_SHA256 })).toBe(true);
    expect(isEmptyTarget({ hash: EMPTY_SHA256.toUpperCase() })).toBe(true);
  });

  it("is not a target that is not a file: an invoice's text reports a placeholder size of 0 but has a real fingerprint", () => {
    expect(isEmptyTarget({ hash: "ab".repeat(32) })).toBe(false);
  });
});
