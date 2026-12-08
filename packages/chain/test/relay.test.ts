import { describe, expect, it } from "vitest";
import { encodeFunctionData, erc20Abi, getAddress, type Hex } from "viem";
import { anchorBookAbi, capsuleVaultAbi, mizuhikiRegistryAbi, recoveryVaultAbi, shopEscrowAbi } from "../src/abi";
import { CONTRACTS } from "../src/deployment";
import { RELAY_CALLS, parseRelayCall, relayClassOf, relayContractOf } from "../src/relay";

const owner = getAddress("0x1111111111111111111111111111111111111111");
const other = getAddress("0x2222222222222222222222222222222222222222");
const h32 = (b: string): Hex => `0x${b.repeat(32)}`;
const sig: Hex = `0x${"ab".repeat(4627)}`;
const deadline = 1_796_083_800n;

const refused = (to: string, data: string) => {
  try {
    parseRelayCall(to, data);
  } catch (e) {
    return (e as Error).message;
  }
  return "accepted";
};

describe("parseRelayCall: the calls the relay carries", () => {
  it("reads the signer out of an owner action", () => {
    const data = encodeFunctionData({
      abi: anchorBookAbi,
      functionName: "anchor",
      args: [owner, h32("11"), h32("22"), deadline, sig],
    });
    expect(parseRelayCall(CONTRACTS.anchorBook, data)).toEqual({
      contract: "anchorBook",
      to: CONTRACTS.anchorBook,
      functionName: "anchor",
      signer: owner,
      data,
    });
  });

  it("names the actor for room changes and the guardian for a release request", () => {
    const rotate = encodeFunctionData({
      abi: mizuhikiRegistryAbi,
      functionName: "rotateRoom",
      args: [other, h32("01"), 2n, h32("02"), h32("03"), h32("04"), deadline, sig],
    });
    expect(parseRelayCall(CONTRACTS.registry, rotate).signer).toBe(other);
    const request = encodeFunctionData({
      abi: capsuleVaultAbi,
      functionName: "request",
      args: [other, h32("05"), deadline, sig],
    });
    expect(parseRelayCall(CONTRACTS.vault, request).signer).toBe(other);
  });

  it("carries the three unsigned calls with no signer, finalise and outage as safety actions", () => {
    const commit = encodeFunctionData({ abi: mizuhikiRegistryAbi, functionName: "commit", args: [h32("aa")] });
    expect(parseRelayCall(CONTRACTS.registry, commit).signer).toBeNull();
    const finalize = encodeFunctionData({ abi: capsuleVaultAbi, functionName: "finalize", args: [h32("bb")] });
    expect(parseRelayCall(CONTRACTS.vault, finalize).signer).toBeNull();
    const outage = encodeFunctionData({ abi: capsuleVaultAbi, functionName: "noteOutage", args: [] });
    expect(parseRelayCall(CONTRACTS.vault, outage).signer).toBeNull();
    expect(relayClassOf("vault", "finalize")).toBe("protect");
    expect(relayClassOf("vault", "noteOutage")).toBe("protect");
    expect(relayClassOf("registry", "commit")).toBe("unsigned");
  });

  it("covers every write function the product makes: all except publish, which the app never calls, and the escrow's deposit, which is always the buyer's own transaction", () => {
    for (const [contract, abi] of [
      ["registry", mizuhikiRegistryAbi],
      ["vault", capsuleVaultAbi],
      ["anchorBook", anchorBookAbi],
      ["shopEscrow", shopEscrowAbi],
      ["recoveryVault", recoveryVaultAbi],
    ] as const) {
      const writes = (abi as readonly { type: string; name?: string; stateMutability?: string }[])
        .filter((f) => f.type === "function" && f.stateMutability !== "view" && f.stateMutability !== "pure")
        .map((f) => f.name)
        // The registry's `publish` is not used by the app.
        .filter((n) => !(contract === "registry" && n === "publish"))
        // A deposit carries the buyer's coins in the same transaction: the relay never sends one.
        .filter((n) => !(contract === "shopEscrow" && n === "deposit"))
        .sort();
      expect(Object.keys(RELAY_CALLS[contract]).sort()).toEqual(writes);
    }
  });
});

describe("parseRelayCall: what it refuses", () => {
  const good = encodeFunctionData({
    abi: anchorBookAbi,
    functionName: "anchor",
    args: [owner, h32("11"), h32("22"), deadline, sig],
  });

  it("a contract that is not ours, such as the fUSD token", () => {
    const transfer = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [other, 1n] });
    expect(refused("0x97143B771D34ddb9130b807b135Ae675A5a963CA", transfer)).toBe(
      "The relay carries calls to Mizuhiki's contracts only.",
    );
    expect(relayContractOf("0x97143B771D34ddb9130b807b135Ae675A5a963CA")).toBeUndefined();
  });

  it("a function our contract does not have, or a view", () => {
    const transfer = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [other, 1n] });
    expect(refused(CONTRACTS.registry, transfer)).toBe("The call data does not match the contract.");
    const view = encodeFunctionData({ abi: anchorBookAbi, functionName: "anchorCount", args: [h32("11")] });
    expect(refused(CONTRACTS.anchorBook, view)).toBe("The relay does not carry anchorCount.");
  });

  it("call data with bytes after the arguments", () => {
    expect(refused(CONTRACTS.anchorBook, `${good}00`)).toBe("The call data is not in canonical form.");
    expect(refused(CONTRACTS.anchorBook, `${good}${"00".repeat(32)}`)).toBe("The call data is not in canonical form.");
  });

  it("call data that is not hex, or too short to name a function", () => {
    expect(refused(CONTRACTS.anchorBook, "0xzz")).toBe("The call data is not hex.");
    expect(refused(CONTRACTS.anchorBook, "0x0895a7")).toBe("The call data is not hex.");
    expect(refused(CONTRACTS.anchorBook, "")).toBe("The call data is not hex.");
  });

  it("an AnchorBook call sent to the registry, and the registry's publish, which the app never calls", () => {
    expect(refused(CONTRACTS.registry, good)).toBe("The call data does not match the contract.");
    const publish = encodeFunctionData({
      abi: mizuhikiRegistryAbi,
      functionName: "publish",
      args: [owner, h32("01"), h32("02"), h32("03"), true, deadline, sig],
    });
    expect(refused(CONTRACTS.registry, publish)).toBe("The relay does not carry publish.");
  });

  it("the same call to the wrong one of our contracts", () => {
    expect(refused(CONTRACTS.vault, good)).toBe("The call data does not match the contract.");
  });

  it("accepts the address in any letter case", () => {
    expect(parseRelayCall(CONTRACTS.anchorBook.toUpperCase().replace("0X", "0x"), good).contract).toBe("anchorBook");
  });
});
