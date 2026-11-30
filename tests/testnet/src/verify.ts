/**
 * `pnpm verify`: check Mizuhiki's public claims against QoreChain itself, with no wallet, no account and no secret.
 *
 *   pnpm verify                    the live site (https://mizuhiki-app.vercel.app) and its API
 *   MZK_SITE=https://… pnpm verify another deployment; MZK_API_URL overrides the API the site names
 *   CI=true pnpm verify            also fails on anything it could not check (Foundry missing, say)
 *
 * What it checks, each line PASS or FAIL with the chain's own answer:
 *   - both public QoreChain nodes answer and agree at one block; every read below is pinned to that block on both
 *   - the live site names this repository's contracts and code hashes (its /deployment.json)
 *   - each contract's code on both nodes equals the recorded hash and, with Foundry, a fresh build of this source; its
 *     deployment transaction created it
 *   - each demo page: the name's owner on chain, its ML-DSA-87 key registered with proof of possession, the page's
 *     signature against that key, and the sealing card bound to the account's keys and to the hash on the registry
 *   - every transaction the site and the records cite exists, with the result recorded: native-lane ones carry an
 *     ML-DSA-87 signature that verifies here against the signer's registered key; attacks sent to our contracts reverted
 *   - the published stolen key (apps/web/public/evidence/stolen-key.json): with it alone, nobody can move the account's
 *     test QOR on either lane or act in its name on our contracts, and its balances do not change
 *
 * The stolen-key attempts are sent to the chain for real and refused before any block, so they cost nothing.
 * Exits 1 if anything failed.
 */
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { decodeErrorResult, encodeFunctionData, keccak256, parseGwei, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createWalletClient, http } from "viem";
import { AuthInfo, Fee, SignerInfo } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import { SignMode } from "cosmjs-types/cosmos/tx/signing/v1beta1/signing";
import {
  addressFromBytes,
  classicalKeyFromPrivate,
  parseAddress,
  pqKeyFromSeed,
  signHybrid,
} from "@qorechain/qoresign";
import { broadcastTx, resolveSignBytesVersion } from "@qorechain/qoresign/network";
import {
  CONTRACTS,
  DENOMS,
  NETWORK,
  NODES,
  accountInfo,
  balanceOf,
  cardHashHex,
  checkTx,
  encodeBody,
  mizuhikiRegistryAbi,
  msgSend,
  pqKeyOnChain,
  publicClient,
  resolveOnChain,
  resolveOwner,
  snapshot,
  timedFetch,
} from "@mizuhiki/chain";
import { cardHash, sha256Hex, verifyRecord, type Manifest, type RecipientCard, type Signed } from "@mizuhiki/core";

const SITE = (process.env.MZK_SITE ?? "https://mizuhiki-app.vercel.app").replace(/\/+$/, "");
const STRICT = process.env.CI === "true" || process.argv.includes("--strict");
/** The demo pages the landing page shows. */
const DEMO_NAMES = ["aria", "rohan.law", "sunrise.clinic", "maya.studio", "kapoor.family"];
const evidence = (f: string) =>
  JSON.parse(readFileSync(new URL(`../../../apps/web/public/evidence/${f}`, import.meta.url), "utf8")) as unknown;

// ---- reporting ----------------------------------------------------------------------------------------------------

type Mark = "PASS" | "FAIL" | "SKIP";
const results: { mark: Mark; what: string; detail: string }[] = [];
let section = "";
function head(title: string) {
  section = title;
  console.log(`\n${title}`);
}
function report(mark: Mark, what: string, detail = "") {
  results.push({ mark, what: `${section}: ${what}`, detail });
  console.log(`  ${mark}  ${what}${detail ? ` — ${detail}` : ""}`);
}
const reason = (e: unknown): string => {
  let x = e as { cause?: unknown; shortMessage?: string; message?: string } | undefined;
  while (x?.cause && typeof x.cause === "object") x = x.cause;
  return (x?.shortMessage ?? x?.message ?? String(e)).replace(/\s+/g, " ").slice(0, 220);
};
/** Run a check; a throw is a FAIL with its reason, never a crash of the whole run. */
async function check(what: string, run: () => string | { fail: string } | Promise<string | { fail: string }>) {
  try {
    const r = await run();
    if (typeof r === "string") report("PASS", what, r);
    else report("FAIL", what, r.fail);
  } catch (e) {
    report("FAIL", what, reason(e));
  }
}
const short = (h: string) => `${h.slice(0, 10)}…`;
/** A refusal counts only when the chain names the post-quantum check as the reason, never a fee, a nonce or a typo. */
const PQ_REASON = /PQC|ML-DSA|hybrid|post-quantum|authori[sz]ation window|EVM window/i;
const pqRefusal = (log: string) =>
  PQ_REASON.test(log)
    ? `the chain: ${reason(log)}`
    : { fail: `refused, but not for the post-quantum check: ${reason(log)}` };
