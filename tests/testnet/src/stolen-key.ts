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
 * It is also a sealing recipient (ARCHITECTURE 8s, W7.2): an ML-KEM-1024 key registered on chain and a Mizuhiki card,
 * from a sealing seed kept beside the others. Its X25519 secret key, the classical half a quantum computer would
 * recover, is published too; its ML-KEM-1024 secret is not. One hybrid envelope is stored for it on the API, as any
 * sender's would be, so /judge and `tools/qday-check.mjs` can show recorded traffic staying closed.
 *
 *   MIZUHIKI_API=<api url> pnpm --filter @mizuhiki/testnet stolen-key   (testnet only; funds it from the dev wallet; idempotent)
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { addressFromPublicKey, classicalKeyFromPrivate, pqKeyFromSeed, signSiwq } from "@qorechain/qoresign";
import { recipientOf, sealKeysFromSeed, signRecipientCard } from "@qorechain/qoreseal";
import {
  DENOMS,
  NETWORK,
  balanceOf,
  kemKeyChecked,
  pqKeyOnChain,
  registerKemKey,
  registerPqKey,
  cardHashAt,
  cardHashHex,
  setCardOnChain,
  snapshot,
  type Signer,
} from "@mizuhiki/chain";
import { Purpose, cardHash, sealItem, sha256Hex, solvePow, toBase64Url, utf8 } from "@mizuhiki/core";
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
  /** The sealing seed (W7.2): its ML-KEM-1024 secret stays here; only its X25519 secret is published. */
  sealSeed?: string;
}
function kept(): Kept {
  if (existsSync(SECRET)) {
    const k = JSON.parse(readFileSync(SECRET, "utf8")) as Kept;
    if (!k.sealSeed) {
      k.sealSeed = hex(randomBytes(32));
      writeFileSync(SECRET, JSON.stringify(k), { mode: 0o600 });
    }
    return k;
  }
  const k = { classicalPrivateKey: hex(randomBytes(32)), pqSeed: hex(randomBytes(32)), sealSeed: hex(randomBytes(32)) };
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
  ? (JSON.parse(readFileSync(PUBLIC, "utf8")) as {
      registerTx?: string | null;
      sealing?: {
        kemRegisterTx?: string | null;
        cardTx?: string | null;
        harvest?: { envelope: string; storedAt: string } | null;
      };
    })
  : undefined;

// ---- the sealing key (W7.2)
const seal = sealKeysFromSeed(Buffer.from(k.sealSeed ?? "", "hex"));
let kemRegisterTx: string | null = previous?.sealing?.kemRegisterTx ?? null;
const kem = (await kemKeyChecked(signer.address)).value;
if (!kem.registered) kemRegisterTx = (await registerKemKey(signer, seal)).txHash;
else if (hex(kem.publicKey ?? new Uint8Array()) !== hex(seal.mlkemPublicKey))
  throw new Error("a different ML-KEM-1024 key is registered for this account; refusing to publish its X25519 half");

// ---- its card and one stored envelope, on the API
const API = process.env.MIZUHIKI_API;
if (!API) throw new Error("set MIZUHIKI_API to the API the site uses, to publish the card and store one envelope");
const call = async <T>(path: string, init: { method?: string; body?: unknown; token?: string } = {}): Promise<T> => {
  const r = await fetch(`${API}${path}`, {
    method: init.method ?? "GET",
    headers: {
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
    },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
  });
  if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  return (await r.json()) as T;
};
const ch = await call<{ message: string; nonce: string }>("/auth/challenge", {
  method: "POST",
  body: { address: signer.address },
});
const { token } = await call<{ token: string }>("/auth/verify", {
  method: "POST",
  body: { nonce: ch.nonce, signature: signSiwq({ message: ch.message, classicalKey: classical, pqKey: pq }) },
});
const card = signRecipientCard({
  chainId: NETWORK.chainId,
  address: signer.address,
  keys: seal,
  classicalKey: classical,
  pqKey: pq,
});
const served = await fetch(`${API}/cards/${signer.address}`).then((r) =>
  r.ok ? (r.json() as Promise<{ card: unknown }>) : null,
);
// The card the server holds is the one recorded on the registry, as for every Mizuhiki account (W7.3).
const kept_card = served ? (served.card as typeof card) : card;
const want = cardHashHex(cardHash(kept_card));
const onReg = await cardHashAt(await snapshot(), signer.address);
let cardTx: string | null = previous?.sealing?.cardTx ?? null;
if (!onReg || `0x${onReg}` !== want.toLowerCase())
  cardTx = await setCardOnChain({ ...signer, evm: address.hex as `0x${string}` }, want);
if (!served) await call("/cards", { method: "PUT", body: { card }, token });
let harvest = previous?.sealing?.harvest ?? null;
if (!harvest || !(await fetch(`${API}/blobs/${harvest.envelope}`)).ok) {
  const sealed = sealItem({
    purpose: Purpose.message,
    readers: [recipientOf(seal)],
    plaintext: utf8(
      JSON.stringify({
        v: 1,
        kind: "message",
        text: "Recorded today, to be opened later: it stays closed.",
        contact: "",
        files: [],
        sentAt: new Date().toISOString(),
      }),
    ),
  });
  const { powBits } = await call<{ powBits: number }>("/drop/config");
  await call(`/drop/${signer.address}`, {
    method: "POST",
    body: {
      envelope: toBase64Url(sealed.envelope),
      kind: "message",
      chunks: [],
      pow: solvePow(signer.address, sealed.hash, powBits),
    },
  });
  harvest = { envelope: sealed.hash, storedAt: new Date().toISOString() };
}
const record = {
  title: "A stolen classical key, published on purpose",
  network: NETWORK.chainId,
  address: address.bech32,
  evm: address.hex,
  classicalPrivateKey: `0x${k.classicalPrivateKey}`,
  classicalKeyType: "eth_secp256k1",
  mlDsa87PublicKeySha256: sha256Hex(pq.publicKey),
  registerTx: registerTx ?? previous?.registerTx ?? null,
  sealing: {
    x25519SecretKey: `0x${hex(seal.x25519SecretKey)}`,
    x25519PublicKey: `0x${hex(seal.x25519PublicKey)}`,
    mlKem1024PublicKeySha256: sha256Hex(seal.mlkemPublicKey),
    kemRegisterTx,
    cardTx,
    harvest,
    note: "The X25519 secret is the classical half of this account's sealing key, published on purpose. Its ML-KEM-1024 secret is not published. A Mizuhiki envelope needs both halves to open.",
  },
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
