/**
 * Deploy EscrowDepositAddresses (ARCHITECTURE 8s, W8.1) next to the recorded ShopEscrow, check its code on both nodes
 * against today's build (its one deploy-time value is the escrow's address), and record it in the deployment files.
 *
 *   pnpm --filter @mizuhiki/testnet deploy:w8 [--replace]     (testnet only)
 */
import { readFileSync, writeFileSync } from "node:fs";
import { keccak256, type Address, type Hex } from "viem";
import { publicClient, walletFor } from "../../../packages/chain/src/evm.js";
import { closeWindow, openWindow, readWindow } from "../../../packages/chain/src/window.js";
import { snapshot } from "../../../packages/chain/src/nodes.js";
import { NETWORK } from "../../../packages/chain/src/config.js";
import { deriveAccount } from "@mizuhiki/core";
import {
  escrowDepositAddressesAbi,
  escrowDepositAddressesBytecode,
  escrowDepositAddressesRuntime,
} from "../../../packages/chain/src/bytecode-bundle.js";
import { devPhrase } from "./devphrase";

const chainId: string = NETWORK.chainId;
if (chainId !== "qorechain-diana") throw new Error("testnet only");
const FILES = ["../../contracts/deployments/testnet.json", "../../packages/chain/src/deployment.testnet.json"];
type Rec = Record<string, unknown> & {
  shopEscrow?: string;
  escrowAddresses?: string;
  deployedAt: Record<string, string>;
};
const current = JSON.parse(readFileSync(FILES[0]!, "utf8")) as Rec;
if (!current.shopEscrow) throw new Error("deploy ShopEscrow first (deploy:w7)");
if (current.escrowAddresses && !process.argv.includes("--replace"))
  throw new Error("EscrowDepositAddresses is recorded already; pass --replace");
const escrow = current.shopEscrow as Address;

const built = JSON.parse(
  readFileSync(
    new URL("../../../contracts/out/EscrowDepositAddresses.sol/EscrowDepositAddresses.json", import.meta.url),
    "utf8",
  ),
) as {
  bytecode: { object: Hex };
  deployedBytecode: { object: Hex; immutableReferences?: Record<string, { start: number; length: number }[]> };
};
if (
  built.bytecode.object !== escrowDepositAddressesBytecode ||
  built.deployedBytecode.object !== escrowDepositAddressesRuntime
)
  throw new Error("packages/chain/src is not today's build. Run node tools/gen-abi.mjs and try again.");

const k = deriveAccount(devPhrase());
const dev = { address: k.address.bech32, classical: k.classical, pq: k.pq, evm: k.address.hex as Address };
const pub = publicClient();
const w0 = await readWindow(dev.address);
if (w0.found && w0.live) await closeWindow(dev);
await openWindow(dev, { minutes: 20, maxTxs: 1, maxValueUqor: 50_000_000n, targets: [] });
const hash = await walletFor(dev).deployContract({
  abi: escrowDepositAddressesAbi,
  bytecode: escrowDepositAddressesBytecode,
  args: [escrow],
});
const r = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
const left = await readWindow(dev.address);
if (left.found && left.live) await closeWindow(dev);
if (r.status !== "success" || !r.contractAddress) throw new Error(`deploy failed: ${hash}`);
const address = r.contractAddress.toLowerCase() as Address;

// Both nodes, one block: the code equals the build except where the escrow's address is written in.
let code: Hex = "0x";
for (let i = 0; i < 30 && code === "0x"; i++) {
  const snap = await snapshot({ oneNode: "never" });
  if (snap.height >= r.blockNumber) code = await snap.code(address);
  if (code === "0x") await new Promise((res) => setTimeout(res, 1500));
}
let a = code.toLowerCase().slice(2);
const want = escrow.toLowerCase().slice(2).padStart(64, "0");
for (const list of Object.values(built.deployedBytecode.immutableReferences ?? {}))
  for (const { start, length } of list) {
    if (length !== 32 || a.slice(start * 2, start * 2 + 64) !== want)
      throw new Error("the escrow written into the code is not the recorded one");
    a = a.slice(0, start * 2) + "0".repeat(64) + a.slice(start * 2 + 64);
  }
if (a !== built.deployedBytecode.object.toLowerCase().slice(2))
  throw new Error("the code on QoreChain differs from this build");
// The contract names the recorded escrow.
const named = await pub.readContract({ address, abi: escrowDepositAddressesAbi, functionName: "escrow" });
if (named.toLowerCase() !== escrow.toLowerCase()) throw new Error("the contract names another escrow");
const codeHash = keccak256(code);
console.log(
  `EscrowDepositAddresses ${address} tx ${hash} block ${r.blockNumber}; code equals the build (keccak256 ${codeHash})`,
);

const next = {
  ...current,
  escrowAddresses: address,
  deployedAt: { ...current.deployedAt, escrowAddressesTx: hash, w8Block: r.blockNumber.toString() },
  runtimeCodeHash: { ...(current.runtimeCodeHash as Record<string, string>), escrowAddresses: codeHash },
};
for (const f of FILES) writeFileSync(f, JSON.stringify(next, null, 2) + "\n");
console.log("updated", FILES.join(" and "));
