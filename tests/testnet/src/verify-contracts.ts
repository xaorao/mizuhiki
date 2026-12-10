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
interface Built {
  object: Hex;
  /** Values written into the code at deploy time (Solidity `immutable`): byte ranges, by variable. */
  immutableReferences?: Record<string, { start: number; length: number }[]>;
}
const built = (name: string): Built =>
  (
    JSON.parse(readFileSync(new URL(`out/${name}.sol/${name}.json`, root), "utf8")) as {
      deployedBytecode: Built;
    }
  ).deployedBytecode;

/**
 * The code with its deploy-time values blanked, and those values as deployed. ShopEscrow writes the stable token's
 * address into its code when it is deployed; everything else must equal this build byte for byte.
 */
function split(code: Hex, refs: Built["immutableReferences"]): { masked: string; values: string[] } {
  const bytes = code.slice(2).split("");
  const values: string[] = [];
  for (const ranges of Object.values(refs ?? {}))
    for (const { start, length } of ranges) {
      values.push(code.slice(2 + start * 2, 2 + (start + length) * 2));
      for (let i = start * 2; i < (start + length) * 2; i++) bytes[i] = "0";
    }
  return { masked: bytes.join("").toLowerCase(), values };
}

const snap = await snapshot({ oneNode: "never" });
console.log(`QoreChain testnet, block ${snap.height}, read on both nodes (${snap.check.nodes} answered identically)`);
let ok = true;
for (const [name, address, recorded] of [
  ["MizuhikiRegistry", CONTRACTS.registry, CONTRACTS.runtimeCodeHash.registry],
  ["CapsuleVault", CONTRACTS.vault, CONTRACTS.runtimeCodeHash.vault],
  ["AnchorBook", CONTRACTS.anchorBook, CONTRACTS.runtimeCodeHash.anchorBook],
  ["ShopEscrow", CONTRACTS.shopEscrow, CONTRACTS.runtimeCodeHash.shopEscrow],
  ["RecoveryVault", CONTRACTS.recoveryVault, CONTRACTS.runtimeCodeHash.recoveryVault],
  ["EscrowDepositAddresses", CONTRACTS.escrowAddresses, CONTRACTS.runtimeCodeHash.escrowAddresses],
] as [string, Address, Hex][]) {
  const onChain = await snap.code(address);
  const mine = built(name);
  const a = split(onChain, mine.immutableReferences);
  const b = split(mine.object, mine.immutableReferences);
  // ShopEscrow's one deploy-time value is the stable token it holds: it must be the one this app uses.
  // EscrowDepositAddresses' one deploy-time value is the escrow it pays into: it must be this app's ShopEscrow.
  const valuesOk =
    name === "ShopEscrow"
      ? a.values.every((v) => v.toLowerCase().endsWith(CONTRACTS.stableToken.slice(2).toLowerCase()))
      : name === "EscrowDepositAddresses"
        ? a.values.length > 0 &&
          a.values.every((v) => v.toLowerCase().endsWith(CONTRACTS.shopEscrow.slice(2).toLowerCase()))
        : true;
  const same = a.masked.length > 0 && a.masked === b.masked && valuesOk;
  const asRecorded = keccak256(onChain) === recorded;
  ok &&= same && asRecorded;
  console.log(
    `${same && asRecorded ? "PASS" : "FAIL"}  ${name} ${address}: ${(onChain.length - 2) / 2} bytes, keccak256 ${keccak256(onChain)}` +
      (same ? ", equal to this build" : ", DIFFERENT from this build") +
      (asRecorded ? "" : ", not the hash in the deployment record"),
  );
}
process.exit(ok ? 0 : 1);
