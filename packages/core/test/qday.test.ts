import { describe, expect, it } from "vitest";
import { generateSealKeys, open as qsOpen, recipientOf } from "@qorechain/qoreseal";
import {
  CHAIN_ID,
  Purpose,
  breakWithClassicalHalf,
  classicalOpen,
  classicalSeal,
  fromUtf8,
  sealItem,
  utf8,
} from "../src";

describe("break the classical key (W7.2)", () => {
  const victim = generateSealKeys();
  const line = "Meet at the north gate at 7. Bring the signed copy.";
  const thief = (envelope: Uint8Array) =>
    breakWithClassicalHalf({
      envelope,
      purpose: Purpose.message,
      x25519SecretKey: victim.x25519SecretKey,
      mlkemPublicKey: victim.mlkemPublicKey,
    });

  it("the classical seal opens with the stolen X25519 secret, and not with another one", async () => {
    const c = await classicalSeal(line, victim.x25519PublicKey);
    expect(Buffer.from(c.ciphertext).includes(Buffer.from(line))).toBe(false);
    expect(await classicalOpen(c, victim.x25519SecretKey)).toBe(line);
    await expect(classicalOpen(c, generateSealKeys().x25519SecretKey)).rejects.toThrow();
  });

  it("a Mizuhiki envelope refuses the stolen X25519 secret with the real ML-KEM public key and any secret", () => {
    const sealed = sealItem({ purpose: Purpose.message, readers: [recipientOf(victim)], plaintext: utf8(line) });
    for (let i = 0; i < 5; i++)
      expect(thief(sealed.envelope)).toMatchObject({ opened: false, code: "DECRYPTION_FAILED" });
    // With both halves (the owner), it opens: the refusal is the missing ML-KEM-1024 secret, nothing else.
    expect(
      fromUtf8(qsOpen({ chainId: CHAIN_ID, purpose: Purpose.message, envelope: sealed.envelope, keys: victim })),
    ).toBe(line);
  });

  it("an envelope with recipient hints: the entry is found, and the ML-KEM-1024 half still refuses it", () => {
    const sealed = sealItem({
      purpose: Purpose.message,
      readers: [recipientOf(victim)],
      plaintext: utf8(line),
      anonymous: false,
    });
    // Not NOT_A_RECIPIENT: the hint matches the victim's entry; decapsulating without the secret is what fails.
    expect(thief(sealed.envelope)).toMatchObject({ opened: false, code: "DECRYPTION_FAILED" });
  });
});
