/**
 * A local Anvil chain with our three contracts deployed, for the tests that compare rebuilt events with real logs.
 *
 * The local EVM has no ML-DSA precompiles, so two stand-ins are placed at the addresses PqAuth calls, as the Foundry
 * suite does (contracts/test/PqStandIn.sol): `pqcKeyStatus(address)` answers a registered, proven ML-DSA-87 key of the
 * right size for every account, and `pqcVerify(...)` answers true. They are hand-assembled so the harness needs no build
 * step. The probe `finalize` and `noteOutage` make (`pqcVerify` of three empty arguments) can be made silent, which is
 * how an outage of the post-quantum precompiles looks to the contract: success with no data.
 *
 * Blocks are mined by hand, one `mine()` per block, with the block's timestamp chosen by the caller, so a test decides
 * exactly which calls share a block and what time each block has.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import {
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  encodeFunctionData,
  getAddress,
  http,
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { foundry } from "viem/chains";
import { anchorBookAbi, capsuleVaultAbi, mizuhikiRegistryAbi } from "../../src/abi";
import { anchorBookBytecode, capsuleVaultBytecode, mizuhikiRegistryBytecode } from "../../src/bytecode";
import type { ContractEvent, ContractSet } from "../../src/xvmEvents";

/** The clock the chain starts at (the Foundry suite's: 2026-11-30 00:00 UTC). */
export const T0 = 1_796_083_200n;

/**
 * pqcKeyStatus(address) -> (true, 1, 2,592 zero bytes, true), abi-encoded: five MSTOREs, then RETURN of 2,752 bytes.
 *   PUSH1 1;PUSH0;MSTORE  PUSH1 1;PUSH1 0x20;MSTORE  PUSH1 0x80;PUSH1 0x40;MSTORE  PUSH1 1;PUSH1 0x60;MSTORE
 *   PUSH2 0xa20;PUSH1 0x80;MSTORE  PUSH2 0xac0;PUSH0;RETURN
 */
const KEY_STATUS = ((): Hex => {
  const code = [
    [0x60, 0x01, 0x5f, 0x52],
    [0x60, 0x01, 0x60, 0x20, 0x52],
    [0x60, 0x80, 0x60, 0x40, 0x52],
    [0x60, 0x01, 0x60, 0x60, 0x52],
    [0x61, 0x0a, 0x20, 0x60, 0x80, 0x52],
    [0x61, 0x0a, 0xc0, 0x5f, 0xf3],
  ].flat();
  return `0x${code.map((b) => b.toString(16).padStart(2, "0")).join("")}`;
})();

/** pqcVerify(...) -> true: PUSH1 1;PUSH0;MSTORE;PUSH1 0x20;PUSH0;RETURN. */
const VERIFY_ANSWERING: Hex = "0x60015f5260205ff3";
/**
 * pqcVerify(...) answering true only to a real verification (calldata of 1,000 bytes or more) and success with no data
 * to the probe's three empty arguments: PUSH2 1000;CALLDATASIZE;LT;PUSH1 16;JUMPI; (answer true); JUMPDEST;PUSH0;PUSH0;RETURN.
 */
const VERIFY_SILENT_PROBE: Hex = "0x6103e8361060105760015f5260205ff35b5f5ff3";

const SIGNATURE: Hex = `0x${"ab".repeat(4627)}`;

export interface Anvil {
  url: string;
  client: PublicClient;
  deployment: ContractSet;
  /** Make the post-quantum precompile probe silent (an outage) or answering again. */
  setOutage(silent: boolean): Promise<void>;
  /** Mine one block at `timestamp` holding exactly `calls`, in this order. */
  mine(timestamp: bigint, calls: readonly Call[]): Promise<Mined>;
  /** The deadline a signature made for a block at `timestamp` carries. */
  deadline(timestamp: bigint): bigint;
  /** Why a mined call reverted, from Anvil's call tracer (for failure messages). */
  revertOf(hash: Hex): Promise<string>;
  stop(): Promise<void>;
}

export interface Call {
  to: Address;
  data: Hex;
}
export interface MinedCall {
  call: Call;
  hash: Hex;
  ok: boolean;
  /** The real logs of the call, decoded exactly as the indexer decodes them. */
  events: ContractEvent[];
}
export interface Mined {
  block: bigint;
  timestamp: bigint;
  calls: MinedCall[];
}

const abiOf = (d: ContractSet, a: Address): Abi => {
  const x = a.toLowerCase();
  return x === d.registry.toLowerCase()
    ? mizuhikiRegistryAbi
    : x === d.vault.toLowerCase()
      ? capsuleVaultAbi
      : anchorBookAbi;
};

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() => {
        if (a && typeof a === "object") resolve(a.port);
        else reject(new Error("no port"));
      });
    });
  });
}

