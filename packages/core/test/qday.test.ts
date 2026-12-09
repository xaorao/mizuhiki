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

  it("the classical seal opens with the stolen X25519 secret, and not with another one", async () => {
    const c = await classicalSeal(line, victim.x25519PublicKey);
    expect(Buffer.from(c.ciphertext).includes(Buffer.from(line))).toBe(false);
    expect(await classicalOpen(c, victim.x25519SecretKey)).toBe(line);
    await expect(classicalOpen(c, generateSealKeys().x25519SecretKey)).rejects.toThrow();
  });

  it("a Mizuhiki envelope refuses the stolen X25519 secret with any ML-KEM-1024 key in place of the real one", () => {
    const sealed = sealItem({ purpose: Purpose.message, readers: [recipientOf(victim)], plaintext: utf8(line) });
    for (let i = 0; i < 5; i++) {
      const r = breakWithClassicalHalf({
        envelope: sealed.envelope,
        purpose: Purpose.message,
        x25519SecretKey: victim.x25519SecretKey,
      });
      expect(r).toMatchObject({ opened: false, code: "DECRYPTION_FAILED", text: null });
    }
    // With both halves (the owner), it opens: the refusal is the missing ML-KEM-1024 secret, nothing else.
    expect(
      fromUtf8(qsOpen({ chainId: CHAIN_ID, purpose: Purpose.message, envelope: sealed.envelope, keys: victim })),
    ).toBe(line);
  });

  it("an envelope with recipient hints refuses it as not addressed to that key", () => {
    const sealed = sealItem({
      purpose: Purpose.message,
      readers: [recipientOf(victim)],
      plaintext: utf8(line),
      anonymous: false,
    });
    const r = breakWithClassicalHalf({
      envelope: sealed.envelope,
      purpose: Purpose.message,
      x25519SecretKey: victim.x25519SecretKey,
    });
    expect(r.opened).toBe(false);
    expect(r.code).toBe("NOT_A_RECIPIENT");
  });
});
