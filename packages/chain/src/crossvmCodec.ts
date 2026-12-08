/**
 * The protobuf codec for `qorechain.crossvm.v1.MsgCrossVMCall`, written out here so that pages which build or read
 * one do not load the whole QoreChain SDK (window.ts loads the SDK only on demand for the same reason; ARCHITECTURE
 * 8r). Field numbers and types are from `repos/qorechain-core/proto/qorechain/crossvm/v1/tx.proto`; a unit test
 * checks this codec against the SDK's own generated one, both ways, so the two cannot drift apart.
 */
import { BinaryReader, BinaryWriter } from "cosmjs-types/binary";

export const CROSSVM_CALL_TYPE_URL = "/qorechain.crossvm.v1.MsgCrossVMCall";

export interface CrossVmCallFields {
  sender: string;
  sourceVm: string;
  targetVm: string;
  targetContract: string;
  payload: Uint8Array;
  funds: { denom: string; amount: string }[];
  async: boolean;
  asyncGasLimit: bigint;
  asyncMaxFactor: bigint;
}

export function encodeCrossVmCall(m: Omit<CrossVmCallFields, "asyncGasLimit" | "asyncMaxFactor">): Uint8Array {
  const w = BinaryWriter.create();
  if (m.sender !== "") w.uint32(10).string(m.sender);
  if (m.sourceVm !== "") w.uint32(18).string(m.sourceVm);
  if (m.targetVm !== "") w.uint32(26).string(m.targetVm);
  if (m.targetContract !== "") w.uint32(34).string(m.targetContract);
  if (m.payload.length !== 0) w.uint32(42).bytes(m.payload);
  for (const c of m.funds) {
    const coin = BinaryWriter.create();
    if (c.denom !== "") coin.uint32(10).string(c.denom);
    if (c.amount !== "") coin.uint32(18).string(c.amount);
    w.uint32(50).bytes(coin.finish());
  }
  if (m.async) w.uint32(56).bool(m.async);
  return w.finish();
}

export function decodeCrossVmCall(bytes: Uint8Array): CrossVmCallFields {
  const r = new BinaryReader(bytes);
  const m: CrossVmCallFields = {
    sender: "",
    sourceVm: "",
    targetVm: "",
    targetContract: "",
    payload: new Uint8Array(),
    funds: [],
    async: false,
    asyncGasLimit: 0n,
    asyncMaxFactor: 0n,
  };
  while (r.pos < r.len) {
    const tag = r.uint32();
    switch (tag >>> 3) {
      case 1:
        m.sender = r.string();
        break;
      case 2:
        m.sourceVm = r.string();
        break;
      case 3:
        m.targetVm = r.string();
        break;
      case 4:
        m.targetContract = r.string();
        break;
      case 5:
        m.payload = r.bytes();
        break;
      case 6: {
        const c = new BinaryReader(r.bytes());
        const coin = { denom: "", amount: "" };
        while (c.pos < c.len) {
          const t = c.uint32();
          if (t >>> 3 === 1) coin.denom = c.string();
          else if (t >>> 3 === 2) coin.amount = c.string();
          else c.skipType(t & 7);
        }
        m.funds.push(coin);
        break;
      }
      case 7:
        m.async = r.bool();
        break;
      case 8:
        m.asyncGasLimit = BigInt(r.uint64().toString());
        break;
      case 9:
        m.asyncMaxFactor = BigInt(r.uint64().toString());
        break;
      default:
        r.skipType(tag & 7);
    }
  }
  return m;
}
