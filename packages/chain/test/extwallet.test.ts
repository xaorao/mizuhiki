/* eslint-disable @typescript-eslint/require-await -- test doubles of an async wallet API answer without awaiting */
import { describe, expect, it } from "vitest";
import { AuthInfo, SignDoc, TxBody, TxRaw } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import { PubKey } from "cosmjs-types/cosmos/crypto/secp256k1/keys";
import {
  addressFromPublicKey,
  classicalKeyFromPrivate,
  classicalSign,
  classicalVerify,
  hybridSignBytes,
  pqKeyFromSeed,
  pqVerify,
  pqcLayers,
  toBase64,
} from "@qorechain/qoresign";
import { ChainError, DENOMS, NETWORK } from "../src";
import {
  EXT_GAS_LIMIT,
  EXT_REGISTER_GAS_LIMIT,
  buildHybridTx,
  buildRegistrationTx,
  connectExtWallet,
  extFee,
  extKeyFromCode,
  newRecoveryCode,
  walletDeclined,
  type ExtWallet,
  type ExtSession,
} from "../src/extwallet";
import { msgSend } from "../src/native";
import { msgSwapExactOut } from "../src/amm";

// A wallet account as Keplr or Leap hold it: a plain secp256k1 key (Cosmos address), not an Ethereum-style one.
const PRIV = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const key = classicalKeyFromPrivate(PRIV, "secp256k1");
const SESSION: ExtSession = {
  address: addressFromPublicKey(key.publicKey, "secp256k1").bech32,
  pubkey: key.publicKey,
};
const pq = pqKeyFromSeed(Uint8Array.from({ length: 32 }, (_, i) => 255 - i));
const PAYEE = "qor1t2f7l4cm9v47edh28xme79us32rpmqatgv0k3p";

type SignDirect = ExtWallet["signDirect"];
const sigOf = (doc: Parameters<SignDirect>[2]) =>
  classicalSign(
    { type: "secp256k1", privateKey: PRIV },
    SignDoc.encode(
      SignDoc.fromPartial({
        bodyBytes: doc.bodyBytes,
        authInfoBytes: doc.authInfoBytes,
        chainId: doc.chainId,
        accountNumber: doc.accountNumber,
      }),
    ).finish(),
  );
/** A wallet that signs what it is given, answering with a base64 string like Keplr does, or with bytes. */
const honest = (as: "base64" | "bytes" = "base64"): ExtWallet => ({
  enable: async () => undefined,
  experimentalSuggestChain: async () => undefined,
  getKey: async () => ({ bech32Address: SESSION.address, pubKey: SESSION.pubkey }),
  signDirect: async (_c, _s, doc) => ({
    signed: { bodyBytes: doc.bodyBytes, authInfoBytes: doc.authInfoBytes },
    signature: { signature: as === "base64" ? toBase64(sigOf(doc)) : sigOf(doc) },
  }),
});

const messages = [
  msgSwapExactOut({
    sender: SESSION.address,
    poolId: 2n,
    denomIn: DENOMS.QOR.denom,
    tokenOut: { denom: DENOMS.fUSD.denom, amount: 50_000n },
    maxIn: 20_237_445n,
  }),
  msgSend(SESSION.address, PAYEE, DENOMS.fUSD.denom, 50_000n),
];
const args = { messages, memo: "mzk:inv:abc123", accountNumber: 4242n, sequence: 7n, version: "v2" as const };

