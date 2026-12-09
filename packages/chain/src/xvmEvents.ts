/**
 * Contract events for writes that carry no logs (ARCHITECTURE 8s, W7.1).
 *
 * A call made inside a native transaction (`MsgCrossVMCall`) runs the contract, but its EVM logs are served nowhere:
 * `eth_getLogs` and the block's transaction list leave it out, and the native transaction's own events hold only
 * `crossvm_request` and `crossvm_response`. What is left is the transaction's body, which holds the exact calldata, and
 * the contract's state, which can be read at any past block. This module finds those transactions, and rebuilds the
 * events the contract emitted from the two, so every reader of our contracts sees one list whichever door a write took.
 *
 * Sources, and how far each is trusted:
 *  - The transactions are found by `tx_search` on BOTH public nodes' CometBFT RPC, page by page. The two answers must be
 *    identical (hash, height, position, committed bytes, result, events), the committed bytes must hash to the id, and a
 *    disagreement refuses (`NODES_DISAGREE`). One node alone answers only on the person's yes, as in nodes.ts.
 *  - A call counts only when its transaction succeeded (code 0), the message sits in the transaction body exactly where
 *    the chain's own `crossvm_request` event says (same index, signer and target), and its `crossvm_response` reads
 *    `executed`. A call the contract refuses fails the whole transaction, so "executed" means it ran to the end.
 *  - The calldata is decoded against the contract's own ABI. Every field the contract takes from its state or block
 *    (block.timestamp, whether a name became primary, whether a commitment was still live, which of Released and
 *    PqcOutage finalize recorded, a guardian's pending request...) is READ from the chain, never computed from nothing:
 *    state at height-1 for "before", state at height for "after", the block's own timestamp. All state reads are
 *    `eth_call` at a past block on the EVM endpoint (one endpoint: the EVM lane has no second public node).
 *
 * Several of our calls in one block: the state at height-1 is only the state before the FIRST of them. So a block's
 * calls are replayed in transaction order over a small shadow of exactly the entities the events depend on (commitment
 * times, each account's primary name, each capsule's status and requester), each call reading the shadow first and the
 * state at height-1 only where no earlier call in the block touched the entity, and updating the shadow as the contract
 * does. A call that finalize cannot tell apart by calldata (Released or PqcOutage) is told apart by what comes after it
 * in the same block and by the state at height. At the end of every block the shadow is checked against the state at
 * height, entity by entity; a difference refuses the whole block (`XVM_STATE_MISMATCH`) rather than return events that
 * may be wrong. EVM-lane writes in the same block as native ones are placed in true order (CometBFT position, found by
 * `ethereum_tx.ethereumTxHash`) and replayed through the same shadow, and their real logs are compared with what the
 * replay rebuilds from their calldata, which checks the model on every mixed block.
 *
 * Not covered, and said so: a cross-VM call to our contract made from inside another contract (nested, its message is
 * not a top-level MsgCrossVMCall of the transaction) is not found and is not rebuilt; a call queued with `async` has not
 * run when its transaction commits and is skipped; the contract address is searched in lower case and EIP-55 form only,
 * since the chain keeps the event's text exactly as the sender wrote it; native calls are rebuilt for the current
 * deployment's three contracts (older releases only have their EVM logs).
 */
import { TxBody, TxRaw } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import { CROSSVM_CALL_TYPE_URL, decodeCrossVmCall } from "./crossvmCodec";
import {
  decodeEventLog,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  getAddress,
  keccak256,
  sha256,
  stringToHex,
  toBytes,
  bytesToHex,
  type Abi,
  type Address,
  type Hex,
  type Log,
  type PublicClient,
} from "viem";
import { anchorBookAbi, capsuleVaultAbi, mizuhikiRegistryAbi } from "./abi";
import { ChainError } from "./errors";
import { CONTRACTS } from "./deployment";
import { publicClient } from "./evm";
import { oneNodeConsent } from "./hooks";
import { NODES, NODE_BUDGET, type ChainNode } from "./nodes";

// ---- public types -------------------------------------------------------------------------------------------------

/** One contract event, from a real EVM log or rebuilt from a native cross-VM call. */
export interface ContractEvent {
  address: Address;
  eventName: string;
  args: Record<string, unknown>;
  /** An EVM transaction hash (0x...) on the EVM lane; the native hash (64 upper-case hex, no 0x) on the native lane. */
  transactionHash: string;
  /** EVM: the log's index in the block. Native: message index * 1000 + position among that message's events. */
  logIndex: number;
  blockNumber: bigint;
  lane: "evm" | "native";
}

/** A call to one of our contracts that ran inside a native transaction. */
export interface NativeCall {
  to: Address;
  data: Hex;
  /** The block (native height == EVM block number). */
  height: bigint;
  /** The native transaction hash, 64 upper-case hex. */
  txHash: string;
  /** The message's index in the transaction body. */
  msgIndex: number;
}

/** The three contracts of one deployment. */
export interface ContractSet {
  registry: Address;
  vault: Address;
  anchorBook: Address;
}

/** What the rebuild reads from the chain. `evmStateReader` answers it from an EVM endpoint. */
export interface StateReader {
  /** `block.timestamp` of the block at `height`, in seconds. */
  timestamp(height: bigint): Promise<bigint>;
  /** A view function of `contract`, read at the state after block `height`. */
  view(contract: Address, abi: Abi, functionName: string, args: readonly unknown[], height: bigint): Promise<unknown>;
}

/** The parts of an EVM client the module uses (viem's `PublicClient` has all of them). */
export type EvmSource = Pick<
  PublicClient,
  "getLogs" | "getBlockNumber" | "getBlock" | "readContract" | "getTransaction"
>;

type Fetch = typeof globalThis.fetch;

/** Where the module reads from. Every field defaults to the live testnet; tests and tools replace them. */
export interface EventSources {
  evm?: EvmSource;
  nodes?: readonly ChainNode[];
  fetch?: Fetch;
  /** Our three contracts (default: this release's, `CONTRACTS`). */
  deployment?: ContractSet;
  /** What a lone node may do when its partner does not answer: ask the person (default) or refuse. */
  oneNode?: "ask" | "never";
  /** Pause between requests to one node, ms (default: what nodes.ts's budget allows). */
  paceMs?: number;
  /** Pause before the one retry of an unanswered request, ms. */
  retryMs?: number;
}

export interface ContractEventsOpts {
  contracts: Address[];
  fromBlock: bigint;
  toBlock: bigint;
  /** Keep only events of this name. */
  eventName?: string;
  /** Keep only events whose arguments equal these (addresses and hashes compare without regard to case). */
  args?: Record<string, unknown>;
  sources?: EventSources;
}

/** `detail` codes of the ChainErrors this module throws, besides nodes.ts's NODES_DISAGREE, ONE_NODE, STALE_NODE. */
export const XVM_DETAIL = {
  /** A rebuilt block does not match the chain's own state at that block. */
  STATE_MISMATCH: "XVM_STATE_MISMATCH",
  /** A call that ran could not be decoded or modelled. */
  CANNOT_REBUILD: "XVM_CANNOT_REBUILD",
  /** The range reaches past what both nodes and the EVM endpoint have. */
  AHEAD: "XVM_AHEAD_OF_NODES",
  /** A state read at a past block failed (pruned, or the endpoint is down). */
  STATE_READ: "XVM_STATE_READ",
} as const;

// ---- the cross-VM message -----------------------------------------------------------------------------------------

// The codec is written out in crossvmCodec.ts, so this module does not load the whole SDK.
const crossVmCodec = { decode: decodeCrossVmCall };

// ---- retries ----------------------------------------------------------------------------------------------------

/**
 * A read that the public EVM endpoint did not answer in time is asked again, twice, after a pause: a wide scan makes
 * many reads and one slow answer should not fail all of it (seen on testnet, 2026-12-09: a batch of four 5,000-block
 * log reads timed out once). Any other error, and a third failure, is the caller's.
 */
