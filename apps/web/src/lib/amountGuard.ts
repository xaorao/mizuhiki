"use client";
/**
 * The guard on every field where a person types an amount of money. A field never holds anything that is not an
 * amount (digits and one decimal point, within the size the chain and the page can carry), and when it refuses what
 * was typed or pasted it says so in plain words, in a live region, so nobody is left looking at a field that quietly
 * did something else. The refusal keeps what the field held before: a number is never cut down to a different one.
 */
import { useCallback, useEffect, useRef, useState } from "react";

export interface AmountRules {
  /** Most digits before the decimal point. */
  maxWhole: number;
  /** Most digits after it. */
  maxDecimals: number;
  /** What the amount is in ("fUSD"), for the words about decimal places. */
  unit?: string | undefined;
}

/** A payment: up to 9 whole digits and the 6 decimals both test tokens carry. */
export const PAY_AMOUNT: AmountRules = { maxWhole: 9, maxDecimals: 6 };
/** A tip, a price or an invoice line: 12 whole digits, 6 decimals. */
export const MONEY_AMOUNT: AmountRules = { maxWhole: 12, maxDecimals: 6 };
/** A quantity on an invoice: 7 whole digits, 2 decimals. */
export const QUANTITY_AMOUNT: AmountRules = { maxWhole: 7, maxDecimals: 2 };

export type Refusal = "negative" | "characters" | "second-point" | "too-many-whole" | "too-many-decimals";

export type Guarded = { ok: true; value: string } | { ok: false; value: string; why: Refusal; note: string };

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Is this text an amount as the rules allow it (an empty field and a lone point are fine while someone types)? */
export function isAmountText(text: string, rules: AmountRules): boolean {
  return new RegExp(`^\\d{0,${rules.maxWhole}}(\\.\\d{0,${rules.maxDecimals}})?$`).test(text);
}

function refusal(raw: string, rules: AmountRules): Refusal | null {
  if (isAmountText(raw, rules)) return null;
  if (/[-−‒-―]/.test(raw)) return "negative";
  if (/[^\d.]/.test(raw)) return "characters";
  const [whole = "", ...rest] = raw.split(".");
  if (rest.length > 1) return "second-point";
  if (whole.length > rules.maxWhole) return "too-many-whole";
  return "too-many-decimals";
}

/** The sentence for a refusal. `several` is true when more than one character arrived at once (a paste). */
export function refusalNote(why: Refusal, rules: AmountRules, several: boolean): string {
  const lead: Record<Refusal, string> = {
    negative: "An amount cannot be negative.",
    characters: "An amount takes digits and one decimal point only.",
    "second-point": "An amount has one decimal point.",
    "too-many-whole": `An amount here has up to ${plural(rules.maxWhole, "digit")} before the decimal point.`,
    "too-many-decimals": `${rules.unit ? `${rules.unit} goes` : "An amount goes"} up to ${plural(rules.maxDecimals, "decimal place")}.`,
  };
  return `${lead[why]} ${several ? "What you entered was not added." : "That key was not added."}`;
}

/**
 * Decide what a field holds after `raw` arrives while it held `prev`. A decimal comma is read as a point. Anything
 * that is not an amount is refused whole, with the reason, and the field keeps `prev`.
 */
export function guardAmount(raw: string, prev: string, rules: AmountRules): Guarded {
  // Spaces around a pasted number are not part of it.
  const text = raw.trim().replace(/,/g, ".");
  const why = refusal(text, rules);
  if (!why) return { ok: true, value: text };
  return { ok: false, value: prev, why, note: refusalNote(why, rules, Math.abs(raw.length - prev.length) > 1) };
}

/** How long the sentence stays on screen once the typing that caused it has moved on. */
const SHOW_MS = 9000;

/**
 * The state behind amount fields: `change(raw, prev, set, key)` for what arrives, `note` / `noteFor(key)` for the
 * sentence to put in a live region (a <FieldNote> or a TextField's `notice`), `clear` for blur and reset. A form with
 * several fields shares one guard and names each by `key`. The sentence outlives the next accepted key, so "-5" typed
 * on a phone still says the minus was not added even though the 5 went in.
 */
export function useAmountGuard(rules: AmountRules) {
  const [said, setSaid] = useState<{ key: string; text: string } | null>(null);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const clear = useCallback(() => {
    window.clearTimeout(timer.current);
    setSaid(null);
  }, []);
  const change = useCallback(
    (raw: string, prev: string, set: (v: string) => void, key = ""): boolean => {
      const g = guardAmount(raw, prev, rules);
      if (g.ok) {
        set(g.value);
        return true;
      }
      setSaid({ key, text: g.note });
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setSaid(null), SHOW_MS);
      return false;
    },
    [rules],
  );
  const noteFor = useCallback((key: string) => (said && said.key === key ? said.text : null), [said]);
  return { note: noteFor(""), noteFor, change, clear };
}
