import { describe, expect, it } from "vitest";
import { qorechainTypes } from "@qorechain/sdk";
import { decodeCrossVmCall, encodeCrossVmCall } from "../src/crossvmCodec";

/** The SDK's generated codec: the reference the hand-written one must agree with, byte for byte. */
const sdk = (
  qorechainTypes as unknown as {
    crossvm: {
      MsgCrossVMCall: {
        fromPartial(v: object): object;
        encode(v: object): { finish(): Uint8Array };
        decode(b: Uint8Array): Record<string, unknown>;
      };
    };
  }
).crossvm.MsgCrossVMCall;

const cases = [
  {
    sender: "qor1szl40n4ty089rg9wcg0tgrhmeeyjeywjgr4y6c",
    sourceVm: "cosmwasm",
    targetVm: "evm",
    targetContract: "0xe5b4e1c95ff9b37aeb6bc33db72a009cd65ba000",
    payload: Uint8Array.from([0xf1, 0x4f, 0xcb, 0xc8, ...new Array<number>(32).fill(7)]),
    funds: [],
    async: false,
  },
  {
    sender: "qor1x",
    sourceVm: "",
    targetVm: "evm",
    targetContract: "0xabc",
    payload: new Uint8Array(4700).map((_, i) => i % 251),
    funds: [
      { denom: "uqor", amount: "1" },
      { denom: "erc20:0x97143B771D34ddb9130b807b135Ae675A5a963CA", amount: "25000000" },
    ],
    async: true,
  },
  { sender: "", sourceVm: "", targetVm: "", targetContract: "", payload: new Uint8Array(), funds: [], async: false },
];

describe("the MsgCrossVMCall codec", () => {
  it("encodes exactly as the SDK does", () => {
    for (const c of cases) expect(encodeCrossVmCall(c)).toEqual(sdk.encode(sdk.fromPartial(c)).finish());
  });
  it("reads back what the SDK wrote, async fields included", () => {
    for (const c of cases) {
      const bytes = sdk.encode(sdk.fromPartial({ ...c, asyncGasLimit: "400000", asyncMaxFactor: "2000000" })).finish();
      expect(decodeCrossVmCall(bytes)).toEqual({ ...c, asyncGasLimit: 400_000n, asyncMaxFactor: 2_000_000n });
    }
  });
  it("skips fields it does not know", () => {
    const known = encodeCrossVmCall(cases[0]!);
    const unknown = Uint8Array.from([...known, (15 << 3) | 2, 3, 1, 2, 3]); // field 15, length-delimited
    expect(decodeCrossVmCall(unknown)).toEqual(decodeCrossVmCall(known));
  });
});