async function withRetry<T>(read: () => Promise<T>, pausesMs: readonly number[] = [1_500, 5_000]): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await read();
    } catch (e) {
      const slow = /timed? ?out|took too long|fetch failed|ECONNRESET|socket hang up/i.test(
        e instanceof Error ? e.message : String(e),
      );
      const pause = pausesMs[i];
      if (!slow || pause === undefined) throw e;
      await new Promise((r) => setTimeout(r, pause));
    }
  }
}

// ---- small helpers ------------------------------------------------------------------------------------------------

const ZERO32: Hex = `0x${"00".repeat(32)}`;
const ZERO_ADDRESS: Address = "0x0000000000000000000000000000000000000000";
const lower = (a: string): Address => a.toLowerCase() as Address;
const upperHash = (h: string): string => h.replace(/^0x/i, "").toUpperCase();
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const refuse = (detail: string, message: string): ChainError => new ChainError("REFUSED", message, { detail });
const nodesDisagree = (): ChainError =>
  refuse(
    "NODES_DISAGREE",
    "QoreChain's two public nodes give different answers about these transactions, so no events were read. Try again in a minute.",
  );
const nodesUnreachable = (): ChainError =>
  new ChainError("NETWORK", "Neither QoreChain node answered, so no events were read. Try again in a moment.", {
    detail: "NODES_UNREACHABLE",
  });
const oneNodeOnly = (missing: string): ChainError =>
  new ChainError(
    "NETWORK",
    `Only one of QoreChain's two public nodes answered (${missing} did not), so nothing could be checked against the other. No events were read.`,
    { detail: "ONE_NODE" },
  );

type Kind = "registry" | "vault" | "anchorBook";
const ABIS: Record<Kind, Abi> = {
  registry: mizuhikiRegistryAbi,
  vault: capsuleVaultAbi,
  anchorBook: anchorBookAbi,
};

/** Every contract this release or an older one deployed, by kind, for decoding real logs. */
function logKinds(): Map<Address, Kind> {
  return new Map<Address, Kind>([
    [lower(CONTRACTS.registry), "registry"],
    [lower(CONTRACTS.vault), "vault"],
    [lower(CONTRACTS.anchorBook), "anchorBook"],
    [lower(CONTRACTS.v1.registry), "registry"],
    [lower(CONTRACTS.v1.vault), "vault"],
    [lower(CONTRACTS.v1.anchorBook), "anchorBook"],
    [lower(CONTRACTS.firstRegistry), "registry"],
  ]);
}

const kindIn = (d: ContractSet, to: Address): Kind | undefined => {
  const a = lower(to);
  return a === lower(d.registry)
    ? "registry"
    : a === lower(d.vault)
      ? "vault"
      : a === lower(d.anchorBook)
        ? "anchorBook"
        : undefined;
};

// ---- events as the chain would have logged them -------------------------------------------------------------------

interface RebuiltEvent {
  eventName: string;
  args: Record<string, unknown>;
}

/**
 * An event as viem's `decodeEventLog` would give it for a real log: the arguments are encoded into topics and data
 * exactly as the EVM does, then decoded by the same function that decodes real logs, so types (bigint, number, checksummed
 * addresses) cannot differ from the real thing.
 */
function eventOf(kind: Kind, eventName: string, args: Record<string, unknown>): RebuiltEvent {
  const abi = ABIS[kind];
  const item = abi.find((x) => x.type === "event" && x.name === eventName);
  if (item?.type !== "event") throw new Error(`${eventName} is not an event of ${kind}`);
  const indexed: Record<string, unknown> = {};
  const data: unknown[] = [];
  for (const input of item.inputs) {
    const v = args[input.name ?? ""];
    if (v === undefined) throw new Error(`${eventName}: no value for ${input.name ?? "?"}`);
    if (input.indexed) indexed[input.name ?? ""] = v;
    else data.push(v);
  }
  const topics = encodeEventTopics({ abi, eventName, args: indexed });
  const encoded = encodeAbiParameters(
    item.inputs.filter((i) => !i.indexed),
    data as never,
  );
  const d = decodeEventLog({ abi, data: encoded, topics: topics as [Hex, ...Hex[]] });
  return { eventName, args: d.args as unknown as Record<string, unknown> };
}

const bytes32Text = (s: string): Hex => stringToHex(s, { size: 32 });
const nameHashOf = (name: string): Hex => keccak256(toBytes(name));

/** CapsuleVault.Status and Mode, as the contract declares them (checked against the chain by the shadow's after-check). */
const STATUS = { None: 0, Armed: 1, Requested: 2, Released: 3, Cancelled: 4 } as const;
const MODE = { AtTime: 0, AfterWait: 1, IfQuiet: 2 } as const;

/**
 * Every write function of the three contracts, and every event each can emit, in the order it emits them. A test keeps this
 * table equal to the contracts' ABIs: a new write function or event fails there until it is modelled here.
 */
export const REBUILD_TABLE: Record<Kind, Record<string, readonly string[]>> = {
  registry: {
    commit: ["Committed"],
    claimName: ["NameClaimed", "PrimaryNameSet"],
    releaseName: ["PrimaryNameSet", "NameReleased"],
    setPrimaryName: ["PrimaryNameSet"],
    setCard: ["CardSet"],
    register: ["CardSet", "NameClaimed", "PrimaryNameSet"],
    createRoom: ["RoomCreated", "RoomRole", "RoomEpoch"],
    rotateRoom: ["RoomEpoch"],
    setRole: ["RoomRole"],
    transferRoom: ["RoomRole", "RoomRole"],
    closeRoom: ["RoomClosed"],
    publish: ["Published"],
  },
  vault: {
    create: ["CapsuleCreated", "GuardiansSet"],
    setGuardians: ["GuardiansSet", "RequestRejected"],
    checkIn: ["CheckedIn"],
    reject: ["RequestRejected"],
    releaseNow: ["Released"],
    cancel: ["Cancelled"],
    request: ["ReleaseRequested"],
    finalize: ["Released", "PqcOutage"],
    noteOutage: ["PqcOutage"],
  },
  anchorBook: {
    anchor: ["Anchored"],
  },
};

// ---- state reads --------------------------------------------------------------------------------------------------

/** A StateReader over an EVM endpoint: `eth_getBlockByNumber` for the clock, `eth_call` at a block for state. */
export function evmStateReader(src: Pick<EvmSource, "getBlock" | "readContract"> = publicClient()): StateReader {
  return {
    timestamp: async (height) => (await src.getBlock({ blockNumber: height })).timestamp,
    view: (contract, abi, functionName, args, height): Promise<unknown> =>
      src.readContract({ address: contract, abi, functionName, args, blockNumber: height }),
  };
}

/** Constants and other reads shared by every block of one call to this module. */
interface Session {
  constants: Map<string, Promise<unknown>>;
}
const newSession = (): Session => ({ constants: new Map() });

interface CapView {
  status: number;
  mode: number;
  requestedBy: Address;
  waitSeconds: bigint;
  releasedAt: bigint;
}

/**
 * The entities one block's events depend on, as the block's own earlier calls left them. Reads fall through to the state
 * at height-1 only for an entity no earlier call in the block touched; `verifyAfter` compares what is left with the
 * state at height.
 */
class BlockState {
  readonly pre: bigint;
  private clock: Promise<bigint> | undefined;
  private readonly preReads = new Map<string, Promise<unknown>>();
  private readonly afterReads = new Map<string, Promise<unknown>>();
  /** Commitment time by commitment; 0 = none or consumed. */
  readonly commits = new Map<string, bigint>();
  /** Primary name hash by account. */
  readonly primaries = new Map<string, Hex>();
  readonly caps = new Map<string, { status: number; requestedBy: Address }>();
  /** Capsules this block's calls moved to Released: their releasedAt must be this block's time. */
  readonly releasedHere = new Set<string>();
  /** Contracts where this block's calls recorded a PQC outage: their pqcOutageAt must be this block's time. */
  readonly outageHere = new Set<Address>();

