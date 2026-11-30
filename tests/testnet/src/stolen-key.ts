/**
 * The published stolen key. A real QoreChain testnet account that holds test QOR and fUSD and has its ML-DSA-87 key
 * registered with proof of possession, whose classical secp256k1 private key is published in this repository on
 * purpose (apps/web/public/evidence/stolen-key.json). Anyone can play the thief who has broken or stolen that key:
 * `pnpm verify` and /judge try to move the account's funds and act in its name with it, and the chain refuses.
 *
 * Its keys are made from fresh random bytes, not from a recovery phrase, so the published classical key reveals
 * nothing about any other key. The ML-DSA-87 seed stays on the machine that set it up
 * (~/.secrets/qorechain/published-stolen-key.json, never committed) and is needed only to set the account up again.
 *
 *   pnpm --filter @mizuhiki/testnet stolen-key        (testnet only; funds the account from the dev wallet; idempotent)
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { addressFromPublicKey, classicalKeyFromPrivate, pqKeyFromSeed } from "@qorechain/qoresign";
import { DENOMS, NETWORK, balanceOf, pqKeyOnChain, registerPqKey, type Signer } from "@mizuhiki/chain";
import { sha256Hex } from "@mizuhiki/core";
import { topUp } from "./personas";

const chainId: string = NETWORK.chainId;
if (chainId !== "qorechain-diana") throw new Error("the published stolen key exists on testnet only");

const SECRET_DIR = join(homedir(), ".secrets", "qorechain");
const SECRET = join(SECRET_DIR, "published-stolen-key.json");
const PUBLIC = new URL("../../../apps/web/public/evidence/stolen-key.json", import.meta.url);
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

interface Kept {
  classicalPrivateKey: string;
  pqSeed: string;
}
function kept(): Kept {
  if (existsSync(SECRET)) return JSON.parse(readFileSync(SECRET, "utf8")) as Kept;
  const k = { classicalPrivateKey: hex(randomBytes(32)), pqSeed: hex(randomBytes(32)) };
  mkdirSync(SECRET_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(SECRET, JSON.stringify(k), { mode: 0o600 });
  chmodSync(SECRET, 0o600);
  return k;
}

const k = kept();
const classical = classicalKeyFromPrivate(Buffer.from(k.classicalPrivateKey, "hex"), "eth_secp256k1");
const address = addressFromPublicKey(classical.publicKey, "eth_secp256k1");
const pq = pqKeyFromSeed(Buffer.from(k.pqSeed, "hex"));
const signer: Signer = { address: address.bech32, classical, pq };

const QOR = 2_000_000n; // 2 test QOR
const FUSD = 25_000_000n; // 25 fUSD
await topUp(signer.address, DENOMS.QOR.denom, QOR, "published-stolen-key");
await topUp(signer.address, DENOMS.fUSD.denom, FUSD, "published-stolen-key");

let registerTx: string | null = null;
const before = await pqKeyOnChain(signer.address, { oneNode: "never" });
if (!before.publicKey) {
  const r = await registerPqKey(signer);
  registerTx = r.txHash;
} else if (hex(before.publicKey) !== hex(pq.publicKey)) {
  throw new Error("a different ML-DSA-87 key is registered for this account; refusing to publish it");
}
const after = await pqKeyOnChain(signer.address, { oneNode: "never" });
if (!after.publicKey || hex(after.publicKey) !== hex(pq.publicKey) || !after.possessionProven)
  throw new Error("the ML-DSA-87 key is not registered with proof of possession yet; run again in a moment");

const previous = existsSync(PUBLIC)
  ? (JSON.parse(readFileSync(PUBLIC, "utf8")) as { registerTx?: string | null })
  : undefined;
const record = {
  title: "A stolen classical key, published on purpose",
  network: NETWORK.chainId,
  address: address.bech32,
  evm: address.hex,
  classicalPrivateKey: `0x${k.classicalPrivateKey}`,
  classicalKeyType: "eth_secp256k1",
  mlDsa87PublicKeySha256: sha256Hex(pq.publicKey),
  registerTx: registerTx ?? previous?.registerTx ?? null,
  heldAtSetup: {
    uqor: (await balanceOf(signer.address, DENOMS.QOR.denom)).toString(),
    fusd: (await balanceOf(signer.address, DENOMS.fUSD.denom)).toString(),
  },
  note:
    "Testnet only. This is the account's real classical secp256k1 private key. Its ML-DSA-87 key is registered with " +
    "proof of possession and is not published, so the chain refuses anything signed with this key alone. Try it. " +
    "Never send real funds to this address on any network: on chains without that rule, anyone can take them.",
};
writeFileSync(PUBLIC, `${JSON.stringify(record, null, 2)}\n`);
console.log(`published stolen key: ${record.address} (${record.evm}), ML-DSA-87 key registered`);
console.log(`holds ${record.heldAtSetup.uqor} uqor and ${record.heldAtSetup.fusd} fUSD units`);
