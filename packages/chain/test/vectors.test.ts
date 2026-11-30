import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { VECTORS_PATH, buildVectors } from "./vectors/build";

// The Solidity suite replays contracts/test/vectors/actions.json (Vectors.t.sol). This checks the committed file is
// exactly what the app's code builds today, so a change on either side that is not carried to the other fails a test.
describe("cross-language vectors", () => {
  it("the committed vectors are what the app's own code builds", () => {
    const committed: unknown = JSON.parse(readFileSync(VECTORS_PATH, "utf8"));
    expect(committed).toEqual(JSON.parse(JSON.stringify(buildVectors())));
  });

  it("cover every signed function of every contract, and both unsigned ones", () => {
    const v = buildVectors();
    const fns = new Set(v.steps.map((s) => `${s.contract}:${s.data.slice(0, 10)}`));
    expect(fns.size).toBe(21);
    expect(v.steps.filter((s) => !s.digest).map((s) => s.what)).toEqual([
      "commit aria",
      "commit aria.studio",
      "finalize at-time",
    ]);
  });
});