  constructor(
    readonly reader: StateReader,
    readonly height: bigint,
    readonly session: Session,
  ) {
    this.pre = height - 1n;
  }

  ts(): Promise<bigint> {
    this.clock ??= this.guard(`the time of block ${this.height.toString()}`, () => this.reader.timestamp(this.height));
    return this.clock;
  }

  private async guard<T>(what: string, f: () => Promise<T>): Promise<T> {
    try {
      return await f();
    } catch (e) {
      if (e instanceof ChainError) throw e;
      throw new ChainError("NETWORK", `Could not read ${what} from QoreChain. No events were rebuilt.`, {
        detail: `${XVM_DETAIL.STATE_READ}: ${errText(e)}`,
      });
    }
  }

  private read(
    cache: Map<string, Promise<unknown>>,
    at: bigint,
    contract: Address,
    abi: Abi,
    fn: string,
    args: readonly unknown[],
  ) {
    const key = `${contract}|${fn}|${args.map(String).join(",")}`;
    let p = cache.get(key);
    if (!p) {
      p = this.guard(`${fn} at block ${at.toString()}`, () => this.reader.view(contract, abi, fn, args, at));
      cache.set(key, p);
    }
    return p;
  }

  before(contract: Address, kind: Kind, fn: string, args: readonly unknown[]): Promise<unknown> {
    return this.read(this.preReads, this.pre, contract, ABIS[kind], fn, args);
  }
  after(contract: Address, kind: Kind, fn: string, args: readonly unknown[]): Promise<unknown> {
    return this.read(this.afterReads, this.height, contract, ABIS[kind], fn, args);
  }

  /** A constant of the contract (immutable, so read once per session). */
  constant(contract: Address, kind: Kind, fn: string): Promise<bigint> {
    const key = `${contract}|${fn}`;
    let p = this.session.constants.get(key);
    if (!p) {
      p = this.guard(fn, () => this.reader.view(contract, ABIS[kind], fn, [], this.height));
      this.session.constants.set(key, p);
    }
    return p as Promise<bigint>;
  }

  /** A read of an entity is kept in the shadow, so the block's end checks it too: what a call read must still be there. */
  async commitAt(contract: Address, commitment: Hex): Promise<bigint> {
    const key = `${contract}|${commitment}`;
    const known = this.commits.get(key);
    if (known !== undefined) return known;
    const was = (await this.before(contract, "registry", "commitTime", [commitment])) as bigint;
    this.commits.set(key, was);
    return was;
  }
  setCommit(contract: Address, commitment: Hex, at: bigint): void {
    this.commits.set(`${contract}|${commitment}`, at);
  }

  async primaryOf(contract: Address, owner: Address): Promise<Hex> {
    const key = `${contract}|${lower(owner)}`;
    const known = this.primaries.get(key);
    if (known !== undefined) return known;
    const was = (await this.before(contract, "registry", "primaryName", [owner])) as Hex;
    this.primaries.set(key, was);
    return was;
  }
  setPrimary(contract: Address, owner: Address, nameHash: Hex): void {
    this.primaries.set(`${contract}|${lower(owner)}`, nameHash);
  }

  async capOf(contract: Address, id: Hex): Promise<{ status: number; requestedBy: Address }> {
    const key = `${contract}|${id}`;
    const known = this.caps.get(key);
    if (known) return known;
    const c = await this.capAt(contract, id, "before");
    const was = { status: c.status, requestedBy: c.requestedBy };
    this.caps.set(key, was);
    return was;
  }
  /** A new capsule, or one whose request was cleared: status and requester are both set. */
  setCap(contract: Address, id: Hex, status: number, requestedBy: Address = ZERO_ADDRESS): void {
    this.caps.set(`${contract}|${id}`, { status, requestedBy: lower(requestedBy) });
  }
  /** A status change that leaves the requester as it was (release and cancel do not clear it). */
  async setStatus(contract: Address, id: Hex, status: number): Promise<void> {
    const was = await this.capOf(contract, id);
    this.caps.set(`${contract}|${id}`, { status, requestedBy: was.requestedBy });
  }
  async capAt(contract: Address, id: Hex, when: "before" | "after"): Promise<CapView> {
    const raw =
      when === "before"
        ? await this.before(contract, "vault", "capsule", [id])
        : await this.after(contract, "vault", "capsule", [id]);
    const r = raw as readonly [
      { status: number; mode: number; requestedBy: Address; waitSeconds: bigint; releasedAt: bigint },
      readonly Address[],
    ];
    const c = r[0];
    return {
      status: c.status,
      mode: c.mode,
      requestedBy: lower(c.requestedBy),
      waitSeconds: c.waitSeconds,
      releasedAt: c.releasedAt,
    };
  }
}

// ---- the per-function rebuild -------------------------------------------------------------------------------------

/** One executed call in a block, in transaction order. */
interface ReplayItem {
  lane: "native" | "evm";
  to: Address;
  data: Hex;
  txHash: string;
  /** For an EVM-lane call: the events its real logs gave, which the replay must reproduce exactly. */
  real?: readonly RebuiltEvent[];
}

interface Decoded {
  kind: Kind;
  contract: Address;
  functionName: string;
  args: readonly unknown[];
}

/** The capsule a decoded call acts on, for the calls that act on one (every one except create, checkIn, noteOutage). */
function capsuleIdOf(d: Decoded): Hex | undefined {
  if (d.kind !== "vault") return undefined;
  switch (d.functionName) {
    case "setGuardians":
    case "reject":
    case "releaseNow":
    case "cancel":
      return d.args[1] as Hex;
    case "request":
      return d.args[1] as Hex;
    case "finalize":
      return d.args[0] as Hex;
    default:
      return undefined;
  }
}

function decodeCall(item: ReplayItem, deployment: ContractSet): Decoded {
  const kind = kindIn(deployment, item.to);
  if (!kind)
    throw refuse(
      XVM_DETAIL.CANNOT_REBUILD,
      `${item.to} is not one of this deployment's contracts, so its call cannot be rebuilt.`,
    );
  let fn: { functionName: string; args?: readonly unknown[] | undefined };
  try {
    fn = decodeFunctionData({ abi: ABIS[kind], data: item.data });
  } catch {
    throw refuse(
      XVM_DETAIL.CANNOT_REBUILD,
      `A call that ran in transaction ${item.txHash} does not decode against the ${kind} contract, so its events cannot be rebuilt.`,
    );
  }
  return { kind, contract: lower(item.to), functionName: fn.functionName, args: fn.args ?? [] };
}

const isWrite = (kind: Kind, fn: string): boolean => {
  const f = ABIS[kind].find((x) => x.type === "function" && x.name === fn);
  return f?.type === "function" && f.stateMutability !== "view" && f.stateMutability !== "pure";
};

/**
 * What one call emitted, with the block's shadow read and updated as the contract reads and updates its own state.
 * `later` is the decoded calls after this one in the same block (needed only to tell what finalize did).
 */