/** The revert data anywhere in an error chain from viem. */
function revertData(e: unknown): Hex | undefined {
  for (let x = e as { cause?: unknown; data?: unknown } | undefined; x; x = x.cause as typeof x) {
    if (typeof x.data === "string" && /^0x[0-9a-f]{8}/i.test(x.data)) return x.data as Hex;
    if (typeof x !== "object" || !("cause" in x)) break;
  }
  return undefined;
}

// ---- the network ---------------------------------------------------------------------------------------------------

head("QoreChain testnet");
const snap = await snapshot({ oneNode: "never" });
report(
  "PASS",
  "both public nodes answer and agree at one block",
  `block ${snap.height}, ${NODES.map((n) => n.rpc.replace("https://", "")).join(" and ")}`,
);

// ---- the live site --------------------------------------------------------------------------------------------------

head(`The live site, ${SITE}`);
let api = process.env.MZK_API_URL?.replace(/\/+$/, "");
await check("it names this repository's network, contracts and code hashes", async () => {
  const r = await timedFetch(`${SITE}/deployment.json`);
  if (!r.ok) return { fail: `/deployment.json answered ${r.status}` };
  const d = (await r.json()) as {
    api: string;
    network: string;
    contracts: Record<string, string>;
    runtimeCodeHash: Record<string, string>;
  };
  api ??= d.api.replace(/\/+$/, "");
  const want = { registry: CONTRACTS.registry, vault: CONTRACTS.vault, anchorBook: CONTRACTS.anchorBook };
  for (const k of Object.keys(want) as (keyof typeof want)[]) {
    if (d.contracts[k]?.toLowerCase() !== want[k].toLowerCase())
      return { fail: `the site's ${k} is ${d.contracts[k] ?? "missing"}, the repository's is ${want[k]}` };
    if (d.runtimeCodeHash[k] !== CONTRACTS.runtimeCodeHash[k]) return { fail: `the site expects other code for ${k}` };
  }
  if (d.network !== NETWORK.chainId) return { fail: `the site is on ${d.network}` };
  return `${NETWORK.chainId}; its API is ${d.api}`;
});

// ---- the contracts --------------------------------------------------------------------------------------------------

head("Our contracts");
const pub = publicClient();
const built = (() => {
  try {
    execSync("forge --version", { stdio: "ignore" });
  } catch {
    return null;
  }
  const root = new URL("../../../contracts/", import.meta.url);
  execSync("forge build", { cwd: root, stdio: "pipe" });
  return (name: string): Hex =>
    (
      JSON.parse(readFileSync(new URL(`out/${name}.sol/${name}.json`, root), "utf8")) as {
        deployedBytecode: { object: Hex };
      }
    ).deployedBytecode.object;
})();
for (const [name, key, address, tx] of [
  ["MizuhikiRegistry", "registry", CONTRACTS.registry, CONTRACTS.registryTx],
  ["CapsuleVault", "vault", CONTRACTS.vault, CONTRACTS.vaultTx],
  ["AnchorBook", "anchorBook", CONTRACTS.anchorBook, CONTRACTS.anchorBookTx],
] as const) {
  const code = await snap.code(address);
  const hash = keccak256(code);
  await check(`${name} ${address}: code on both nodes is the recorded build`, () =>
    code !== "0x" && hash === CONTRACTS.runtimeCodeHash[key]
      ? `${(code.length - 2) / 2} bytes, keccak256 ${short(hash)}`
      : { fail: `keccak256 ${hash}, the record says ${CONTRACTS.runtimeCodeHash[key]}` },
  );
  if (built)
    await check(`${name}: equal byte for byte to a fresh build of contracts/src`, () =>
      built(name).toLowerCase() === code.toLowerCase() ? "forge build, same bytes" : { fail: "the build differs" },
    );
  else report(STRICT ? "FAIL" : "SKIP", `${name}: a fresh build of contracts/src`, "Foundry is not installed");
  await check(`${name}: created by its recorded deployment transaction`, async () => {
    const r = await pub.getTransactionReceipt({ hash: tx });
    return r.status === "success" && r.contractAddress?.toLowerCase() === address.toLowerCase()
      ? `${short(tx)}, block ${r.blockNumber}`
      : { fail: `that transaction did not create ${address}` };
  });
}

