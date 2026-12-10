import { describe, expect, it } from "vitest";
import {
  addressFromPublicKey,
  deriveCanonicalPqKey,
  deriveClassicalKey,
  signMessage,
  type ClassicalKey,
  type PqKeyPair,
} from "@qorechain/qoresign";
import { deriveSealKeys } from "@qorechain/qoreseal";
import { newPhrase } from "@mizuhiki/core";
import { NETWORK } from "../src/config";
import {
  assembleReaderCard,
  readerCardFields,
  readerCardHolds,
  readerCardText,
  verifyReaderCard,
  type ReaderCard,
} from "../src/readerCard";

const SITE = "mizuhiki-app.vercel.app";

/** A wallet as QoreX holds one: secp256k1 at m/44'/118'/0'/0/0 and the canonical ML-DSA-87 key for its address. */
function wallet(type: "secp256k1" | "eth_secp256k1" = "secp256k1") {
  const mnemonic = newPhrase(24);
  const classical: ClassicalKey = deriveClassicalKey({ mnemonic, type });
  const address = addressFromPublicKey(classical.publicKey, type).bech32;
  const pq: PqKeyPair = deriveCanonicalPqKey({ mnemonic, address });
  return { address, classical, pq };
}

function card(w = wallet(), over: { site?: string; withPq?: boolean; text?: (t: string) => string } = {}) {
  const keys = deriveSealKeys({ mnemonic: newPhrase(12), index: 0 });
  const fields = readerCardFields({ address: w.address, site: over.site ?? SITE, keys });
  const text = readerCardText(fields);
  const signature = signMessage({
    chainId: NETWORK.chainId,
    signer: w.address,
    data: over.text ? over.text(text) : text,
    classicalKey: w.classical,
    ...(over.withPq === false ? {} : { pqKey: w.pq }),
  });
  return { w, keys, card: assembleReaderCard(fields, signature) };
}

const check = (c: ReaderCard, w: ReturnType<typeof wallet>, sites = [SITE]) =>
  verifyReaderCard({ card: c, address: w.address, pqPublicKey: w.pq.publicKey, sites });

describe("reader cards (W8.2)", () => {
  it("a card signed by the address's wallet verifies and names exactly its two keys", () => {
    for (const type of ["secp256k1", "eth_secp256k1"] as const) {
      const { w, keys, card: c } = card(wallet(type));
      const r = check(c, w);
      expect(r.mlkemPublicKey).toEqual(keys.mlkemPublicKey);
      expect(r.x25519PublicKey).toEqual(keys.x25519PublicKey);
      expect(readerCardHolds(c, keys)).toBe(true);
      expect(readerCardHolds(c, deriveSealKeys({ mnemonic: newPhrase(12), index: 0 }))).toBe(false);
    }
  });

  it("the signed text says what signing does, names the site, and carries every fact", () => {
    const { card: c } = card();
    const t = readerCardText(c);
    expect(t.split("\n")[0]).toBe("Mizuhiki reader card v1");
    expect(t).toContain(`Sign this only on ${SITE}.`);
    for (const v of [c.address, c.site, c.chainId, c.mlkemKeySha3, c.x25519PublicKey, c.issuedAt])
      expect(t).toContain(v);
  });

  it("refuses a card for another address, from another site, or checked against another wallet's key", () => {
    const { w, card: c } = card();
    const other = wallet();
    expect(() =>
      verifyReaderCard({ card: c, address: other.address, pqPublicKey: w.pq.publicKey, sites: [SITE] }),
    ).toThrow(/another address/);
    expect(() => check(c, w, ["evil.example"])).toThrow(/made on/);
    expect(() =>
      verifyReaderCard({ card: c, address: w.address, pqPublicKey: other.pq.publicKey, sites: [SITE] }),
    ).toThrow(/signature/);
  });

  it("refuses a card signed with the classical key only", () => {
    const { w, card: c } = card(wallet(), { withPq: false });
    expect(() => check(c, w)).toThrow(/classical key only/);
  });

  it("refuses any change after signing: a swapped key, a changed time, other text signed", () => {
    const { w, card: c } = card();
    const swapped = deriveSealKeys({ mnemonic: newPhrase(12), index: 0 });
    const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
    // The ML-KEM key replaced but its hash left: the key is not the one named.
    expect(() => check({ ...c, mlkemPublicKey: hex(swapped.mlkemPublicKey) }, w)).toThrow(/not the one it names/);
    // Key and hash both replaced: the signed text changed.
    const fields = readerCardFields({ address: w.address, site: SITE, keys: swapped });
    expect(() => check({ ...c, mlkemPublicKey: fields.mlkemPublicKey, mlkemKeySha3: fields.mlkemKeySha3 }, w)).toThrow(
      /signature/,
    );
    expect(() => check({ ...c, x25519PublicKey: fields.x25519PublicKey }, w)).toThrow(/signature/);
    expect(() => check({ ...c, issuedAt: "2030-01-01T00:00:00Z" }, w)).toThrow(/signature/);
    const { card: c2 } = card(w, { text: (t) => `${t}\nExtra line` });
    expect(() => check(c2, w)).toThrow(/signature/);
  });

  it("refuses malformed cards before checking any signature", () => {
    const { w, card: c } = card();
    expect(() => check({ ...c, version: 2 as unknown as 1 }, w)).toThrow(/version/);
    expect(() => check({ ...c, chainId: "qorechain-vladi" }, w)).toThrow(/chain/);
    expect(() => check({ ...c, mlkemPublicKey: c.mlkemPublicKey.slice(2) }, w)).toThrow(/wrong size/);
    expect(() => check({ ...c, site: "a b" }, w)).toThrow(/host/);
    expect(() => check({ ...c, issuedAt: "yesterday" }, w)).toThrow(/time/);
  });
});
