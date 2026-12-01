import { describe, expect, it } from "vitest";
import { createSiwqMessage } from "@qorechain/qoresign";
import { CHAIN_ID, checkSignInMessage } from "../src";

const ADDRESS = "qor14rdlmfr7r9wuk38r4nnutj0cj8e7wt07sqtar4";
const NOW = Date.parse("2026-12-01T12:00:00Z");
const msg = (over: Partial<Parameters<typeof createSiwqMessage>[0]> = {}) =>
  createSiwqMessage({
    domain: "mizuhiki-app.vercel.app",
    scheme: "https",
    address: ADDRESS,
    statement: "Sign in to Mizuhiki.",
    uri: "https://mizuhiki-app.vercel.app",
    version: "1",
    chainId: CHAIN_ID,
    nonce: "0123456789abcdef0123456789abcdef",
    issuedAt: new Date(NOW).toISOString(),
    expirationTime: new Date(NOW + 5 * 60_000).toISOString(),
    ...over,
  });
const want = { host: "mizuhiki-app.vercel.app", address: ADDRESS, nonce: "0123456789abcdef0123456789abcdef", now: NOW };

describe("checking a sign-in message before signing it", () => {
  it("accepts the message our server sends for this site, account, chain and challenge", () => {
    expect(() => checkSignInMessage(msg(), want)).not.toThrow();
  });

  it("refuses a sign-in for another site, account, chain or challenge, so a taken-over server cannot borrow the keys", () => {
    expect(() => checkSignInMessage(msg({ domain: "evil.example", uri: "https://evil.example" }), want)).toThrow(
      /for evil\.example, not this site\. Nothing was signed\./,
    );
    expect(() => checkSignInMessage(msg({ address: "qor1szl40n4ty089rg9wcg0tgrhmeeyjeywjgr4y6c" }), want)).toThrow(
      /for another account/,
    );
    expect(() => checkSignInMessage(msg({ chainId: "qorechain-vladi" }), want)).toThrow(/not qorechain-diana/);
    expect(() => checkSignInMessage(msg({ nonce: "ffffffffffffffffffffffffffffffff" }), want)).toThrow(
      /for another challenge/,
    );
  });

  it("refuses one that is expired, open-ended, long-lived or dated ahead", () => {
    expect(() => checkSignInMessage(msg(), { ...want, now: NOW + 6 * 60_000 })).toThrow(/not short-lived/);
    const open = msg()
      .split("\n")
      .filter((l) => !l.startsWith("Expiration Time:"))
      .join("\n");
    expect(() => checkSignInMessage(open, want)).toThrow(/not short-lived/);
    expect(() =>
      checkSignInMessage(msg({ expirationTime: new Date(NOW + 24 * 3600_000).toISOString() }), want),
    ).toThrow(/not short-lived/);
    expect(() =>
      checkSignInMessage(
        msg({
          issuedAt: new Date(NOW + 3600_000).toISOString(),
          expirationTime: new Date(NOW + 3605_000).toISOString(),
        }),
        want,
      ),
    ).toThrow(/dated in the future/);
    expect(() => checkSignInMessage("not a sign-in", want)).toThrow(/could not be read/);
  });
});