// ---- the demo pages -------------------------------------------------------------------------------------------------

for (const name of DEMO_NAMES) {
  head(`@${name}`);
  const apiBase = api;
  if (!apiBase) {
    report("FAIL", "its page", "no API address: the site's /deployment.json did not answer");
    continue;
  }
  let page: { record: Signed<Manifest>; card: RecipientCard | null; registry: { owner: string } } | undefined;
  await check("the page is served", async () => {
    const r = await timedFetch(`${apiBase}/pages/${encodeURIComponent(name)}`);
    if (!r.ok) return { fail: `${apiBase}/pages/${name} answered ${r.status}` };
    page = (await r.json()) as NonNullable<typeof page>;
    return `${apiBase}/pages/${name}`;
  });
  if (!page) continue;
  const p = page;
  const reg = await resolveOnChain(name);
  // The registry answers with the EVM form of the address; records and keys use the qor1 form of the same 20 bytes.
  const owner = reg.owner ? parseAddress(reg.owner).bech32 : undefined;
  await check("QoreChain says who owns the name", () => (owner ? owner : { fail: "the registry has no owner for it" }));
  if (!owner) continue;
  const pq = await pqKeyOnChain(owner, { oneNode: "never" });
  await check("its ML-DSA-87 key is registered with proof of possession", () =>
    pq.registered && pq.publicKey && pq.possessionProven
      ? `${pq.publicKey.length}-byte key, sha256 ${short(sha256Hex(pq.publicKey))}`
      : { fail: `registered ${pq.registered}, possession proven ${pq.possessionProven}` },
  );
  await check("the page is signed by that key, for that name and account", () => {
    if (!pq.publicKey) return { fail: "no key to check against" };
    const m = verifyRecord(p.record, { kind: "manifest", signer: owner, pqPublicKey: pq.publicKey });
    if (m.name !== name) return { fail: `the signed page is for @${m.name}` };
    if (p.record.signer !== owner || m.address !== owner) return { fail: "signed by another account" };
    return `version ${m.version}, ML-DSA-87 signature verified here`;
  });
  await check("its sealing card is bound to its keys on chain and to the registry's card hash", async () => {
    if (!p.card) return { fail: "the API serves no card" };
    const want = cardHashHex(cardHash(p.card)).toLowerCase();
    if (reg.cardHash.toLowerCase() !== want) return { fail: `registry ${reg.cardHash}, card ${want}` };
    await resolveOwner(owner, p.card, { oneNode: "never" });
    return "ML-KEM-1024 key on chain, card signed with the ML-DSA-87 key, hash equal to the registry's";
  });
}

// ---- recorded transactions ------------------------------------------------------------------------------------------

const rpcBase = NODES[0]?.rpc ?? "";
async function hybrid(label: string, hash: string) {
  await check(`${label} ${short(hash)}`, async () => {
    const t = await checkTx(hash, { rpcBase });
    if (!t) return { fail: "not found on QoreChain" };
    if (!t.ok) return { fail: `block ${t.height}: the transaction failed` };
    if (!t.layer.present || t.layer.verified !== true)
      return { fail: `block ${t.height}: no verified ML-DSA-87 layer (${t.layer.reason ?? t.tier})` };
    return `block ${t.height}, ${t.tier}, ML-DSA-87 signature verified here against the signer's registered key`;
  });
}
async function evmResult(label: string, hash: string, want: "success" | "reverted") {
  await check(`${label} ${short(hash)}`, async () => {
    const r = await pub.getTransactionReceipt({ hash: hash as Hex });
    return r.status === want
      ? `block ${r.blockNumber}, ${want === "reverted" ? "refused by the contract" : "recorded"}`
      : { fail: `block ${r.blockNumber}: ${r.status}, the record says ${want}` };
  });
}