async function rebuildOne(st: BlockState, d: Decoded, later: readonly Decoded[]): Promise<RebuiltEvent[]> {
  const { kind, contract, functionName: fn } = d;
  const a = d.args;
  if (!isWrite(kind, fn)) return []; // a view that ran: no state, no events
  const table = REBUILD_TABLE[kind][fn];
  if (!table)
    throw refuse(
      XVM_DETAIL.CANNOT_REBUILD,
      `${kind}.${fn} writes state but has no event table, so its events cannot be rebuilt.`,
    );
  const ev = (name: string, args: Record<string, unknown>): RebuiltEvent => eventOf(kind, name, args);

  if (kind === "anchorBook") {
    // anchor(by, contentHash, kind, deadline, sig)
    return [ev("Anchored", { contentHash: a[1], by: a[0], kind: a[2], at: await st.ts() })];
  }

  if (kind === "registry") {
    switch (fn) {
      case "commit": {
        // commit(commitment): a live commitment keeps its time and nothing is logged.
        const commitment = a[0] as Hex;
        const at = await st.commitAt(contract, commitment);
        const ts = await st.ts();
        const maxAge = await st.constant(contract, "registry", "MAX_COMMIT_AGE");
        if (at !== 0n && ts <= at + maxAge) return [];
        st.setCommit(contract, commitment, ts);
        return [ev("Committed", { commitment, at: ts })];
      }
      case "claimName": {
        // claimName(owner, name, makePrimary, secret, deadline, sig)
        const [owner, name, makePrimary, secret] = a as [Address, string, boolean, Hex];
        const h = nameHashOf(name);
        st.setCommit(
          contract,
          keccak256(
            encodeAbiParameters([{ type: "string" }, { type: "address" }, { type: "bytes32" }], [name, owner, secret]),
          ),
          0n,
        );
        const primary = makePrimary || (await st.primaryOf(contract, owner)) === ZERO32;
        const out = [ev("NameClaimed", { nameHash: h, owner, name, primary })];
        if (primary) {
          st.setPrimary(contract, owner, h);
          out.push(ev("PrimaryNameSet", { owner, nameHash: h }));
        }
        return out;
      }
      case "releaseName": {
        // releaseName(owner, name, deadline, sig): the primary name goes first if this was it.
        const [owner, name] = a as [Address, string];
        const h = nameHashOf(name);
        const out: RebuiltEvent[] = [];
        if ((await st.primaryOf(contract, owner)) === h) {
          st.setPrimary(contract, owner, ZERO32);
          out.push(ev("PrimaryNameSet", { owner, nameHash: ZERO32 }));
        }
        out.push(ev("NameReleased", { nameHash: h, owner, name }));
        return out;
      }
      case "setPrimaryName": {
        const [owner, name] = a as [Address, string];
        const h = nameHashOf(name);
        st.setPrimary(contract, owner, h);
        return [ev("PrimaryNameSet", { owner, nameHash: h })];
      }
      case "setCard":
        return [ev("CardSet", { owner: a[0], cardHash: a[1] })];
      case "register": {
        // register(owner, name, cardHash, secret, deadline, sig): primary only if the account had none.
        const [owner, name, cardHash, secret] = a as [Address, string, Hex, Hex];
        const h = nameHashOf(name);
        st.setCommit(
          contract,
          keccak256(
            encodeAbiParameters([{ type: "string" }, { type: "address" }, { type: "bytes32" }], [name, owner, secret]),
          ),
          0n,
        );
        const primary = (await st.primaryOf(contract, owner)) === ZERO32;
        const out = [ev("CardSet", { owner, cardHash }), ev("NameClaimed", { nameHash: h, owner, name, primary })];
        if (primary) {
          st.setPrimary(contract, owner, h);
          out.push(ev("PrimaryNameSet", { owner, nameHash: h }));
        }
        return out;
      }
      case "createRoom": {
        // createRoom(owner, roomId, membershipHash, distributionHash, deadline, sig)
        const [owner, roomId, membershipHash, distributionHash] = a as [Address, Hex, Hex, Hex];
        return [
          ev("RoomCreated", { roomId, owner, membershipHash, distributionHash }),
          ev("RoomRole", {
            roomId,
            member: owner,
            role: Number(await st.constant(contract, "registry", "ROLE_OWNER")),
            by: owner,
          }),
          ev("RoomEpoch", {
            roomId,
            epoch: 1n,
            by: owner,
            membershipHash,
            distributionHash,
            reason: bytes32Text("created"),
          }),
        ];
      }
      case "rotateRoom": {
        // rotateRoom(actor, roomId, newEpoch, membershipHash, distributionHash, reason, deadline, sig)
        const [actor, roomId, epoch, membershipHash, distributionHash, reason] = a as [
          Address,
          Hex,
          bigint,
          Hex,
          Hex,
          Hex,
        ];
        return [ev("RoomEpoch", { roomId, epoch, by: actor, membershipHash, distributionHash, reason })];
      }
      case "setRole": {
        // setRole(actor, roomId, member, role, deadline, sig)
        const [actor, roomId, member, role] = a as [Address, Hex, Address, number];
        return [ev("RoomRole", { roomId, member, role, by: actor })];
      }
      case "transferRoom": {
        // transferRoom(owner, roomId, newOwner, deadline, sig)
        const [owner, roomId, newOwner] = a as [Address, Hex, Address];
        return [
          ev("RoomRole", {
            roomId,
            member: newOwner,
            role: Number(await st.constant(contract, "registry", "ROLE_OWNER")),
            by: owner,
          }),
          ev("RoomRole", {
            roomId,
            member: owner,
            role: Number(await st.constant(contract, "registry", "ROLE_ADMIN")),
            by: owner,
          }),
        ];
      }
      case "closeRoom":
        return [ev("RoomClosed", { roomId: a[1], by: a[0] })];
      case "publish": {
        // publish(owner, kind, id, contentHash, active, deadline, sig)
        const [owner, pubKind, id, contentHash, active] = a as [Address, Hex, Hex, Hex, boolean];
        return [ev("Published", { owner, kind: pubKind, id, contentHash, active })];
      }
      default:
        throw refuse(XVM_DETAIL.CANNOT_REBUILD, `registry.${fn} has no rebuild.`);
    }
  }

  // kind === "vault"
  switch (fn) {
    case "create": {
      // create(owner, id, mode, guardians, threshold, releaseAt, waitSeconds, quietSeconds, accessSeconds, planHash, deadline, sig)
      const [owner, id, mode, guardians, threshold, releaseAt, waitSeconds, quietSeconds, , planHash] = a as [
        Address,
        Hex,
        number,
        Address[],
        number,
        bigint,
        bigint,
        bigint,
        bigint,
        Hex,
      ];
      st.setCap(contract, id, STATUS.Armed);
      return [
        ev("CapsuleCreated", { id, owner, mode, threshold, releaseAt, waitSeconds, quietSeconds }),
        ev("GuardiansSet", { id, guardians, threshold, planHash }),
      ];
    }
    case "setGuardians": {
      // setGuardians(owner, id, guardians, threshold, planHash, deadline, sig): a pending request from a guardian who
      // is no longer one ends with a RequestRejected.
      const [owner, id, guardians, threshold, planHash] = a as [Address, Hex, Address[], number, Hex];
      const cap = await st.capOf(contract, id);
      const out = [ev("GuardiansSet", { id, guardians, threshold, planHash })];
      if (cap.status === STATUS.Requested && !guardians.some((g) => lower(g) === cap.requestedBy)) {
        st.setCap(contract, id, STATUS.Armed);
        out.push(ev("RequestRejected", { id, owner, at: await st.ts() }));
      }
      return out;
    }
    case "checkIn":
      return [ev("CheckedIn", { owner: a[0], at: await st.ts() })];
    case "reject": {
      const [owner, id] = a as [Address, Hex];
      st.setCap(contract, id, STATUS.Armed);
      return [ev("RequestRejected", { id, owner, at: await st.ts() })];
    }
    case "releaseNow": {
      const id = a[1] as Hex;
      await st.setStatus(contract, id, STATUS.Released);
      st.releasedHere.add(`${contract}|${id}`);
      return [ev("Released", { id, at: await st.ts(), reason: bytes32Text("owner") })];
    }
    case "cancel": {
      const [owner, id] = a as [Address, Hex];
      await st.setStatus(contract, id, STATUS.Cancelled);
      return [ev("Cancelled", { id, owner, at: await st.ts() })];
    }
    case "request": {
      // request(guardian, id, deadline, sig): opensAt = now + waitSeconds, which never changes once the capsule exists.
      const [guardian, id] = a as [Address, Hex];
      const wait = (await st.capAt(contract, id, "after")).waitSeconds;
      const ts = await st.ts();
      st.setCap(contract, id, STATUS.Requested, guardian);
      return [ev("ReleaseRequested", { id, guardian, at: ts, opensAt: ts + wait })];
    }
    case "finalize": {
      // finalize(id): Released when QoreChain's post-quantum precompiles answered, PqcOutage when they were silent. The
      // answer is the same for every call in a block, and a released capsule takes no further call, so a finalize that
      // anything else in the block acts on after it did not release; the last one released iff the capsule is Released at
      // the end of the block.
      const id = a[0] as Hex;
      const cap = await st.capOf(contract, id);
      if (cap.status !== STATUS.Armed && cap.status !== STATUS.Requested)
        throw refuse(XVM_DETAIL.STATE_MISMATCH, `finalize ran on capsule ${id} while the block's state has it ended.`);
      const acted = later.some((l) => l.contract === contract && capsuleIdOf(l) === id);
      const end = acted ? undefined : await st.capAt(contract, id, "after");
      const ts = await st.ts();
      if (end?.status === STATUS.Released) {
        await st.setStatus(contract, id, STATUS.Released);
        st.releasedHere.add(`${contract}|${id}`);
        const reason = end.mode === MODE.AtTime ? "time" : end.mode === MODE.AfterWait ? "wait" : "quiet";
        return [ev("Released", { id, at: ts, reason: bytes32Text(reason) })];
      }
      st.outageHere.add(contract);
      return [ev("PqcOutage", { at: ts })];
    }
    case "noteOutage":
      st.outageHere.add(contract);
      return [ev("PqcOutage", { at: await st.ts() })];
    default:
      throw refuse(XVM_DETAIL.CANNOT_REBUILD, `vault.${fn} has no rebuild.`);
  }
}