describe("the transaction the adapter builds for Keplr and Leap", () => {
  for (const as of ["base64", "bytes"] as const) {
    it(`carries the wallet's signature (${as}) and an ML-DSA-87 layer that the chain's own verifier accepts`, async () => {
      const raw = TxRaw.decode(await buildHybridTx(honest(as), SESSION, pq, args));
      const authInfo = AuthInfo.decode(raw.authInfoBytes);
      // one signer: the wallet's secp256k1 key, SIGN_MODE_DIRECT, the sequence given, the fixed gas and its fee
      expect(authInfo.signerInfos).toHaveLength(1);
      expect(authInfo.signerInfos[0]?.publicKey?.typeUrl).toBe("/cosmos.crypto.secp256k1.PubKey");
      expect(PubKey.decode(authInfo.signerInfos[0]?.publicKey?.value ?? new Uint8Array()).key).toEqual(SESSION.pubkey);
      expect(authInfo.signerInfos[0]?.sequence).toBe(7n);
      expect(authInfo.fee).toMatchObject({
        gasLimit: EXT_GAS_LIMIT,
        amount: [{ denom: "uqor", amount: extFee().toString() }],
      });
      expect(extFee()).toBe(40_000n);
      // the messages and memo are exactly what was asked
      const body = TxBody.decode(raw.bodyBytes);
      expect(body.memo).toBe("mzk:inv:abc123");
      expect(body.messages.map((m) => m.typeUrl)).toEqual([
        "/qorechain.amm.v1.MsgSwapExactOut",
        "/cosmos.bank.v1beta1.MsgSend",
      ]);
      expect(body.messages.map((m) => m.value)).toEqual(messages.map((m) => m.value));
      // the classical half verifies over the final document
      const doc = SignDoc.encode(
        SignDoc.fromPartial({
          bodyBytes: raw.bodyBytes,
          authInfoBytes: raw.authInfoBytes,
          chainId: NETWORK.chainId,
          accountNumber: 4242n,
        }),
      ).finish();
      expect(raw.signatures).toHaveLength(1);
      expect(classicalVerify("secp256k1", SESSION.pubkey, doc, raw.signatures[0] ?? new Uint8Array())).toBe(true);
      // the post-quantum half: exactly one layer, made by the key, over the sign-bytes qoresign computes on its own
      const layers = pqcLayers(raw.bodyBytes);
      expect(layers).toHaveLength(1);
      expect(layers[0]?.algorithmId).toBe(1);
      const signBytes = hybridSignBytes({
        chainId: NETWORK.chainId,
        bodyBytes: raw.bodyBytes,
        authInfoBytes: raw.authInfoBytes,
        signBytesVersion: "v2",
      });
      expect(pqVerify(pq.publicKey, signBytes, layers[0]?.signature ?? new Uint8Array())).toBe(true);
      // and not over the other form
      const v1 = hybridSignBytes({
        chainId: NETWORK.chainId,
        bodyBytes: raw.bodyBytes,
        authInfoBytes: raw.authInfoBytes,
        signBytesVersion: "v1",
      });
      expect(pqVerify(pq.publicKey, v1, layers[0]?.signature ?? new Uint8Array())).toBe(false);
    });
  }

  it("a wallet that edits the fee before signing is refused, with nothing sent", async () => {
    const editing: ExtWallet = {
      ...honest(),
      signDirect: async (_c, _s, doc) => {
        const info = AuthInfo.decode(doc.authInfoBytes);
        const edited = AuthInfo.encode({ ...info, fee: { ...info.fee!, gasLimit: 1_000_000n } }).finish();
        const changed = { ...doc, authInfoBytes: edited };
        return {
          signed: { bodyBytes: changed.bodyBytes, authInfoBytes: edited },
          signature: { signature: toBase64(sigOf(changed)) },
        };
      },
    };
    await expect(buildHybridTx(editing, SESSION, pq, args)).rejects.toMatchObject({
      code: "WALLET_REFUSED",
      moved: "no",
      message: expect.stringContaining("changed the transaction") as unknown,
    });
  });

  it("a wallet that edits the memo is refused too", async () => {
    const editing: ExtWallet = {
      ...honest(),
      signDirect: async (_c, _s, doc) => {
        const body = TxBody.decode(doc.bodyBytes);
        const edited = TxBody.encode({ ...body, memo: "something else" }).finish();
        const changed = { ...doc, bodyBytes: edited };
        return {
          signed: { bodyBytes: edited, authInfoBytes: doc.authInfoBytes },
          signature: { signature: toBase64(sigOf(changed)) },
        };
      },
    };
    await expect(buildHybridTx(editing, SESSION, pq, args)).rejects.toMatchObject({ code: "WALLET_REFUSED" });
  });

  it("the person declining in the wallet moves no money and says so", async () => {
    const declining: ExtWallet = {
      ...honest(),
      signDirect: async () => {
        throw new Error("Request rejected");
      },
    };
    await expect(buildHybridTx(declining, SESSION, pq, args)).rejects.toMatchObject({
      code: "WALLET_REFUSED",
      message: "You declined in the wallet. No money moved.",
    });
  });

  it("asks the wallet not to let the person change the fee or the memo", async () => {
    let seen: Parameters<SignDirect>[3];
    const spy: ExtWallet = {
      ...honest(),
      signDirect: async (c, s, doc, options) => {
        seen = options;
        return honest().signDirect(c, s, doc, options);
      },
    };
    await buildHybridTx(spy, SESSION, pq, args);
    expect(seen).toEqual({ preferNoSetFee: true, preferNoSetMemo: true });
  });

  it("refuses a memo over 256 bytes before the wallet is asked", async () => {
    let asked = false;
    const w: ExtWallet = { ...honest(), signDirect: async (...a) => ((asked = true), honest().signDirect(...a)) };
    await expect(buildHybridTx(w, SESSION, pq, { ...args, memo: "m".repeat(257) })).rejects.toBeInstanceOf(ChainError);
    expect(asked).toBe(false);
  });
});