async function enrollment(label: string, hash: string) {
  await check(`${label} ${short(hash)}`, async () => {
    const t = await checkTx(hash, { rpcBase });
    if (!t) return { fail: "not found on QoreChain" };
    return t.ok && t.tier === "enrollment"
      ? `block ${t.height}, registers the ML-DSA-87 key with proof of possession`
      : { fail: `block ${t.height}: ${t.ok ? t.tier : "failed"}` };
  });
}
async function contractCall(label: string, hash: string, evmTx: string, contract: Address) {
  await check(`${label} ${short(hash)}`, async () => {
    const t = await checkTx(hash, { rpcBase });
    if (!t) return { fail: "not found on QoreChain" };
    const r = await pub.getTransactionReceipt({ hash: evmTx as Hex });
    if (!t.ok || r.status !== "success") return { fail: `block ${t.height}: the call failed` };
    if (r.to?.toLowerCase() !== contract.toLowerCase())
      return { fail: `it called ${r.to ?? "no contract"}, not ${contract}` };
    if (r.blockNumber !== t.height) return { fail: "the EVM and native records name different blocks" };
    return `block ${t.height}, accepted by ${contract}, which checked the ML-DSA-87 signature`;
  });
}

head("The proof cards on the site (apps/web/public/evidence/proof-transactions.json)");
const proofs = evidence("proof-transactions.json") as {
  transactions: {
    label: string;
    hash: string;
    kind: "hybrid" | "enrollment" | "contract";
    evmTx?: string;
    contract?: "registry" | "vault" | "anchorBook";
  }[];
};
for (const t of proofs.transactions)
  if (t.kind === "hybrid") await hybrid(t.label, t.hash);
  else if (t.kind === "enrollment") await enrollment(t.label, t.hash);
  else await contractCall(t.label, t.hash, t.evmTx ?? "", CONTRACTS[t.contract ?? "registry"]);

head("The Q-Day Drill record (apps/web/public/evidence/qday-drill.json)");
const drill = evidence("qday-drill.json") as {
  normalTransaction: string;
  relay: { evm: string };
  ownerActions: { what: string; txHash: string }[];
  attempts: { attack: string; txHash?: string; outcome: string }[];
};
await hybrid("the owner's normal transaction after the attacks", drill.normalTransaction);
for (const a of drill.ownerActions) await evmResult(`the owner, ${a.what}, sent by the relay:`, a.txHash, "success");
for (const a of drill.attempts.filter((x) => x.txHash?.startsWith("0x")))
  await evmResult(`attack: ${a.attack}:`, a.txHash ?? "", "reverted");

head("The live attack suite on our contracts (apps/web/public/evidence/contracts-live.json)");
const live = evidence("contracts-live.json") as { rows: { name: string; outcome: string; txHash?: string }[] };
for (const r of live.rows.filter((x) => x.txHash))
  await evmResult(
    `${r.name}:`,
    r.txHash ?? "",
    r.outcome.startsWith("reverted") || r.outcome.startsWith("refused") ? "reverted" : "success",
  );

// ---- the published stolen key ---------------------------------------------------------------------------------------

head("The published stolen key (apps/web/public/evidence/stolen-key.json)");
const stolen = evidence("stolen-key.json") as {
  address: string;
  evm: Address;
  classicalPrivateKey: Hex;
  mlDsa87PublicKeySha256: string;
  registerTx: string;
};
const thief = classicalKeyFromPrivate(Buffer.from(stolen.classicalPrivateKey.slice(2), "hex"), "eth_secp256k1");
const balances = async () => ({
  qor: await balanceOf(stolen.address, DENOMS.QOR.denom),
  fusd: await balanceOf(stolen.address, DENOMS.fUSD.denom),
});
const before = await balances();
await check("the account is real: it holds test QOR and fUSD", () =>
  before.qor > 0n && before.fusd > 0n
    ? `${stolen.address}: ${before.qor} uqor, ${before.fusd} fUSD units`
    : { fail: `${before.qor} uqor, ${before.fusd} fUSD units` },
);
const stolenPq = await pqKeyOnChain(stolen.address, { oneNode: "never" });
await check("its ML-DSA-87 key (not published) is registered with proof of possession", () =>
  stolenPq.publicKey && stolenPq.possessionProven && sha256Hex(stolenPq.publicKey) === stolen.mlDsa87PublicKeySha256
    ? `sha256 ${short(stolen.mlDsa87PublicKeySha256)}`
    : { fail: "the key on chain is missing or not the one recorded" },
);
await enrollment("its key registration", stolen.registerTx);

