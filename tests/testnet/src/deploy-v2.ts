/**
 * Deploy the current release of all three contracts (a deadline in every signed action) to testnet from the dev
 * wallet, check each one's code on both QoreChain nodes byte for byte against this repository's build, and write the
 * deployment record (both copies). The first release stays in the record as `v1`, for reading its proof anchors and
 * notes; `--replace` deploys again over a current release nobody has used yet (a candidate fixed after review).
 *
 * `v1.until` is the last block whose v1 notes count. The deploy sets it provisionally; `--cutover`, run at the moment
 * the live backend stops relaying to v1 (and before the new web app goes out), moves it to the latest block.
 *
 *   pnpm --filter @mizuhiki/testnet deploy:v2 [--replace | --cutover]
 */
import { execSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { keccak256, type Abi, type Address, type Hex } from "viem";
// Straight from the source files, not the package index: the index loads the deployment record this script writes.
import { publicClient, walletFor } from "../../../packages/chain/src/evm.js";
import { closeWindow, openWindow, readWindow } from "../../../packages/chain/src/window.js";
import { snapshot } from "../../../packages/chain/src/nodes.js";
import { deriveAccount } from "@mizuhiki/core";
import {
  anchorBookAbi,
  anchorBookBytecode,
  anchorBookRuntime,
  capsuleVaultAbi,
  capsuleVaultBytecode,
  capsuleVaultRuntime,
  mizuhikiRegistryAbi,
  mizuhikiRegistryBytecode,
  mizuhikiRegistryRuntime,
} from "../../../packages/chain/src/bytecode-bundle.js";
import { devPhrase } from "./devphrase";

const FILES = ["../../contracts/deployments/testnet.json", "../../packages/chain/src/deployment.testnet.json"];
const replace = process.argv.includes("--replace");
const cutover = process.argv.includes("--cutover");
type Rec = Record<string, unknown>;
const current = JSON.parse(readFileSync(FILES[0]!, "utf8")) as Rec & {
  version?: number;
  registry: string;
  vault: string;
  anchorBook: string;
  legacyRegistry?: string;
  deployedAt: Record<string, string>;
  v1?: Rec;
  firstRegistry?: Rec;
};
if (cutover) {
  if (current.version !== 2 || !current.v1) throw new Error("--cutover needs a current release in the record");
  const until = (await snapshot({ oneNode: "never" })).height;
  const next = { ...current, v1: { ...current.v1, until: until.toString() } };
  for (const f of FILES) writeFileSync(f, JSON.stringify(next, null, 2) + "\n");
  console.log(`v1 notes count up to block ${until}; updated ${FILES.join(" and ")}`);
  process.exit(0);
}
if (current.version === 2 && !replace) throw new Error("a current release is recorded already; pass --replace");
if (current.version !== 2 && replace) throw new Error("--replace is only for a current release");

const k = deriveAccount(devPhrase());
const dev = { ...k, address: k.address.bech32, evm: k.address.hex as Address };

// The code this script sends must be today's build of contracts/src: rebuild, and refuse if the generated files the
// app and this script use (packages/chain/src/abi.ts, bytecode.ts) differ from it in any byte (security review,
// 2026-11-30: a stale bytecode.ts would have shipped a vault without its newest check, and the code check below
// compares against the same file, so it would not have noticed).
execSync("forge build", {
  cwd: new URL("../../../contracts/", import.meta.url),
  stdio: ["ignore", "ignore", "inherit"],
});
const fresh = (name: string) =>
  JSON.parse(readFileSync(new URL(`../../../contracts/out/${name}.sol/${name}.json`, import.meta.url), "utf8")) as {
    abi: unknown;
    bytecode: { object: Hex };
    deployedBytecode: { object: Hex };
  };
for (const [name, abi, creation, runtime] of [
  ["MizuhikiRegistry", mizuhikiRegistryAbi, mizuhikiRegistryBytecode, mizuhikiRegistryRuntime],
  ["CapsuleVault", capsuleVaultAbi, capsuleVaultBytecode, capsuleVaultRuntime],
  ["AnchorBook", anchorBookAbi, anchorBookBytecode, anchorBookRuntime],
] as const) {
  const f = fresh(name);
  if (
    f.bytecode.object !== creation ||
    f.deployedBytecode.object !== runtime ||
    JSON.stringify(f.abi) !== JSON.stringify(abi)
  )
    throw new Error(`${name}: packages/chain/src is not today's build. Run node tools/gen-abi.mjs and try again.`);
}
console.log("generated ABIs and bytecode equal today's build of contracts/src");
const pub = publicClient();
const w0 = await readWindow(dev.address);
if (w0.found && w0.live) await closeWindow(dev);
// Contract creation needs an unscoped window (a scoped one refuses creation: spec section 10, test 4).
await openWindow(dev, { minutes: 20, maxTxs: 3, maxValueUqor: 480_000_000n, targets: [] });
const wallet = walletFor(dev);

async function deploy(name: string, abi: Abi, bytecode: Hex, runtime: Hex) {
  const hash = await wallet.deployContract({ abi, bytecode, args: [] });
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (r.status !== "success" || !r.contractAddress) throw new Error(`${name} deploy failed: ${hash}`);
  const address = r.contractAddress.toLowerCase() as Address;
  // The code as both nodes hold it, at one block: it must equal the build byte for byte.
  let code: Hex = "0x";
  for (let i = 0; i < 30 && code === "0x"; i++) {
    const snap = await snapshot({ oneNode: "never" });
    if (snap.height >= r.blockNumber) code = await snap.code(address);
    if (code === "0x") await new Promise((res) => setTimeout(res, 1500));
  }
  if (code.toLowerCase() !== runtime.toLowerCase())
    throw new Error(`${name} at ${address}: the code on QoreChain differs from this build`);
  const codeHash = keccak256(code);
  console.log(`${name} ${address} tx ${hash} block ${r.blockNumber} gas ${r.gasUsed}`);
  console.log(`  code on both nodes equals the build, byte for byte: keccak256 ${codeHash}`);
  return { address, hash, block: r.blockNumber, codeHash };
}

const registry = await deploy(
  "MizuhikiRegistry",
  mizuhikiRegistryAbi,
  mizuhikiRegistryBytecode,
  mizuhikiRegistryRuntime,
);
const vault = await deploy("CapsuleVault", capsuleVaultAbi, capsuleVaultBytecode, capsuleVaultRuntime);
const anchorBook = await deploy("AnchorBook", anchorBookAbi, anchorBookBytecode, anchorBookRuntime);
const left = await readWindow(dev.address);
if (left.found && left.live) await closeWindow(dev);

const v1 =
  current.version === 2
    ? { ...current.v1, until: (registry.block - 1n).toString() }
    : {
        registry: current.registry,
        vault: current.vault,
        anchorBook: current.anchorBook,
        until: (registry.block - 1n).toString(),
        deployedAt: {
          block: current.deployedAt.block,
          registryTx: current.deployedAt.registryTx,
          vaultTx: current.deployedAt.vaultTx,
          anchorBookTx: current.deployedAt.anchorBookTx,
        },
      };
const firstRegistry =
  current.version === 2
    ? current.firstRegistry
    : { address: current.legacyRegistry, tx: current.deployedAt.legacyRegistryTx };

const next = {
  network: "qorechain-diana",
  evmChainId: 9800,
  version: 2,
  registry: registry.address,
  vault: vault.address,
  anchorBook: anchorBook.address,
  deployedAt: {
    block: registry.block.toString(),
    registryTx: registry.hash,
    vaultTx: vault.hash,
    anchorBookTx: anchorBook.hash,
  },
  runtimeCodeHash: { registry: registry.codeHash, vault: vault.codeHash, anchorBook: anchorBook.codeHash },
  compiler: "solc 0.8.28, via-IR, optimizer 200 runs, EVM cancun (contracts/foundry.toml)",
  deployer: dev.evm,
  v1,
  firstRegistry,
};
for (const f of FILES) writeFileSync(f, JSON.stringify(next, null, 2) + "\n");
console.log("updated", FILES.join(" and "));