describe("the one-time key registration", () => {
  it("is a classical-only transaction carrying MsgRegisterPQCKeyV2 and no post-quantum layer", async () => {
    const raw = TxRaw.decode(await buildRegistrationTx(honest(), SESSION, pq, { accountNumber: 4242n, sequence: 0n }));
    const body = TxBody.decode(raw.bodyBytes);
    expect(body.messages.map((m) => m.typeUrl)).toEqual(["/qorechain.pqc.v1.MsgRegisterPQCKeyV2"]);
    expect(body.extensionOptions).toEqual([]);
    expect(AuthInfo.decode(raw.authInfoBytes).fee?.gasLimit).toBe(EXT_REGISTER_GAS_LIMIT);
    const doc = SignDoc.encode(
      SignDoc.fromPartial({
        bodyBytes: raw.bodyBytes,
        authInfoBytes: raw.authInfoBytes,
        chainId: NETWORK.chainId,
        accountNumber: 4242n,
      }),
    ).finish();
    expect(classicalVerify("secp256k1", SESSION.pubkey, doc, raw.signatures[0] ?? new Uint8Array())).toBe(true);
  });
});

describe("connecting a wallet account", () => {
  it("adds QoreChain testnet, enables it and reads the account", async () => {
    const calls: string[] = [];
    let info: { chainId?: string; bech32Config?: { bech32PrefixAccAddr: string }; bip44?: { coinType: number } } = {};
    const w: ExtWallet = {
      ...honest(),
      experimentalSuggestChain: async (i) => {
        calls.push("suggest");
        info = i as typeof info;
      },
      enable: async (c) => void calls.push(`enable:${c}`),
    };
    expect(await connectExtWallet(w)).toEqual(SESSION);
    expect(calls).toEqual(["suggest", `enable:${NETWORK.chainId}`]);
    expect(info.chainId).toBe(NETWORK.chainId);
    expect(info.bech32Config?.bech32PrefixAccAddr).toBe("qor");
  });

  it("carries on when the wallet will not add a chain it already has", async () => {
    const w: ExtWallet = {
      ...honest(),
      experimentalSuggestChain: async () => {
        throw new Error("chain already registered");
      },
    };
    expect(await connectExtWallet(w)).toEqual(SESSION);
  });

  it("stops, with nothing sent, when the person declines", async () => {
    const decline = (where: "suggest" | "enable"): ExtWallet => ({
      ...honest(),
      ...(where === "suggest"
        ? { experimentalSuggestChain: async () => Promise.reject(new Error("Request rejected")) }
        : { enable: async () => Promise.reject(new Error("User denied")) }),
    });
    await expect(connectExtWallet(decline("suggest"))).rejects.toMatchObject({ code: "WALLET_REFUSED", moved: "no" });
    await expect(connectExtWallet(decline("enable"))).rejects.toMatchObject({
      message: "You declined the connection in the wallet. Nothing was sent.",
    });
  });

  it("refuses a Ledger account and an Ethereum-style key, which the adapter cannot sign for", async () => {
    const ledger: ExtWallet = {
      ...honest(),
      getKey: async () => ({ bech32Address: SESSION.address, pubKey: SESSION.pubkey, isNanoLedger: true }),
    };
    await expect(connectExtWallet(ledger)).rejects.toMatchObject({
      message: expect.stringContaining("Ledger") as unknown,
    });
    const eth = classicalKeyFromPrivate(PRIV, "eth_secp256k1");
    const ethWallet: ExtWallet = {
      ...honest(),
      getKey: async () => ({
        bech32Address: addressFromPublicKey(eth.publicKey, "eth_secp256k1").bech32,
        pubKey: eth.publicKey,
      }),
    };
    await expect(connectExtWallet(ethWallet)).rejects.toMatchObject({
      message: expect.stringContaining("Ethereum-style key") as unknown,
    });
  });

  it("refuses an address the key does not control", async () => {
    const liar: ExtWallet = { ...honest(), getKey: async () => ({ bech32Address: PAYEE, pubKey: SESSION.pubkey }) };
    await expect(connectExtWallet(liar)).rejects.toMatchObject({ code: "WALLET_REFUSED" });
  });

  it("recognises a wallet's decline in its own words", () => {
    for (const m of ["Request rejected", "User denied transaction signature", "user declined", "Cancelled by user"])
      expect(walletDeclined(new Error(m))).toBe(true);
    expect(walletDeclined(new Error("network error"))).toBe(false);
  });
});

