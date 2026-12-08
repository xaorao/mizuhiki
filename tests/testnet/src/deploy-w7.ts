/**
 * Deploy the two contracts of Win plan 2 (ARCHITECTURE 8s): ShopEscrow (W7.4) and RecoveryVault (W7.5), from the dev
 * wallet, beside the current release. Each contract's code is checked on both QoreChain nodes byte for byte against
 * this repository's build, and both copies of the deployment record gain `shopEscrow` and `recoveryVault` with their
 * transactions and code hashes. The three existing contracts are untouched.
 *
 *   pnpm --filter @mizuhiki/testnet deploy:w7 [--replace]
 */
import { execSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { keccak256, type Abi, type Address, type Hex } from "viem";
// Straight from the source files, not the package index: the index loads the deployment record this script writes.
import { publicClient, walletFor } from "../../../packages/chain/src/evm.js";
import { closeWindow, openWindow, readWindow } from "../../../packages/chain/src/window.js";
import { snapshot } from "../../../packages/chain/src/nodes.js";
import { DENOMS } from "../../../packages/chain/src/config.js";
import { deriveAccount } from "@mizuhiki/core";
import {
  recoveryVaultAbi,
  recoveryVaultBytecode,
  recoveryVaultRuntime,
  shopEscrowAbi,
  shopEscrowBytecode,
  shopEscrowRuntime,
} from "../../../packages/chain/src/bytecode-bundle.js";
import { devPhrase } from "./devphrase";

const FILES = ["../../contracts/deployments/testnet.json", "../../packages/chain/src/deployment.testnet.json"];
const replace = process.argv.includes("--replace");
type Rec = Record<string, unknown> & { version?: number; shopEscrow?: string; deployedAt: Record<string, string> };
const current = JSON.parse(readFileSync(FILES[0]!, "utf8")) as Rec;
if (current.version !== 2) throw new Error("deploy the current release first (deploy:v2)");
if (current.shopEscrow && !replace)
  throw new Error("ShopEscrow and RecoveryVault are recorded already; pass --replace");

// The stable token the escrow holds besides QOR: fUSD's ERC-20, read from the bank denom (erc20:<address>).
const stable = DENOMS.fUSD.denom.slice("erc20:".length) as Address;
if (!/^0x[0-9a-fA-F]{40}$/.test(stable)) throw new Error(`fUSD's denom does not name an ERC-20: ${DENOMS.fUSD.denom}`);

const k = deriveAccount(devPhrase());
const dev = { ...k, address: k.address.bech32, evm: k.address.hex as Address };

// The code sent must be today's build of contracts/src (see deploy-v2.ts for why).
execSync("forge build", {
  cwd: new URL("../../../contracts/", import.meta.url),
  stdio: ["ignore", "ignore", "inherit"],
});
const fresh = (name: string) =>
  JSON.parse(readFileSync(new URL(`../../../contracts/out/${name}.sol/${name}.json`, import.meta.url), "utf8")) as {
    abi: unknown;
    bytecode: { object: Hex };
    deployedBytecode: { object: Hex; immutableReferences?: Record<string, { start: number; length: number }[]> };
  };
for (const [name, abi, creation, runtime] of [
  ["ShopEscrow", shopEscrowAbi, shopEscrowBytecode, shopEscrowRuntime],
  ["RecoveryVault", recoveryVaultAbi, recoveryVaultBytecode, recoveryVaultRuntime],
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
await openWindow(dev, { minutes: 20, maxTxs: 2, maxValueUqor: 320_000_000n, targets: [] });
const wallet = walletFor(dev);

async function deploy(name: string, abi: Abi, bytecode: Hex, runtime: Hex, args: readonly unknown[]) {
  const hash = await wallet.deployContract({ abi, bytecode, args } as never);
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (r.status !== "success" || !r.contractAddress) throw new Error(`${name} deploy failed: ${hash}`);
  const address = r.contractAddress.toLowerCase() as Address;
  // The code as both nodes hold it, at one block: it must equal the build byte for byte (immutables included: the
  // escrow's stable token is written into its runtime code, so its expected code is read with that value set).
  let code: Hex = "0x";
  for (let i = 0; i < 30 && code === "0x"; i++) {
    const snap = await snapshot({ oneNode: "never" });
    if (snap.height >= r.blockNumber) code = await snap.code(address);
    if (code === "0x") await new Promise((res) => setTimeout(res, 1500));
  }
  if (!sameCode(name, code, runtime))
    throw new Error(`${name} at ${address}: the code on QoreChain differs from this build`);
  const codeHash = keccak256(code);
  console.log(`${name} ${address} tx ${hash} block ${r.blockNumber} gas ${r.gasUsed}`);
  console.log(`  code on both nodes equals the build, byte for byte: keccak256 ${codeHash}`);
  return { address, hash, block: r.blockNumber, codeHash };
}

/**
 * The deployed code equals the build's runtime code everywhere except where Solidity writes an immutable at
 * construction: the compiler lists those places (`immutableReferences`, byte offsets) and the build holds zeros there.
 * Each such place must hold exactly the stable token's address, left-padded to 32 bytes, and nothing else may differ.
 */
function sameCode(name: string, onChain: Hex, built: Hex): boolean {
  if (onChain.length !== built.length) return false;
  const refs = fresh(name).deployedBytecode.immutableReferences ?? {};
  const want = stable.toLowerCase().slice(2).padStart(64, "0");
  let a = onChain.toLowerCase().slice(2);
  for (const list of Object.values(refs))
    for (const { start, length } of list) {
      const at = start * 2;
      if (length !== 32 || a.slice(at, at + 64) !== want) return false;
      a = a.slice(0, at) + "0".repeat(64) + a.slice(at + 64);
    }
  return a === built.toLowerCase().slice(2);
}

const escrow = await deploy("ShopEscrow", shopEscrowAbi, shopEscrowBytecode, shopEscrowRuntime, [stable]);
const recovery = await deploy("RecoveryVault", recoveryVaultAbi, recoveryVaultBytecode, recoveryVaultRuntime, []);
const left = await readWindow(dev.address);
if (left.found && left.live) await closeWindow(dev);

const next = {
  ...current,
  shopEscrow: escrow.address,
  recoveryVault: recovery.address,
  stableToken: stable.toLowerCase(),
  deployedAt: {
    ...current.deployedAt,
    w7Block: escrow.block.toString(),
    shopEscrowTx: escrow.hash,
    recoveryVaultTx: recovery.hash,
  },
  runtimeCodeHash: {
    ...(current.runtimeCodeHash as Record<string, string>),
    shopEscrow: escrow.codeHash,
    recoveryVault: recovery.codeHash,
  },
};
for (const f of FILES) writeFileSync(f, JSON.stringify(next, null, 2) + "\n");
console.log("updated", FILES.join(" and "));
