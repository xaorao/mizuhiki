/**
 * What openItem tells a person when something does not open. QoreSeal 0.1.0 reports a wrong reader, a wrong use and a
 * changed payload under overlapping codes (an anonymous envelope has no hints), so each failure is produced here on
 * a real envelope and its mapped error is pinned. A changed payload must read as changed, never as "not sealed to
 * your key".
 */
import { describe, expect, it } from "vitest";
import { generateSealKeys, parseEnvelope, recipientOf, type SealKeyPair } from "@qorechain/qoreseal";
import {
  PAYLOAD_NOT_AUTHENTIC,
  Purpose,
  isMizuhikiError,
  openItem,
  sealItem,
  utf8,
  fromUtf8,
  type MizuhikiError,
} from "../src/index";

const reader = generateSealKeys();
const MESSAGE = utf8("Meet at the north door at nine.");

const seal = (o: { anonymous?: boolean; context?: string; purpose?: string; readers?: SealKeyPair[] } = {}) =>
  sealItem({
    purpose: o.purpose ?? Purpose.message,
    readers: (o.readers ?? [reader]).map(recipientOf),
    plaintext: MESSAGE,
    ...(o.anonymous === undefined ? {} : { anonymous: o.anonymous }),
    ...(o.context === undefined ? {} : { context: o.context }),
  });

const flip = (bytes: Uint8Array, at: number): Uint8Array => {
  const out = Uint8Array.from(bytes);
  out[at] = (out[at] ?? 0) ^ 1;
  return out;
};

function refusal(run: () => unknown): MizuhikiError {
  try {
    run();
  } catch (e) {
    if (isMizuhikiError(e)) return e;
    throw e;
  }
  throw new Error("it opened, and it should not have");
}

describe("openItem, anonymous envelopes (what every message uses)", () => {
  const sealed = seal();
  const open = (envelope: Uint8Array, keys: SealKeyPair = reader, purpose: string = Purpose.message) =>
    openItem({ purpose, envelope, keys });

  it("opens for its reader", () => {
    expect(fromUtf8(open(sealed.envelope))).toBe(fromUtf8(MESSAGE));
  });

  it("a flipped byte of the payload is TAMPERED, and QoreSeal's own message says the payload failed", () => {
    // The payload is everything after the header; flip one byte in the middle of it and one in its authentication tag.
    const header = parseEnvelope(sealed.envelope).header.length;
    for (const at of [header + 3, sealed.envelope.length - 1]) {
      const e = refusal(() => open(flip(sealed.envelope, at)));
      expect(e.code).toBe("TAMPERED");
      expect(e.message).toBe("This item was changed after it was sealed. It was not opened.");
      expect(e.dataState).toBe("unreadable-here");
      expect((e.cause as Error).message).toMatch(PAYLOAD_NOT_AUTHENTIC);
    }
  });

  it("a flipped byte of another reader's entry is TAMPERED too: the header is authenticated for everyone", () => {
    const other = generateSealKeys();
    const two = seal({ readers: [reader, other] });
    const last = parseEnvelope(two.envelope).entries.length;
    expect(last).toBe(2);
    // The second entry's wrapped key sits just before the nonce; flip a byte of it.
    const header = parseEnvelope(two.envelope).header.length;
    const e = refusal(() => open(flip(two.envelope, header - 20 - 5)));
    expect(e.code).toBe("TAMPERED");
  });

  it("a key that is not a reader is NOT_A_READER", () => {
    const e = refusal(() => open(sealed.envelope, generateSealKeys()));
    expect(e.code).toBe("NOT_A_READER");
    expect(e.message).not.toMatch(/changed after/);
  });

  it("another purpose is NOT_A_READER (an anonymous envelope cannot tell it from a wrong key)", () => {
    const e = refusal(() => open(sealed.envelope, reader, Purpose.file));
    expect(e.code).toBe("NOT_A_READER");
    expect(e.message).toMatch(/sealed for another use/);
  });

  it("another chain id is refused the same way", () => {
    const e = refusal(() =>
      openItem({ purpose: Purpose.message, envelope: sealed.envelope, keys: reader, chainId: "qorechain-vladi" }),
    );
    expect(e.code).toBe("NOT_A_READER");
  });

  it("a flipped byte of the header's fixed part is not read as a payload failure", () => {
    // Byte 10 is the first byte of the salt: the key that unwraps the data key is derived from it.
    const e = refusal(() => open(flip(sealed.envelope, 10)));
    expect(e.code).toBe("NOT_A_READER");
    expect(e.message).toMatch(/header was changed/);
  });

  it("a cut-off or foreign byte string is damaged, not a reader problem", () => {
    expect(refusal(() => open(sealed.envelope.slice(0, 40))).code).toBe("TAMPERED");
    expect(refusal(() => open(utf8("not an envelope at all"))).code).toBe("TAMPERED");
  });
});

