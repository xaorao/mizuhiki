import { describe, expect, it } from "vitest";
import { explorerAddress, explorerTx } from "../src";

describe("explorer links", () => {
  it("open on the testnet, where everything we link to lives (the explorer opens on mainnet unless told)", () => {
    expect(explorerTx("0821042CA8C9B4F8")).toBe("https://explore.qore.network/tx/0821042CA8C9B4F8?network=testnet");
    expect(explorerAddress("qor1abc")).toBe("https://explore.qore.network/address/qor1abc?network=testnet");
  });
});
