import { describe, expect, it } from "vitest";
import { decodeFunctionData } from "viem";
import { MsgSend } from "cosmjs-types/cosmos/bank/v1beta1/tx";
import { Coin } from "cosmjs-types/cosmos/base/v1beta1/coin";
import { BinaryReader } from "cosmjs-types/binary";
import { shopEscrowAbi } from "../src/abi";
import { CONTRACTS } from "../src/deployment";
import { decodeCrossVmCall } from "../src/crossvmCodec";
import {
  ZERO_ADDRESS,
  depositAddressMessages,
  escrowDepositAddress,
  escrowTermsFromJson,
  escrowTermsToJson,
  escrowIdOf,
  escrowOrderRef,
  escrowPayMessages,
  escrowToken,
  msgConvertCoin,
  qorOf,
  secretHashOf,
  tokenOfEscrow,
  type EscrowTerms,
} from "../src/escrow";
import { DENOMS } from "../src/config";

const PAYER = "qor1" + "a".repeat(38);
const terms = (token: "QOR" | "fUSD"): EscrowTerms => ({
  orderRef: escrowOrderRef("abcdefghijklmnopqrstuv"),
  seller: `0x${"11".repeat(20)}`,
  deliverer: ZERO_ADDRESS,
  token: escrowToken(token),
  amount: 20_000n,
  deliverBy: 1_800_000_000n,
  refundSeconds: 7n * 86_400n,
  refundTo: `0x${"33".repeat(20)}`,
  buyerSecretHash: secretHashOf(`0x${"55".repeat(32)}`),
  salt: `0x${"44".repeat(32)}`,
});

describe("the escrow payment messages", () => {
  it("QOR: a bank send of exactly the amount to the escrow, then the deposit with exactly the terms", () => {
    const [send, call] = escrowPayMessages(PAYER, terms("QOR"));
    const s = MsgSend.decode(send!.value);
    expect(s).toMatchObject({ fromAddress: PAYER, toAddress: qorOf(CONTRACTS.shopEscrow) });
    expect(s.amount).toEqual([{ denom: DENOMS.QOR.denom, amount: "20000" }]);
    const c = decodeCrossVmCall(call!.value);
    expect(c).toMatchObject({ sender: PAYER, targetVm: "evm", async: false, funds: [] });
    expect(c.targetContract).toBe(CONTRACTS.shopEscrow.toLowerCase());
    const d = decodeFunctionData({ abi: shopEscrowAbi, data: `0x${Buffer.from(c.payload).toString("hex")}` });
    expect(d.functionName).toBe("deposit");
    expect(d.args[0]).toEqual(terms("QOR"));
  });
  it("fUSD: the bank coin converted to its ERC-20, received by the escrow, then the deposit", () => {
    const [convert] = escrowPayMessages(PAYER, terms("fUSD"));
    expect(convert).toEqual(msgConvertCoin(PAYER, DENOMS.fUSD.denom, 20_000n, CONTRACTS.shopEscrow));
    // The message as the node reads it: coin (1), receiver (2), sender (3).
    const r = new BinaryReader(convert!.value);
    const fields: Record<number, Uint8Array> = {};
    while (r.pos < r.len) {
      const t = r.uint32();
      fields[t >>> 3] = r.bytes();
    }
    expect(Coin.decode(fields[1]!)).toEqual({ denom: DENOMS.fUSD.denom, amount: "20000" });
    expect(new TextDecoder().decode(fields[2])).toBe(CONTRACTS.shopEscrow);
    expect(new TextDecoder().decode(fields[3])).toBe(PAYER);
  });
  it("an entry's id is the hash of all its terms: any change is another entry", () => {
    const base = escrowIdOf(terms("QOR"));
    expect(escrowIdOf({ ...terms("QOR"), salt: `0x${"45".repeat(32)}` })).not.toBe(base);
    expect(escrowIdOf({ ...terms("QOR"), refundTo: `0x${"34".repeat(20)}` })).not.toBe(base);
    expect(escrowIdOf(terms("QOR"))).toBe(base);
  });
  it("knows its two tokens and no other", () => {
    expect(tokenOfEscrow(escrowToken("QOR"))).toBe("QOR");
    expect(tokenOfEscrow(escrowToken("fUSD"))).toBe("fUSD");
    expect(tokenOfEscrow(`0x${"99".repeat(20)}`)).toBeNull();
    expect(() => escrowPayMessages(PAYER, { ...terms("QOR"), token: `0x${"99".repeat(20)}` })).toThrow();
  });
});

describe("one-time deposit addresses (W8.1)", () => {
  it("equals what the deployed EscrowDepositAddresses answers for the same terms (read from testnet)", () => {
    // Read with addressOf(terms) on 0x2741d40e… (qorechain-diana); any change to the proxy's code or the
    // computation breaks this, as it would break every buyer's payment.
    expect(escrowDepositAddress(terms("QOR"))).toBe("0xa395BB04ef35584B5753804Ba8e99Dcf0d714886");
    expect(escrowDepositAddress(terms("fUSD"))).toBe("0x6b44d85A9826326c46Ef87E9c0908Befd9288CC5");
  });

  it("is fixed by every term: changing any one moves the address", () => {
    const base = terms("QOR");
    const a = escrowDepositAddress(base);
    for (const [k, v] of Object.entries({
      orderRef: escrowOrderRef("bbcdefghijklmnopqrstuv"),
      seller: `0x${"12".repeat(20)}`,
      deliverer: `0x${"13".repeat(20)}`,
      amount: 20_001n,
      deliverBy: 1_800_000_001n,
      refundSeconds: 1n,
      refundTo: `0x${"34".repeat(20)}`,
      buyerSecretHash: `0x${"56".repeat(32)}`,
      salt: `0x${"45".repeat(32)}`,
    }))
      expect(escrowDepositAddress({ ...base, [k]: v }), k).not.toBe(a);
  });

  it("pays with one plain send of exactly the amount, nothing else", () => {
    const t = terms("QOR");
    const msgs = depositAddressMessages(PAYER, t);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.typeUrl).toBe("/cosmos.bank.v1beta1.MsgSend");
    const s = MsgSend.decode(msgs[0]!.value);
    expect(s.fromAddress).toBe(PAYER);
    expect(s.toAddress).toBe(qorOf(escrowDepositAddress(t)));
    expect(s.amount).toEqual([{ denom: DENOMS.QOR.denom, amount: "20000" }]);
  });

  it("refuses test dollars: a bank send of fUSD never reaches the token contract", () => {
    expect(() => depositAddressMessages(PAYER, terms("fUSD"))).toThrow(/QOR only/);
  });

  it("carries terms through JSON unchanged, id included", () => {
    const t = terms("QOR");
    const back = escrowTermsFromJson(JSON.parse(JSON.stringify(escrowTermsToJson(t))));
    expect(back).toEqual(t);
    expect(escrowIdOf(back)).toBe(escrowIdOf(t));
  });
});
