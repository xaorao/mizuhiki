/**
 * Anyone can check that the contracts on QoreChain are this repository's code: build them here with Foundry, read
 * each deployed contract's code from both public QoreChain nodes at one block, and compare byte for byte.
 *
 *   pnpm --filter @mizuhiki/testnet verify:contracts      (needs Foundry: https://getfoundry.sh)
 *
 * Exits 1 on any difference. Nothing is signed or sent.
 */
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { keccak256, type Address, type Hex } from "viem";
import { CONTRACTS, snapshot } from "@mizuhiki/chain";

const root = new URL("../../../contracts/", import.meta.url);
execSync("forge build", { cwd: root, stdio: ["ignore", "ignore", "inherit"] });
const built = (name: string): Hex =>
  (
    JSON.parse(readFileSync(new URL(`out/${name}.sol/${name}.json`, root), "utf8")) as {
      deployedBytecode: { object: Hex };
    }
  ).deployedBytecode.object;

const snap = await snapshot({ oneNode: "never" });
console.log(`QoreChain testnet, block ${snap.height}, read on both nodes (${snap.check.nodes} answered identically)`);
let ok = true;
for (const [name, address, recorded] of [
  ["MizuhikiRegistry", CONTRACTS.registry, CONTRACTS.runtimeCodeHash.registry],
  ["CapsuleVault", CONTRACTS.vault, CONTRACTS.runtimeCodeHash.vault],
  ["AnchorBook", CONTRACTS.anchorBook, CONTRACTS.runtimeCodeHash.anchorBook],
] as [string, Address, Hex][]) {
  const onChain = await snap.code(address);
  const mine = built(name);
  const same = onChain.toLowerCase() === mine.toLowerCase();
  const asRecorded = keccak256(onChain) === recorded;
  ok &&= same && asRecorded;
  console.log(
    `${same && asRecorded ? "PASS" : "FAIL"}  ${name} ${address}: ${(onChain.length - 2) / 2} bytes, keccak256 ${keccak256(onChain)}` +
      (same ? ", equal to this build" : ", DIFFERENT from this build") +
      (asRecorded ? "" : ", not the hash in the deployment record"),
  );
}
process.exit(ok ? 0 : 1);