describe("openItem, a context bound to the envelope (invoices)", () => {
  const sealed = seal({ purpose: Purpose.invoice("0007"), context: "INV-0007" });
  const open = (context: string | undefined, purpose = Purpose.invoice("0007")) =>
    openItem({
      purpose,
      envelope: sealed.envelope,
      keys: reader,
      ...(context === undefined ? {} : { context }),
    });

  it("opens only with the same context", () => {
    expect(fromUtf8(open("INV-0007"))).toBe(fromUtf8(MESSAGE));
  });

  it("another context is TAMPERED, and the message names the context as a possible cause", () => {
    const e = refusal(() => open("INV-0008"));
    expect(e.code).toBe("TAMPERED");
    expect(e.message).toMatch(/different context/);
    expect((e.cause as Error).message).toMatch(PAYLOAD_NOT_AUTHENTIC);
  });

  it("no context at all is refused the same way (the caller named none, so the message does not blame one)", () => {
    const e = refusal(() => open(undefined));
    expect(e.code).toBe("TAMPERED");
    expect((e.cause as Error).message).toMatch(PAYLOAD_NOT_AUTHENTIC);
  });

  it("another purpose is refused before the context is looked at", () => {
    expect(refusal(() => open("INV-0007", Purpose.invoice("0008"))).code).toBe("NOT_A_READER");
  });
});

describe("openItem, an envelope that names its readers", () => {
  const sealed = seal({ anonymous: false });
  it("a key it does not name is NOT_A_READER", () => {
    const e = refusal(() =>
      openItem({ purpose: Purpose.message, envelope: sealed.envelope, keys: generateSealKeys() }),
    );
    expect(e.code).toBe("NOT_A_READER");
  });
  it("its reader with another purpose is WRONG_CONTEXT", () => {
    const e = refusal(() => openItem({ purpose: Purpose.file, envelope: sealed.envelope, keys: reader }));
    expect(e.code).toBe("WRONG_CONTEXT");
  });
  it("a flipped payload byte is TAMPERED", () => {
    const e = refusal(() =>
      openItem({ purpose: Purpose.message, envelope: flip(sealed.envelope, sealed.envelope.length - 2), keys: reader }),
    );
    expect(e.code).toBe("TAMPERED");
  });
});

describe("the library's own wording that the mapping depends on", () => {
  it("QoreSeal still says the payload does not authenticate when only the payload changed", () => {
    const sealed = seal();
    const e = refusal(() =>
      openItem({ purpose: Purpose.message, envelope: flip(sealed.envelope, sealed.envelope.length - 1), keys: reader }),
    );
    expect((e.cause as { code?: string }).code).toBe("DECRYPTION_FAILED");
    expect((e.cause as Error).message).toMatch(PAYLOAD_NOT_AUTHENTIC);
  });
  it("and says no entry opens, a different thing, when the use is wrong", () => {
    const sealed = seal();
    const e = refusal(() => openItem({ purpose: Purpose.file, envelope: sealed.envelope, keys: reader }));
    expect((e.cause as { code?: string }).code).toBe("DECRYPTION_FAILED");
    expect((e.cause as Error).message).not.toMatch(PAYLOAD_NOT_AUTHENTIC);
    expect((e.cause as Error).message).toMatch(/no entry of the envelope opens/);
  });
});
