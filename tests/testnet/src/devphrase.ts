/**
 * The testnet-only dev wallet's recovery phrase, read from ~/.secrets/qorechain/testnet-wallet.env. Kept apart from
 * devwallet.ts so a script can use it without loading the deployment record (deploy-v2.ts runs before one exists).
 * Never printed.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";

export function devPhrase(): string {
  const path = `${homedir()}/.secrets/qorechain/testnet-wallet.env`;
  const env = Object.fromEntries(
    readFileSync(path, "utf8")
      .split("\n")
      .filter((l) => l.includes("=") && !l.startsWith("#"))
      .map((l) => {
        const i = l.indexOf("=");
        return [l.slice(0, i), l.slice(i + 1).replace(/^"|"$/g, "")];
      }),
  ) as Record<string, string>;
  const m = env.QORE_MNEMONIC;
  if (!m) throw new Error("QORE_MNEMONIC missing from the testnet wallet file");
  return m;
}