/** The block's shadow against the chain's own state at the block: every entity a call touched must agree. */
async function verifyAfter(st: BlockState, height: bigint): Promise<void> {
  const bad = (what: string): never => {
    throw refuse(
      XVM_DETAIL.STATE_MISMATCH,
      `Block ${height.toString()}: the events rebuilt from the calls do not leave the contracts' state as QoreChain shows it (${what}), so none were returned.`,
    );
  };
  const ts = await st.ts();
  for (const [key, want] of st.commits) {
    const [contract, commitment] = key.split("|") as [Address, Hex];
    const got = (await st.after(contract, "registry", "commitTime", [commitment])) as bigint;
    if (got !== want) bad(`commitment ${commitment}: rebuilt ${want.toString()}, chain ${got.toString()}`);
  }
  for (const [key, want] of st.primaries) {
    const [contract, owner] = key.split("|") as [Address, Address];
    const got = (await st.after(contract, "registry", "primaryName", [owner])) as Hex;
    if (got !== want) bad(`primary name of ${owner}: rebuilt ${want}, chain ${got}`);
  }
  for (const [key, want] of st.caps) {
    const [contract, id] = key.split("|") as [Address, Hex];
    const got = await st.capAt(contract, id, "after");
    if (got.status !== want.status || got.requestedBy !== want.requestedBy)
      bad(
        `capsule ${id}: rebuilt status ${want.status.toString()} by ${want.requestedBy}, chain ${got.status.toString()} by ${got.requestedBy}`,
      );
    if (st.releasedHere.has(key) && got.releasedAt !== ts)
      bad(`capsule ${id} released at ${got.releasedAt.toString()}, block time ${ts.toString()}`);
  }
  for (const contract of st.outageHere) {
    const got = (await st.after(contract, "vault", "pqcOutageAt", [])) as bigint;
    if (got !== ts) bad(`outage recorded at ${got.toString()}, block time ${ts.toString()}`);
  }
}

const sameEvents = (x: readonly RebuiltEvent[], y: readonly RebuiltEvent[]): boolean =>
  JSON.stringify(x, jsonSafe) === JSON.stringify(y, jsonSafe);
function jsonSafe(_k: string, v: unknown): unknown {
  if (typeof v === "bigint") return `${v.toString()}n`;
  if (typeof v === "string" && /^0x[0-9a-fA-F]*$/.test(v)) return v.toLowerCase();
  return v;
}

/**
 * Replay one block's calls in transaction order. Returns each item's rebuilt events (an EVM-lane item's are checked
 * against its real logs and then discarded by the caller). Throws when the block cannot be rebuilt with certainty.
 */
async function replayBlock(
  items: readonly ReplayItem[],
  height: bigint,
  reader: StateReader,
  deployment: ContractSet,
  session: Session,
): Promise<RebuiltEvent[][]> {
  const st = new BlockState(reader, height, session);
  const decoded = items.map((i) => decodeCall(i, deployment));
  const out: RebuiltEvent[][] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const d = decoded[i];
    if (!item || !d) continue;
    const events = await rebuildOne(st, d, decoded.slice(i + 1));
    if (item.real && !sameEvents(events, item.real))
      throw refuse(
        XVM_DETAIL.STATE_MISMATCH,
        `Block ${height.toString()}: the events rebuilt for EVM transaction ${item.txHash} differ from its real logs, so the block's native calls cannot be placed with certainty.`,
      );
    out.push(events);
  }
  await verifyAfter(st, height);
  return out;
}

const toEvents = (call: NativeCall, kindAddr: Address, rebuilt: readonly RebuiltEvent[]): ContractEvent[] =>
  rebuilt.map((e, k) => ({
    address: getAddress(kindAddr),
    eventName: e.eventName,
    args: e.args,
    transactionHash: call.txHash,
    logIndex: call.msgIndex * 1000 + k,
    blockNumber: call.height,
    lane: "native" as const,
  }));

/**
 * The events of `calls` (executed native cross-VM calls of one deployment, as `contractEvents` finds them), rebuilt
 * block by block: each block's calls in the order given, which must be transaction order. One array of events per call.
 */
export async function rebuildBlockEvents(
  calls: readonly NativeCall[],
  reader: StateReader = evmStateReader(),
  deployment: ContractSet = CONTRACTS,
): Promise<ContractEvent[][]> {
  const session = newSession();
  const result: ContractEvent[][] = calls.map(() => []);
  const byBlock = new Map<bigint, number[]>();
  calls.forEach((c, i) => {
    const l = byBlock.get(c.height);
    if (l) l.push(i);
    else byBlock.set(c.height, [i]);
  });
  for (const [height, idx] of byBlock) {
    const items = idx.map((i) => {
      const c = calls[i];
      if (!c) throw new Error("unreachable");
      return { lane: "native" as const, to: c.to, data: c.data, txHash: c.txHash };
    });
    const rebuilt = await replayBlock(items, height, reader, deployment, session);
    idx.forEach((i, n) => {
      const c = calls[i];
      const r = rebuilt[n];
      if (c && r) result[i] = toEvents(c, c.to, r);
    });
  }
  return result;
}

/**
 * The events one native call emitted: decoded from its calldata, with every state-dependent field read from the chain
 * through `reader`. `blockCalls` is every executed call to the deployment's contracts in the same block, in transaction
 * order, this one included; without it the call is taken to be alone in its block (and the block's state is checked
 * against the chain either way, so a call that was not alone is refused rather than rebuilt wrongly).
 */
export async function rebuildCallEvents(
  call: NativeCall,
  reader: StateReader = evmStateReader(),
  blockCalls?: readonly NativeCall[],
  deployment: ContractSet = CONTRACTS,
): Promise<ContractEvent[]> {
  const block = blockCalls ?? [call];
  const at = block.findIndex((c) => c.txHash === call.txHash && c.msgIndex === call.msgIndex);
  if (at < 0) throw new RangeError("the call is not among its block's calls");
  const all = await rebuildBlockEvents(block, reader, deployment);
  return all[at] ?? [];
}

// ---- two-node CometBFT reads --------------------------------------------------------------------------------------

/** A node that could not be reached at all, as opposed to one that answered. */
class Unreachable extends Error {
  constructor(
    message: string,
    /** How long the node asked to be left alone (HTTP 429's Retry-After), ms. */
    readonly retryAfterMs = 0,
  ) {
    super(message);
  }
}

interface NodeIO {
  nodes: readonly ChainNode[];
  fetch: Fetch;
  paceMs: number;
  retryMs: number;
  oneNode: "ask" | "never";
  /** The person's answer about trusting one node alone, asked at most once per call. */
  consent?: Promise<boolean>;
}

