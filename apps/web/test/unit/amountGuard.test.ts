import { describe, expect, it } from "vitest";
import {
  MONEY_AMOUNT,
  PAY_AMOUNT,
  QUANTITY_AMOUNT,
  guardAmount,
  isAmountText,
  refusalNote,
  type Refusal,
} from "@/lib/amountGuard";

/** The guard behind every amount field: what it accepts, what it refuses, and the plain sentence for each refusal. */
describe("amount guard", () => {
  it("accepts digits and one decimal point within the limits, and an empty field", () => {
    for (const v of ["", "0", "5", "5.", ".5", "1.5", "123456789", "0.123456", "123456789.123456"])
      expect(isAmountText(v, PAY_AMOUNT), v).toBe(true);
    expect(guardAmount("1.5", "1", PAY_AMOUNT)).toEqual({ ok: true, value: "1.5" });
  });

  it("reads a decimal comma as a point and ignores spaces around a pasted number", () => {
    expect(guardAmount("1,5", "1", PAY_AMOUNT)).toEqual({ ok: true, value: "1.5" });
    expect(guardAmount(" 12.5 ", "", PAY_AMOUNT)).toEqual({ ok: true, value: "12.5" });
  });

  it("refuses a minus sign and keeps what the field held, saying why", () => {
    for (const raw of ["-", "-5", "−5", "5-"]) {
      const g = guardAmount(raw, "", PAY_AMOUNT);
      expect(g, raw).toMatchObject({ ok: false, value: "", why: "negative" });
    }
    const g = guardAmount("-", "", PAY_AMOUNT);
    expect(g.ok).toBe(false);
    if (!g.ok) expect(g.note).toBe("An amount cannot be negative. That key was not added.");
  });

  it("refuses letters, symbols and spaces inside a number", () => {
    for (const raw of ["abc", "1e5", "5 0", "$5", "1_000"])
      expect(guardAmount(raw, "7", PAY_AMOUNT), raw).toMatchObject({ ok: false, value: "7", why: "characters" });
  });

  it("refuses a second decimal point", () => {
    expect(guardAmount("1.2.3", "1.2", PAY_AMOUNT)).toMatchObject({ ok: false, value: "1.2", why: "second-point" });
    expect(guardAmount("1.5.", "1.5", PAY_AMOUNT)).toMatchObject({ ok: false, why: "second-point" });
  });

  it("refuses a tenth whole digit and a seventh decimal, and never cuts a number down to a different one", () => {
    expect(guardAmount("1234567890", "123456789", PAY_AMOUNT)).toMatchObject({
      ok: false,
      value: "123456789",
      why: "too-many-whole",
    });
    expect(guardAmount("1.1234567", "1.123456", PAY_AMOUNT)).toMatchObject({
      ok: false,
      value: "1.123456",
      why: "too-many-decimals",
    });
    // An 11-digit paste is refused whole: the field does not quietly become 123456789.
    const pasted = guardAmount("12345678901", "", PAY_AMOUNT);
    expect(pasted).toMatchObject({ ok: false, value: "", why: "too-many-whole" });
    if (!pasted.ok) expect(pasted.note).toContain("What you entered was not added.");
  });

  it("uses each field's own limits", () => {
    expect(isAmountText("1234567890", MONEY_AMOUNT)).toBe(true);
    expect(isAmountText("1234567890123", MONEY_AMOUNT)).toBe(false);
    expect(isAmountText("12.34", QUANTITY_AMOUNT)).toBe(true);
    expect(isAmountText("12.345", QUANTITY_AMOUNT)).toBe(false);
    expect(refusalNote("too-many-decimals", QUANTITY_AMOUNT, false)).toBe(
      "An amount goes up to 2 decimal places. That key was not added.",
    );
    expect(refusalNote("too-many-whole", PAY_AMOUNT, false)).toBe(
      "An amount here has up to 9 digits before the decimal point. That key was not added.",
    );
  });

  it("has a sentence for every refusal, in plain words with no exclamation mark", () => {
    const all: Refusal[] = ["negative", "characters", "second-point", "too-many-whole", "too-many-decimals"];
    for (const why of all)
      for (const several of [false, true]) {
        const note = refusalNote(why, PAY_AMOUNT, several);
        expect(note).toMatch(/^[A-Z].*\.$/);
        expect(note).not.toContain("!");
        expect(note).toContain(several ? "What you entered was not added." : "That key was not added.");
      }
  });

  it("every state the field can be left in is itself an amount", () => {
    // Whatever arrives, what the field holds afterwards is always an amount.
    const inputs = ["-5", "abc", "1.2.3", "99999999999", "1.1234567", "1,5", " 7 ", "", ".", "0"];
    for (const raw of inputs) {
      const g = guardAmount(raw, "3", PAY_AMOUNT);
      expect(isAmountText(g.value, PAY_AMOUNT), `${JSON.stringify(raw)} -> ${g.value}`).toBe(true);
    }
  });
});