export async function startAnvil(): Promise<Anvil> {
  const port = await freePort();
  const url = `http://127.0.0.1:${String(port)}`;
  const child: ChildProcess = spawn(
    "anvil",
    [
      "--port",
      String(port),
      "--host",
      "127.0.0.1",
      "--order",
      "fifo",
      "--timestamp",
      T0.toString(),
      "--hardfork",
      "cancun",
      "--silent",
    ],
    { stdio: "ignore" },
  );
  let failed: Error | undefined;
  child.once("error", (e) => {
    failed = e;
  });
  const raw = async (method: string, params: unknown[] = []): Promise<unknown> => {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const body = (await res.json()) as { result?: unknown; error?: { message: string } };
    if (body.error) throw new Error(`${method}: ${body.error.message}`);
    return body.result;
  };
  for (let i = 0; ; i++) {
    if (failed) throw new Error(`anvil could not start (${failed.message}); install Foundry`);
    try {
      await raw("eth_chainId");
      break;
    } catch {
      if (i > 100) throw new Error("anvil did not answer");
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  const client = createPublicClient({ chain: foundry, transport: http(url) }) as PublicClient;
  const [dev] = (await raw("eth_accounts")) as Address[];
  if (!dev) throw new Error("anvil has no unlocked account");
  const wallet = createWalletClient({ account: dev, chain: foundry, transport: http(url) });

  await raw("anvil_setCode", ["0x0000000000000000000000000000000000000A02", KEY_STATUS]);
  await raw("anvil_setCode", ["0x0000000000000000000000000000000000000A01", VERIFY_ANSWERING]);

  const deploy = async (bytecode: string): Promise<Address> => {
    const hash = await wallet.sendTransaction({ data: bytecode as Hex, gas: 8_000_000n });
    const r = await client.waitForTransactionReceipt({ hash });
    if (!r.contractAddress) throw new Error("deployment failed");
    return getAddress(r.contractAddress);
  };
  const deployment: ContractSet = {
    registry: await deploy(mizuhikiRegistryBytecode),
    vault: await deploy(capsuleVaultBytecode),
    anchorBook: await deploy(anchorBookBytecode),
  };
  // From here on the test mines every block itself.
  await raw("evm_setAutomine", [false]);
  let nonce = BigInt((await raw("eth_getTransactionCount", [dev, "latest"])) as string);

  return {
    url,
    client,
    deployment,
    deadline: (ts) => ts + 600n,
    async setOutage(silent) {
      await raw("anvil_setCode", [
        "0x0000000000000000000000000000000000000A01",
        silent ? VERIFY_SILENT_PROBE : VERIFY_ANSWERING,
      ]);
    },
    async mine(timestamp, calls) {
      const hashes: Hex[] = [];
      for (const c of calls) {
        hashes.push(
          (await raw("eth_sendTransaction", [
            {
              from: dev,
              to: c.to,
              data: c.data,
              gas: `0x${(5_000_000).toString(16)}`,
              nonce: `0x${(nonce++).toString(16)}`,
            },
          ])) as Hex,
        );
      }
      await raw("evm_setNextBlockTimestamp", [Number(timestamp)]);
      await raw("evm_mine");
      const block = await client.getBlock();
      if (block.timestamp !== timestamp)
        throw new Error(`block time ${block.timestamp.toString()}, wanted ${timestamp.toString()}`);
      const mined: MinedCall[] = [];
      for (const [i, c] of calls.entries()) {
        const hash = hashes[i];
        if (!hash) throw new Error("no hash");
        const r = await client.getTransactionReceipt({ hash });
        if (r.blockNumber !== block.number) throw new Error("a call was not mined in this block");
        const events: ContractEvent[] = [];
        for (const log of r.logs) {
          const d = decodeEventLog({
            abi: abiOf(deployment, log.address),
            data: log.data,
            topics: log.topics,
          }) as unknown as {
            eventName: string;
            args: Record<string, unknown>;
          };
          events.push({
            address: getAddress(log.address),
            eventName: d.eventName,
            args: d.args,
            transactionHash: hash,
            logIndex: log.logIndex,
            blockNumber: block.number,
            lane: "evm",
          });
        }
        mined.push({ call: c, hash, ok: r.status === "success", events });
      }
      return { block: block.number, timestamp, calls: mined };
    },
    async revertOf(hash) {
      const t = (await raw("debug_traceTransaction", [hash, { tracer: "callTracer" }])) as {
        revertReason?: string;
        error?: string;
        output?: string;
      };
      return `${t.error ?? ""} ${t.revertReason ?? ""} ${t.output ?? ""}`.trim();
    },
    async stop() {
      child.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 50));
    },
  };
}

/** Calldata builders for every write function, so a test reads as the calls it makes. */
const encode = (abi: Abi, functionName: string, args: unknown[]): Hex =>
  encodeFunctionData({ abi, functionName, args });
const REGISTRY: Abi = mizuhikiRegistryAbi;
const VAULT: Abi = capsuleVaultAbi;
const BOOK: Abi = anchorBookAbi;
export const call = {
  registry: (d: ContractSet, functionName: string, args: unknown[]): Call => ({
    to: d.registry,
    data: encode(REGISTRY, functionName, args),
  }),
  vault: (d: ContractSet, functionName: string, args: unknown[]): Call => ({
    to: d.vault,
    data: encode(VAULT, functionName, args),
  }),
  anchorBook: (d: ContractSet, functionName: string, args: unknown[]): Call => ({
    to: d.anchorBook,
    data: encode(BOOK, functionName, args),
  }),
};
export { SIGNATURE };