const signBytesVersion = await resolveSignBytesVersion({
  rest: NETWORK.rest,
  fetch: timedFetch,
  chainId: NETWORK.chainId,
});
const sink = addressFromBytes(new Uint8Array(20)).bech32; // nobody's: the all-zero address
async function thiefSend(mode: "classicalOnly" | "hybrid") {
  const acct = await accountInfo(stolen.address);
  const fee = 300_000n;
  const authInfoBytes = AuthInfo.encode(
    AuthInfo.fromPartial({
      signerInfos: [
        SignerInfo.fromPartial({
          publicKey: {
            typeUrl: "/cosmos.evm.crypto.v1.ethsecp256k1.PubKey",
            value: Uint8Array.from([10, thief.publicKey.length, ...thief.publicKey]),
          },
          modeInfo: { single: { mode: SignMode.SIGN_MODE_DIRECT } },
          sequence: acct.sequence,
        }),
      ],
      fee: Fee.fromPartial({ amount: [{ denom: "uqor", amount: fee.toString() }], gasLimit: 400_000n }),
    }),
  ).finish();
  const amount = before.qor > fee + 1n ? before.qor - fee - 1n : 1n;
  const { txBytes } = signHybrid({
    chainId: NETWORK.chainId,
    accountNumber: acct.accountNumber,
    bodyBytes: encodeBody([msgSend(stolen.address, sink, DENOMS.QOR.denom, amount)], "pnpm verify: stolen key"),
    authInfoBytes,
    classicalKey: thief,
    // "hybrid": the thief adds an ML-DSA-87 signature from a key of their own.
    pqKey: pqKeyFromSeed(randomBytes(32)),
    mode,
    signBytesVersion,
  });
  return broadcastTx({ rest: NETWORK.rest, txBytes });
}
await check("sending its QOR with the classical key alone is refused before any block", async () => {
  const r = await thiefSend("classicalOnly");
  return r.code !== 0 ? pqRefusal(r.log) : { fail: `accepted into the mempool as ${r.txhash}` };
});
await check("with the classical key and a forged ML-DSA-87 signature, refused before any block", async () => {
  const r = await thiefSend("hybrid");
  return r.code !== 0 ? pqRefusal(r.log) : { fail: `accepted into the mempool as ${r.txhash}` };
});
await check("an EVM transfer signed with the classical key is refused", async () => {
  const wallet = createWalletClient({
    account: privateKeyToAccount(stolen.classicalPrivateKey),
    transport: http(NETWORK.evmRpc),
  });
  try {
    const h = await wallet.sendTransaction({
      chain: null,
      to: "0x000000000000000000000000000000000000dEaD",
      value: 1n,
      gas: 21_000n,
      // Well above the chain's minimum, so a refusal cannot be about the fee.
      maxFeePerGas: parseGwei("500"),
      maxPriorityFeePerGas: parseGwei("200"),
    });
    return { fail: `the EVM lane took it: ${h}` };
  } catch (e) {
    return pqRefusal(reason(e));
  }
});
await check("acting in its name on MizuhikiRegistry with a forged signature is refused by the contract", async () => {
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 300);
  const data = encodeFunctionData({
    abi: mizuhikiRegistryAbi,
    functionName: "setCard",
    args: [stolen.evm, keccak256("0x01"), deadline, `0x${randomBytes(4627).toString("hex")}`],
  });
  try {
    await pub.call({ to: CONTRACTS.registry, data });
    return { fail: "the contract accepted it" };
  } catch (e) {
    const raw = revertData(e);
    if (!raw) return { fail: `reverted without the contract's reason: ${reason(e)}` };
    const err = decodeErrorResult({ abi: mizuhikiRegistryAbi, data: raw });
    return err.errorName === "BadSignature" ? "reverted: BadSignature" : { fail: `reverted with ${err.errorName}` };
  }
});
await new Promise((r) => setTimeout(r, 4000));
const after = await balances();
await check("its balances did not change", () =>
  after.qor === before.qor && after.fusd === before.fusd
    ? `${after.qor} uqor, ${after.fusd} fUSD units, as before`
    : { fail: `QOR ${before.qor} -> ${after.qor}, fUSD ${before.fusd} -> ${after.fusd}` },
);

// ---- summary --------------------------------------------------------------------------------------------------------

const n = (m: Mark) => results.filter((r) => r.mark === m).length;
console.log(`\n${n("PASS")} passed, ${n("FAIL")} failed${n("SKIP") ? `, ${n("SKIP")} skipped` : ""}`);
for (const r of results.filter((x) => x.mark === "FAIL")) console.log(`  FAIL  ${r.what}: ${r.detail}`);
process.exit(n("FAIL") > 0 ? 1 : 0);
