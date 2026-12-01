/**
 * "Be the thief" (/judge, section 3). The published stolen key, and the plain-words reading of what QoreChain answers
 * when it is used: a classical-only send must be refused with pqc code 20, a send with a forged ML-DSA-87 layer with
 * pqc code 21, and an EVM transfer for having no open authorisation window. The signing and sending are in
 * packages/chain (attack.ts), built as `pnpm verify` builds them; this file only reads the answers.
 */
import { classicalKeyFromPrivate, type ClassicalKey } from "@qorechain/qoresign";
import type { Hex } from "viem";
import stolen from "../../public/evidence/stolen-key.json";

export const STOLEN = stolen;

/** The published classical key as a QoreSign key (the account's address is checked against it by the caller). */
export function stolenKey(): ClassicalKey {
  const hex = stolen.classicalPrivateKey.replace(/^0x/, "");
  const bytes = Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16));
  return classicalKeyFromPrivate(bytes, "eth_secp256k1");
}

export const stolenPrivateKeyHex = (): Hex => stolen.classicalPrivateKey as Hex;

/** What the chain said to a broadcast: its code and codespace, and its own log. */
export interface NativeAnswer {
  txhash: string;
  code: number;
  codespace: string;
  log: string;
}

export interface Verdict {
  /** The attempt did not get in. */
  stopped: boolean;
  /** …and it was stopped by the post-quantum rule the attempt is meant to meet, not by something unrelated. */
  byThePqRule: boolean;
  /** The chain's own code, as shown ("pqc code 20"). */
  code: string;
  /** The chain's own words, tidied for one line. */
  reason: string;
}

/** The pqc codes the chain gives: 20 for a classical-only send, 21 for a hybrid whose ML-DSA-87 layer does not verify. */
export const PQC = { classicalOnly: 20, forgedLayer: 21 } as const;

const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();

/** Read the chain's answer to a native-lane broadcast against the code that attempt must get. */
export function nativeVerdict(answer: NativeAnswer, expected: (typeof PQC)[keyof typeof PQC]): Verdict {
  const stopped = answer.code !== 0;
  return {
    stopped,
    byThePqRule: stopped && answer.codespace === "pqc" && answer.code === expected,
    code: answer.code === 0 ? "code 0: accepted" : `${answer.codespace} code ${answer.code}`,
    reason: oneLine(answer.log),
  };
}

/** The refusal an EVM transfer from an account with a registered ML-DSA-87 key and no open window must get. */
export const NO_WINDOW = /has no open EVM authori[sz]ation window/;

export function evmVerdict(r: { accepted: true; hash: string } | { accepted: false; reason: string }): Verdict {
  if (r.accepted)
    return { stopped: false, byThePqRule: false, code: "accepted", reason: `The EVM lane took it: ${r.hash}` };
  return { stopped: true, byThePqRule: NO_WINDOW.test(r.reason), code: "no EVM window", reason: oneLine(r.reason) };
}

/** The chain's balances for the account, in base units. */
export interface Balances {
  qor: bigint;
  fusd: bigint;
}

/** Nothing left the account: neither balance is lower (anyone may send a public address more). */
export const nothingLeft = (before: Balances, after: Balances): boolean =>
  after.qor >= before.qor && after.fusd >= before.fusd;

/** "1.969149 QOR" / "25 fUSD" from base units (6 decimals). */
export function amountText(units: bigint, symbol: string): string {
  const whole = units / 1_000_000n;
  const frac = (units % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${whole.toLocaleString("en-US")}${frac ? `.${frac}` : ""} ${symbol}`;
}