describe("the recovery code the post-quantum key comes from", () => {
  it("a new code makes the same key every time for one account, and another key for another", async () => {
    const code = await newRecoveryCode();
    expect(code).toMatch(/^QRC1-/);
    const a = await extKeyFromCode(code, SESSION.address);
    const again = await extKeyFromCode(code.toLowerCase().replace(/-/g, " "), SESSION.address);
    expect(again.publicKey).toEqual(a.publicKey);
    expect((await extKeyFromCode(code, PAYEE)).publicKey).not.toEqual(a.publicKey);
  });

  it("is checked against the key the account registered: a code that is not its code is refused", async () => {
    const mine = await newRecoveryCode();
    const key = await extKeyFromCode(mine, SESSION.address);
    expect((await extKeyFromCode(mine, SESSION.address, key.publicKey)).publicKey).toEqual(key.publicKey);
    await expect(extKeyFromCode(await newRecoveryCode(), SESSION.address, key.publicKey)).rejects.toMatchObject({
      message: "That code is not the one this account's post-quantum key was made from.",
    });
  });

  it("a mistyped code is refused before any key is made", async () => {
    const code = await newRecoveryCode();
    const typo = `${code.slice(0, -1)}${code.endsWith("0") ? "1" : "0"}`;
    await expect(extKeyFromCode(typo, SESSION.address)).rejects.toMatchObject({
      message: expect.stringContaining("not a recovery code") as unknown,
    });
    await expect(extKeyFromCode("", SESSION.address)).rejects.toBeInstanceOf(ChainError);
  });
});