const REQUEST_TIMEOUT_MS = 15_000;
/** When each node may next be asked, shared by every call in this program (nodes.ts keeps its own, private, budget). */
const nextFree = new Map<string, number>();

async function pace(node: ChainNode, paceMs: number): Promise<void> {
  const now = Date.now();
  const at = Math.max(now, nextFree.get(node.rpc) ?? 0);
  nextFree.set(node.rpc, at + paceMs);
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}

async function rpcOnce(
  io: NodeIO,
  node: ChainNode,
  method: string,
  params: Record<string, string | boolean>,
): Promise<unknown> {
  await pace(node, io.paceMs);
  let res: Response;
  try {
    res = await io.fetch(node.rpc, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (e) {
    throw new Unreachable(errText(e));
  }
  if (!res.ok) {
    const after = Number(res.headers.get("retry-after"));
    const wait = res.status === 429 ? (Number.isFinite(after) && after > 0 ? Math.min(after, 65) : 60) * 1000 : 0;
    throw new Unreachable(`HTTP ${String(res.status)}`, wait);
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new Unreachable("not JSON");
  }
  const r = body as { result?: unknown; error?: unknown } | null;
  if (typeof r !== "object" || r === null || r.result === undefined)
    throw new Error(`the node answered with an error: ${JSON.stringify(r?.error ?? null)}`);
  return r.result;
}

/** Ask once, and once more after a pause when the node did not answer. */
async function rpc(
  io: NodeIO,
  node: ChainNode,
  method: string,
  params: Record<string, string | boolean>,
): Promise<unknown> {
  try {
    return await rpcOnce(io, node, method, params);
  } catch (e) {
    if (!(e instanceof Unreachable)) throw e;
    // A node that said "too many requests" is left alone for as long as it asked; any other silence, a moment.
    const wait = io.retryMs > 0 ? Math.max(io.retryMs, e.retryAfterMs) : 0;
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    return rpcOnce(io, node, method, params);
  }
}

/** Ask every node; the answers must be equal (by `key`). One node alone answers only on the person's yes. */
async function bothNodes<T>(
  io: NodeIO,
  method: string,
  params: Record<string, string | boolean>,
  parse: (raw: unknown) => T,
  key: (v: T) => string,
): Promise<T> {
  const settled = await Promise.all(
    io.nodes.map(async (n) => {
      try {
        return { node: n, value: parse(await rpc(io, n, method, params)), down: false as const };
      } catch (e) {
        if (e instanceof Unreachable) return { node: n, down: true as const };
        throw nodesDisagree(); // it answered, but not with a usable answer
      }
    }),
  );
  const live = settled.flatMap((s) => (s.down ? [] : [s]));
  if (live.length === 0) throw nodesUnreachable();
  if (live.length < io.nodes.length) {
    const missing = settled.find((s) => s.down)?.node.name ?? "the other node";
    const ask = oneNodeConsent();
    if (io.oneNode === "never" || !ask) throw oneNodeOnly(missing);
    io.consent ??= ask({ missing });
    if (!(await io.consent)) throw oneNodeOnly(missing);
  }
  const first = live[0];
  if (!first) throw nodesUnreachable();
  const k = key(first.value);
  if (live.some((s) => key(s.value) !== k)) throw nodesDisagree();
  return first.value;
}

// ---- tx_search ----------------------------------------------------------------------------------------------------

const PER_PAGE = 100;
/** A window with more matches than this is split in two before it is paged through. */
const SPLIT_AT = 1000;
/** The widest height span asked for in one query. */
const WINDOW = 500_000n;
/** EVM logs are read this many blocks at a time (the indexer's chunk). */
const LOG_CHUNK = 5_000n;
/** How many of those chunks are asked for at once. */
const LOG_PARALLEL = 4;
/** How many blocks of native calls are rebuilt at once. */
const BLOCK_PARALLEL = 6;
/** How far behind the newest block both nodes' transaction index is trusted to be complete. */
const INDEX_MARGIN = 1n;
/** The widest range one call reads (a longer one is read in slices by the caller). */
export const MAX_SPAN = 5_000_000n;
/** The most native transactions one call collects before it refuses and asks for a narrower range. */
export const MAX_NATIVE_TXS = 100_000;

interface Attribute {
  key: string;
  value: string;
}
interface TxEvent {
  type: string;
  attributes: Attribute[];
}
/** A transaction from `tx_search`, as both nodes agreed on it. */
export interface FoundTx {
  /** 64 upper-case hex. */
  hash: string;
  height: bigint;
  /** Position in the block, over every transaction (EVM-lane ones included). */
  index: number;
  code: number;
  /** The committed bytes (a TxRaw), which hash to `hash`. */
  bytes: Uint8Array;
  events: TxEvent[];
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

function parseTx(raw: unknown): FoundTx {
  if (!isObj(raw)) throw new Error("not a transaction");
  const { hash, height, index, tx, tx_result: res } = raw;
  if (
    typeof hash !== "string" ||
    typeof height !== "string" ||
    typeof index !== "number" ||
    typeof tx !== "string" ||
    !isObj(res)
  )
    throw new Error("malformed transaction");
  const code = res["code"];
  if (typeof code !== "number") throw new Error("malformed result");
  const evs = res["events"] ?? [];
  if (!Array.isArray(evs)) throw new Error("malformed events");
  const events: TxEvent[] = (evs as unknown[]).map((e) => {
    if (!isObj(e) || typeof e["type"] !== "string" || !Array.isArray(e["attributes"]))
      throw new Error("malformed event");
    return {
      type: e["type"],
      attributes: (e["attributes"] as unknown[]).map((x) => {
        if (!isObj(x) || typeof x["key"] !== "string" || typeof x["value"] !== "string")
          throw new Error("malformed attribute");
        return { key: x["key"], value: x["value"] };
      }),
    };
  });
  const bytes = Uint8Array.from(atob(tx), (c) => c.charCodeAt(0));
  const h = upperHash(hash);
  // The committed bytes must be the transaction the id names.
  if (sha256(bytes).slice(2).toUpperCase() !== h) throw new Error("the bytes do not hash to the id");
  return { hash: h, height: BigInt(height), index, code, bytes, events };
}

interface SearchPage {
  total: number;
  txs: FoundTx[];
}
const pageKey = (p: SearchPage): string =>
  JSON.stringify([
    p.total,
    p.txs.map((t) => [t.hash, t.height.toString(), t.index, t.code, bytesToHex(t.bytes), t.events]),
  ]);

async function searchPage(io: NodeIO, query: string, page: number): Promise<SearchPage> {
  return bothNodes(
    io,
    "tx_search",
    { query, page: String(page), per_page: String(PER_PAGE), order_by: "asc", prove: false },
    (raw) => {
      if (!isObj(raw) || !Array.isArray(raw["txs"]) || typeof raw["total_count"] !== "string")
        throw new Error("malformed tx_search answer");
      const total = Number(raw["total_count"]);
      if (!Number.isSafeInteger(total) || total < 0) throw new Error("malformed total");
      return { total, txs: (raw["txs"] as unknown[]).map(parseTx) };
    },
    pageKey,
  );
}

/** Every transaction matching `base` between two heights, in order, split into windows the nodes answer comfortably. */
async function searchRange(io: NodeIO, base: string, from: bigint, to: bigint, out: FoundTx[]): Promise<void> {
  for (let lo = from; lo <= to; lo += WINDOW) {
    const hi = lo + WINDOW - 1n > to ? to : lo + WINDOW - 1n;
    await searchWindow(io, base, lo, hi, out);
  }
}
async function searchWindow(io: NodeIO, base: string, from: bigint, to: bigint, out: FoundTx[]): Promise<void> {
  const q = `${base} AND tx.height>=${from.toString()} AND tx.height<=${to.toString()}`;
  const first = await searchPage(io, q, 1);
  if (first.total > SPLIT_AT && to > from) {
    const mid = from + (to - from) / 2n;
    await searchWindow(io, base, from, mid, out);
    await searchWindow(io, base, mid + 1n, to, out);
    return;
  }
  out.push(...first.txs);
  const pages = Math.ceil(first.total / PER_PAGE);
  for (let p = 2; p <= pages; p++) out.push(...(await searchPage(io, q, p)).txs);
}

/** The cross-VM request events of a transaction that name `contract` as target, with the response paired to each. */
function pair(
  events: readonly TxEvent[],
  contract: Address,
): { messageId: string; msgIndex: number; sender: string; executed: boolean }[] {
  const get = (e: TxEvent, k: string) => e.attributes.find((x) => x.key === k)?.value;
  const out: { messageId: string; msgIndex: number; sender: string; executed: boolean }[] = [];
  for (const e of events) {
    if (e.type !== "crossvm_request") continue;
    if (get(e, "target_vm") !== "evm" || lower(get(e, "target_contract") ?? "") !== contract) continue;
    const messageId = get(e, "message_id");
    const msgIndex = Number(get(e, "msg_index"));
    const sender = get(e, "sender");
    if (!messageId || !sender || !Number.isInteger(msgIndex) || msgIndex < 0) continue;
    const res = events.find((r) => r.type === "crossvm_response" && get(r, "message_id") === messageId);
    out.push({ messageId, msgIndex, sender, executed: !!res && get(res, "status") === "executed" });
  }
  return out;
}

/**
 * The executed top-level cross-VM calls in `tx` to one of `contracts`. A request counts only when the body's message at
 * the event's index is a MsgCrossVMCall from the same sender to the same contract: a request raised inside another
 * contract's execution (nested) names the same index but another sender, and is not ours to rebuild.
 */
export function nativeCallsIn(tx: FoundTx, contracts: ReadonlySet<Address>): NativeCall[] {
  if (tx.code !== 0) return [];
  const calls: NativeCall[] = [];
  let body: TxBody | undefined;
  for (const contract of contracts) {
    for (const r of pair(tx.events, contract)) {
      if (!r.executed) continue;
      body ??= TxBody.decode(TxRaw.decode(tx.bytes).bodyBytes);
      const m = body.messages[r.msgIndex];
      if (m?.typeUrl !== CROSSVM_CALL_TYPE_URL) continue;
      const c = crossVmCodec.decode(m.value);
      if (c.sender !== r.sender || lower(c.targetContract) !== contract || c.targetVm !== "evm" || c.async) continue;
      calls.push({
        to: contract,
        data: bytesToHex(c.payload),
        height: tx.height,
        txHash: tx.hash,
        msgIndex: r.msgIndex,
      });
    }
  }
  return calls.sort((x, y) => x.msgIndex - y.msgIndex);
}

/** The forms of an address the chain may have kept in `target_contract`: as we send it (lower case) and EIP-55. */
const forms = (a: Address): string[] => [...new Set([lower(a), getAddress(a)])];

// ---- the horizon --------------------------------------------------------------------------------------------------

const ONE_NODE_MAX_AGE_MS = 15 * 60_000;

function ioOf(s: EventSources): NodeIO {
  return {
    nodes: s.nodes ?? NODES,
    fetch: s.fetch ?? globalThis.fetch.bind(globalThis),
    paceMs: s.paceMs ?? Math.ceil(1000 / NODE_BUDGET.perSecond),
    retryMs: s.retryMs ?? 1500,
    oneNode: s.oneNode ?? "ask",
  };
}

/**
 * The newest block whose events can be read completely: the EVM endpoint has it, and both nodes' transaction indexes are
 * past it (a node's newest block may not be indexed yet, so one block less than the lower of the two heads).
 */
export function eventsHorizon(sources: EventSources = {}): Promise<bigint> {
  return horizonOf(ioOf(sources), sources.evm ?? publicClient());
}

async function horizonOf(io: NodeIO, evm: EvmSource): Promise<bigint> {
  const heads = await Promise.all(
    io.nodes.map(async (n) => {
      try {
        const s = (await rpc(io, n, "status", {})) as {
          sync_info?: { latest_block_height?: string; latest_block_time?: string };
        };
        const h = s.sync_info?.latest_block_height;
        const t = Date.parse(s.sync_info?.latest_block_time ?? "");
        if (typeof h !== "string" || !Number.isFinite(t)) throw new Error("no head");
        return { node: n, height: BigInt(h), time: t, down: false as const };
      } catch (e) {
        if (e instanceof Unreachable) return { node: n, down: true as const };
        throw nodesDisagree();
      }
    }),
  );
  const live = heads.flatMap((h) => (h.down ? [] : [h]));
  if (live.length === 0) throw nodesUnreachable();
  if (live.length < io.nodes.length) {
    const missing = heads.find((h) => h.down)?.node.name ?? "the other node";
    const ask = oneNodeConsent();
    if (io.oneNode === "never" || !ask) throw oneNodeOnly(missing);
    io.consent ??= ask({ missing });
    if (!(await io.consent)) throw oneNodeOnly(missing);
    const only = live[0];
    if (only && Math.abs(Date.now() - only.time) > ONE_NODE_MAX_AGE_MS)
      throw new ChainError(
        "NETWORK",
        "The one QoreChain node that answered has no recent block, so its answers cannot be used.",
        {
          detail: "STALE_NODE",
        },
      );
  }
  const lowest = live.reduce((m, h) => (h.height < m ? h.height : m), live[0]?.height ?? 0n);
  const evmHead = await evm.getBlockNumber({ cacheTime: 0 });
  const nativeSafe = lowest - INDEX_MARGIN;
  return evmHead < nativeSafe ? evmHead : nativeSafe;
}

// ---- the merged list ----------------------------------------------------------------------------------------------

/** One decoded real log, with where it sits in its block. */
interface EvmEvent extends ContractEvent {
  /** Position of its transaction among the block's EVM transactions (replaced by the CometBFT position in mixed blocks). */
  pos: number;
}

function decodeLog(log: Log, kinds: ReadonlyMap<Address, Kind>): EvmEvent | undefined {
  if (
    log.transactionHash === null ||
    log.logIndex === null ||
    log.blockNumber === null ||
    log.transactionIndex === null
  )
    return undefined;
  const kind = kinds.get(lower(log.address));
  const candidates: Kind[] = kind ? [kind] : ["registry", "vault", "anchorBook"];
  for (const k of candidates) {
    try {
      const d = decodeEventLog({ abi: ABIS[k], data: log.data, topics: log.topics }) as unknown as RebuiltEvent;
      return {
        address: getAddress(log.address),
        eventName: d.eventName,
        args: d.args,
        transactionHash: log.transactionHash,
        logIndex: log.logIndex,
        blockNumber: log.blockNumber,
        lane: "evm",
        pos: log.transactionIndex,
      };
    } catch {
      // not an event of this contract's ABI: try the next, then leave it out
    }
  }
  return undefined;
}

function sameValue(actual: unknown, want: unknown): boolean {
  if (typeof actual === "string" && typeof want === "string")
    return actual.startsWith("0x") && want.startsWith("0x")
      ? actual.toLowerCase() === want.toLowerCase()
      : actual === want;
  if (
    (typeof actual === "bigint" || typeof actual === "number") &&
    (typeof want === "bigint" || typeof want === "number")
  )
    return BigInt(actual) === BigInt(want);
  if (Array.isArray(actual) && Array.isArray(want))
    return actual.length === want.length && actual.every((x: unknown, i) => sameValue(x, want[i]));
  return actual === want;
}
const keeps = (e: ContractEvent, o: ContractEventsOpts): boolean =>
  (o.eventName === undefined || e.eventName === o.eventName) &&
  Object.entries(o.args ?? {}).every(([k, v]) => k in e.args && sameValue(e.args[k], v));

/** The EVM-lane position of one transaction among all the block's transactions, from CometBFT. */
async function cometIndexOfEthTx(io: NodeIO, hash: string): Promise<number> {
  const query = `ethereum_tx.ethereumTxHash='${hash.toLowerCase()}'`;
  const page = await searchPage(io, query, 1);
  const only = page.txs[0];
  if (page.total !== 1 || !only)
    throw refuse(XVM_DETAIL.CANNOT_REBUILD, `EVM transaction ${hash} could not be placed in its block.`);
  return only.index;
}

/**
 * Read the events of our contracts between two blocks, as far as both nodes and the EVM endpoint have them, and say how
 * far that was. `contractEvents` is this with a refusal when the range reaches past it.
 */
export async function scanContractEvents(
  opts: ContractEventsOpts,
): Promise<{ events: ContractEvent[]; scannedTo: bigint }> {
  const src = opts.sources ?? {};
  const deployment = src.deployment ?? CONTRACTS;
  const evm = src.evm ?? publicClient();
  const io = ioOf(src);
  const contracts = [...new Set(opts.contracts.map(lower))];
  if (opts.fromBlock > opts.toBlock) return { events: [], scannedTo: opts.toBlock };
  if (opts.toBlock - opts.fromBlock >= MAX_SPAN)
    throw new RangeError(`ask for at most ${MAX_SPAN.toString()} blocks at a time`);
  const horizon = await horizonOf(io, evm);
  const to = opts.toBlock < horizon ? opts.toBlock : horizon;
  if (opts.fromBlock > to) return { events: [], scannedTo: to };

  // The EVM lane: real logs, and all history before the switch.
  const kinds = logKinds();
  for (const k of ["registry", "vault", "anchorBook"] as const) kinds.set(lower(deployment[k]), k);
  const chunks: [bigint, bigint][] = [];
  for (let lo = opts.fromBlock; lo <= to; lo += LOG_CHUNK)
    chunks.push([lo, lo + LOG_CHUNK - 1n > to ? to : lo + LOG_CHUNK - 1n]);
  const evmEvents: EvmEvent[] = [];
  // A few chunks at a time (the public EVM endpoint is shared and limits one address to 1,200 requests a minute).
  for (let i = 0; i < chunks.length; i += LOG_PARALLEL) {
    const batch = await Promise.all(
      chunks
        .slice(i, i + LOG_PARALLEL)
        .map(([lo, hi]) => withRetry(() => evm.getLogs({ address: contracts, fromBlock: lo, toBlock: hi }))),
    );
    for (const logs of batch)
      for (const log of logs) {
        const e = decodeLog(log, kinds);
        if (e) evmEvents.push(e);
      }
  }

  // The native lane: every executed top-level cross-VM call to the deployment's contracts asked for.
  const searched = new Set(contracts.filter((c) => kindIn(deployment, c) !== undefined));
  const found = new Map<string, FoundTx>();
  // One query per contract and address form, side by side: each node's own pacing keeps the requests inside its budget.
  await Promise.all(
    [...searched].flatMap((c) =>
      forms(c).map(async (form) => {
        const txs: FoundTx[] = [];
        await searchRange(io, `crossvm_request.target_contract='${form}'`, opts.fromBlock, to, txs);
        for (const t of txs) found.set(t.hash, t);
        if (found.size > MAX_NATIVE_TXS)
          throw refuse(
            XVM_DETAIL.CANNOT_REBUILD,
            `More than ${MAX_NATIVE_TXS.toString()} transactions call these contracts in this range. Ask for a narrower one.`,
          );
      }),
    ),
  );
  const txs = [...found.values()].sort((x, y) =>
    x.height === y.height ? x.index - y.index : x.height < y.height ? -1 : 1,
  );
  const calls: (NativeCall & { pos: number })[] = [];
  for (const t of txs) for (const c of nativeCallsIn(t, searched)) calls.push({ ...c, pos: t.index });

  const native: (ContractEvent & { pos: number })[] = [];
  const reader = evmStateReader(evm);
  const session = newSession();
  const callsByBlock = new Map<bigint, (NativeCall & { pos: number })[]>();
  for (const c of calls) callsByBlock.set(c.height, [...(callsByBlock.get(c.height) ?? []), c]);
  const evmByBlock = new Map<bigint, EvmEvent[]>();
  for (const e of evmEvents)
    if (kindIn(deployment, e.address) !== undefined)
      evmByBlock.set(e.blockNumber, [...(evmByBlock.get(e.blockNumber) ?? []), e]);
  const replayAt = async (height: bigint, here: (NativeCall & { pos: number })[]): Promise<void> => {
    // EVM-lane writes in this block (to any contract searched): they sit in the same order as the native calls.
    const evmHere = evmByBlock.get(height) ?? [];
    const items: (ReplayItem & { pos: number; call?: NativeCall })[] = here.map((c) => ({
      lane: "native",
      to: c.to,
      data: c.data,
      txHash: c.txHash,
      pos: c.pos,
      call: c,
    }));
    if (evmHere.length > 0) {
      const perTx = new Map<string, EvmEvent[]>();
      for (const e of evmHere) perTx.set(e.transactionHash, [...(perTx.get(e.transactionHash) ?? []), e]);
      for (const [hash, list] of perTx) {
        const tx = await evm.getTransaction({ hash: hash as Hex });
        const target = tx.to ? lower(tx.to) : undefined;
        if (!target || list.some((e) => lower(e.address) !== target))
          throw refuse(
            XVM_DETAIL.CANNOT_REBUILD,
            `EVM transaction ${hash} reached our contracts through another contract, so it cannot be placed among the block's native calls.`,
          );
        const pos = await cometIndexOfEthTx(io, hash);
        for (const e of list) e.pos = pos;
        items.push({
          lane: "evm",
          to: target,
          data: tx.input,
          txHash: hash,
          pos,
          real: list.sort((x, y) => x.logIndex - y.logIndex).map((e) => ({ eventName: e.eventName, args: e.args })),
        });
      }
    }
    items.sort((x, y) => x.pos - y.pos || (x.call?.msgIndex ?? 0) - (y.call?.msgIndex ?? 0));
    const rebuilt = await replayBlock(items, height, reader, deployment, session);
    items.forEach((it, n) => {
      const r = rebuilt[n];
      if (it.call && r) for (const e of toEvents(it.call, it.call.to, r)) native.push({ ...e, pos: it.pos });
    });
  };
  // Blocks are independent of one another (each reads the chain's state at its own height), so a few go at once.
  const blocks = [...callsByBlock];
  for (let i = 0; i < blocks.length; i += BLOCK_PARALLEL)
    await Promise.all(blocks.slice(i, i + BLOCK_PARALLEL).map(([height, here]) => replayAt(height, here)));

  type Placed = ContractEvent & { pos: number };
  const all: Placed[] = [...evmEvents.filter((e) => contracts.includes(lower(e.address))), ...native];
  all.sort((x, y) =>
    x.blockNumber === y.blockNumber ? x.pos - y.pos || x.logIndex - y.logIndex : x.blockNumber < y.blockNumber ? -1 : 1,
  );
  const events = all.filter((e) => keeps(e, opts)).map(({ pos: _pos, ...e }): ContractEvent => e);
  return { events, scannedTo: to };
}

/**
 * Every event of `contracts` between two blocks, from real EVM logs (all history before the switch, and any EVM send) and
 * from executed native cross-VM calls (rebuilt), filtered by `eventName` and `args`, in chain order: block, then
 * transaction position, then log index. A range that reaches past `eventsHorizon()` is refused, not cut short; use
 * `scanContractEvents` to read as far as is complete and learn where that was.
 */
export async function contractEvents(opts: ContractEventsOpts): Promise<ContractEvent[]> {
  const r = await scanContractEvents(opts);
  if (r.scannedTo < opts.toBlock)
    throw new ChainError(
      "NETWORK",
      `QoreChain's nodes have events complete only up to block ${r.scannedTo.toString()}, and ${opts.toBlock.toString()} was asked for. Ask for a block at or below eventsHorizon().`,
      { detail: XVM_DETAIL.AHEAD },
    );
  return r.events;
}
