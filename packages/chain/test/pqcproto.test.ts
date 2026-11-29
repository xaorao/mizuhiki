import { describe, expect, it } from "vitest";
import { qorechainTypes } from "@qorechain/sdk";
import { decodeAccountResponse, decodeKemResponse, encodeAddressRequest } from "../src/pqcproto";

// The minimal decoders in src/pqcproto.ts against the QoreChain SDK's own generated codec, byte for byte.
const { QueryAccountRequest, QueryAccountResponse, QueryKEMKeyRequest, QueryKEMKeyResponse } = qorechainTypes.pqcQuery;
const bytes = (n: number, fill: number) => new Uint8Array(n).fill(fill);
const ADDR = "qor1nvcuhyqlyghsll7d0hdqx8qxmk3qqxlqka0r6v";

describe("pqcproto against the SDK codec", () => {
  it("encodes the address request exactly as the SDK does", () => {
    expect(encodeAddressRequest(ADDR)).toEqual(QueryAccountRequest.encode({ address: ADDR }).finish());
    expect(encodeAddressRequest(ADDR)).toEqual(QueryKEMKeyRequest.encode({ address: ADDR }).finish());
    const long = "x".repeat(300); // a length over 127 needs a two-byte varint
    expect(encodeAddressRequest(long)).toEqual(QueryAccountRequest.encode({ address: long }).finish());
  });

  it("decodes a full account answer, every field the check uses", () => {
    const msg = QueryAccountResponse.encode({
      found: true,
      account: {
        address: ADDR,
        publicKey: bytes(2592, 7),
        algorithmId: 1,
        algorithmName: "dilithium5",
        ecdsaPubkey: bytes(33, 2),
        keyType: "hybrid",
        createdAtHeight: "10411890",
        migrationPublicKey: new Uint8Array(),
        migrationAlgorithmId: 0,
        classicalKeySource: "stored",
        possessionProven: true,
      },
    }).finish();
    expect(decodeAccountResponse(msg)).toEqual({
      found: true,
      account: {
        address: ADDR,
        publicKey: bytes(2592, 7),
        algorithmId: 1,
        algorithmName: "dilithium5",
        possessionProven: true,
      },
    });
  });

  it("decodes 'not found', and a key without proof of possession", () => {
    expect(decodeAccountResponse(QueryAccountResponse.encode({ found: false }).finish())).toEqual({ found: false });
    const unproven = QueryAccountResponse.encode({
      found: true,
      account: {
        address: ADDR,
        publicKey: bytes(2592, 1),
        algorithmId: 1,
        algorithmName: "dilithium5",
        ecdsaPubkey: new Uint8Array(),
        keyType: "hybrid",
        createdAtHeight: "1",
        migrationPublicKey: new Uint8Array(),
        migrationAlgorithmId: 0,
        classicalKeySource: "none",
        possessionProven: false,
      },
    }).finish();
    expect(decodeAccountResponse(unproven).account?.possessionProven).toBe(false);
  });

  it("decodes a KEM key answer", () => {
    const msg = QueryKEMKeyResponse.encode({
      found: true,
      key: {
        address: ADDR,
        algorithmId: 2,
        algorithmName: "mlkem1024",
        publicKey: bytes(1568, 9),
        registeredHeight: "10411894",
      },
    }).finish();
    expect(decodeKemResponse(msg)).toEqual({
      found: true,
      key: {
        address: ADDR,
        algorithmId: 2,
        algorithmName: "mlkem1024",
        publicKey: bytes(1568, 9),
        registeredHeight: 10411894n,
      },
    });
    expect(decodeKemResponse(QueryKEMKeyResponse.encode({ found: false }).finish())).toEqual({ found: false });
  });

  it("refuses a truncated message", () => {
    const msg = QueryKEMKeyResponse.encode({
      found: true,
      key: { address: ADDR, algorithmId: 2, algorithmName: "x", publicKey: bytes(10, 1), registeredHeight: "1" },
    }).finish();
    expect(() => decodeKemResponse(msg.slice(0, msg.length - 3))).toThrow(/truncated/);
  });
});
