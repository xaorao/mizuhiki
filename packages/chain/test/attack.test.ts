import { describe, expect, it } from "vitest";
import { AuthInfo, TxBody } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import { MsgSend } from "cosmjs-types/cosmos/bank/v1beta1/tx";
import {
  addressFromPublicKey,
  classicalKeyFromPrivate,
  classicalVerify,
  decodeTxRaw,
  encodeSignDoc,
  parseAddress,
  pqcLayers,
} from "@qorechain/qoresign";
import { DENOMS, EVM_SINK, NOBODY, buildThiefSend, refusalReason, type ThiefSendArgs } from "../src";

// A throwaway classical key, fixed so the encoding can be compared.
const key = classicalKeyFromPrivate(
  Uint8Array.from({ length: 32 }, (_, i) => i + 1),
  "eth_secp256k1",
);
const from = addressFromPublicKey(key.publicKey, "eth_secp256k1").bech32;
const base: ThiefSendArgs = {
  chainId: "qorechain-diana",
  accountNumber: 4021n,
  sequence: 7n,
  key,
  from,
  to: NOBODY,
  denom: DENOMS.QOR.denom,
  amount: 1_668_000n,
  mode: "classicalOnly",
  signBytesVersion: "v2",
  pqSeed: Uint8Array.from({ length: 32 }, (_, i) => 255 - i),
};

describe("a thief's send, as it is built (no network)", () => {
  it("is a send of the account's QOR to nobody, at the account's next sequence", () => {
    const raw = decodeTxRaw(buildThiefSend(base).txBytes);
    const body = TxBody.decode(raw.bodyBytes);
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0]?.typeUrl).toBe("/cosmos.bank.v1beta1.MsgSend");
    const msg = MsgSend.decode(body.messages[0]!.value);
    expect(msg.fromAddress).toBe(from);
    expect(msg.toAddress).toBe(NOBODY);
    expect(msg.amount).toEqual([{ denom: "uqor", amount: "1668000" }]);
    const auth = AuthInfo.decode(raw.authInfoBytes);
    expect(auth.signerInfos).toHaveLength(1);
    expect(auth.signerInfos[0]?.sequence).toBe(7n);
    expect(auth.signerInfos[0]?.publicKey?.typeUrl).toBe("/cosmos.evm.crypto.v1.ethsecp256k1.PubKey");
  });

  it("nobody is the all-zero address, and the EVM sink is the usual burn address", () => {
    expect(parseAddress(NOBODY).hex.toLowerCase()).toBe(`0x${"00".repeat(20)}`);
    expect(EVM_SINK.toLowerCase()).toBe("0x000000000000000000000000000000000000dead");
  });

  it("classical-only carries one signature and no post-quantum layer: what the chain must refuse with pqc code 20", () => {
    const raw = decodeTxRaw(buildThiefSend({ ...base, mode: "classicalOnly" }).txBytes);
    expect(raw.signatures).toHaveLength(1);
    expect(raw.signatures[0]).toHaveLength(64);
    expect(pqcLayers(raw.bodyBytes)).toHaveLength(0);
  });

  it("hybrid adds exactly one post-quantum layer, made with a key the thief chose: what must get pqc code 21", () => {
    const raw = decodeTxRaw(buildThiefSend({ ...base, mode: "hybrid" }).txBytes);
    expect(raw.signatures).toHaveLength(1);
    expect(pqcLayers(raw.bodyBytes)).toHaveLength(1);
    // The classical half is the stolen key's, and a different thief key gives a different transaction.
    const other = buildThiefSend({ ...base, mode: "hybrid", pqSeed: Uint8Array.from({ length: 32 }, () => 9) });
    expect(Buffer.from(other.txBytes).equals(Buffer.from(buildThiefSend({ ...base, mode: "hybrid" }).txBytes))).toBe(
      false,
    );
  });

  it("the classical signature is a valid one by the stolen key, so a refusal is about the missing post-quantum half", () => {
    const raw = decodeTxRaw(buildThiefSend(base).txBytes);
    const signDoc = encodeSignDoc({
      bodyBytes: raw.bodyBytes,
      authInfoBytes: raw.authInfoBytes,
      chainId: base.chainId,
      accountNumber: base.accountNumber,
    });
    expect(classicalVerify("eth_secp256k1", key.publicKey, signDoc, raw.signatures[0]!)).toBe(true);
    // And not a signature over some other document.
    expect(classicalVerify("eth_secp256k1", key.publicKey, new Uint8Array(32), raw.signatures[0]!)).toBe(false);
  });

  it("building is deterministic for the same inputs", () => {
    const a = buildThiefSend(base).txBytes;
    const b = buildThiefSend(base).txBytes;
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
  });
});

describe("the reason a refusal gives", () => {
  it("is the innermost message, on one line, whole", () => {
    const inner = Object.assign(new Error("deep"), {
      shortMessage: "account qor1x has no open EVM authorisation window",
    });
    const outer = Object.assign(new Error("outer"), { cause: Object.assign(new Error("mid"), { cause: inner }) });
    expect(refusalReason(outer)).toBe("account qor1x has no open EVM authorisation window");
    const long = `${"word ".repeat(80)}END`;
    expect(refusalReason(new Error(long)).length).toBeLessThanOrEqual(600);
    expect(refusalReason("plain text")).toBe("plain text");
  });
});
