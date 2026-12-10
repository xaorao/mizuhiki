/**
 * The relay (ARCHITECTURE 8j). An owner's contract action is authorised by the owner's ML-DSA-87 signature inside the
 * call, never by who sends it, so Mizuhiki's relay account can send it from its own EVM window and the owner's account
 * never needs a window of its own. With no window open, a stolen classical key cannot make the account pay anything.
 *
 * This module is the part both sides share: which calls the relay will carry, how one is read back out of its
 * calldata, and how a client hands one over.
 */
import {
  decodeErrorResult,
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  type Abi,
  type Address,
  type Hex,
} from "viem";
import {
  anchorBookAbi,
  capsuleVaultAbi,
  escrowDepositAddressesAbi,
  mizuhikiRegistryAbi,
  recoveryVaultAbi,
  shopEscrowAbi,
} from "./abi";
import { CONTRACTS } from "./deployment";
import { ChainError } from "./errors";
import { relayEndpoint, relayTokenGetter, type RelayToken } from "./hooks";
import { publicClient, revertSentence } from "./evm";
import { getTx } from "./rest";
import { isNativeHash, notThisCall, waitCrossVmTx, type CrossVmTx } from "./xvm";

export type RelayContract = "registry" | "vault" | "anchorBook" | "shopEscrow" | "recoveryVault" | "escrowAddresses";

/**
 * Every write the product makes, by contract. `signer` names the argument holding the account whose ML-DSA-87
 * signature authorises the call; `null` for the three calls that carry no signature (a name commitment, which binds
 * a secret only its maker knows; finalising a capsule whose time has come; and recording an outage of QoreChain's
 * post-quantum precompiles, which the vault checks itself: anyone may do the last two).
 */
export const RELAY_CALLS: Record<RelayContract, Record<string, { signer: string | null }>> = {
  registry: {
    commit: { signer: null },
    register: { signer: "owner" },
    claimName: { signer: "owner" },
    releaseName: { signer: "owner" },
    setPrimaryName: { signer: "owner" },
    setCard: { signer: "owner" },
    createRoom: { signer: "owner" },
    rotateRoom: { signer: "actor" },
    setRole: { signer: "actor" },
    transferRoom: { signer: "owner" },
    closeRoom: { signer: "owner" },
  },
  vault: {
    create: { signer: "owner" },
    setGuardians: { signer: "owner" },
    checkIn: { signer: "owner" },
    reject: { signer: "owner" },
    releaseNow: { signer: "owner" },
    cancel: { signer: "owner" },
    request: { signer: "guardian" },
    finalize: { signer: null },
    noteOutage: { signer: null },
  },
  anchorBook: { anchor: { signer: "by" } },
  // ARCHITECTURE 8s, W7.4. A deposit is never relayed: it is the buyer's own transaction, with the coins in it.
  shopEscrow: {
    deliver: { signer: "by" },
    refund: { signer: "seller" },
    release: { signer: null },
    refundUndelivered: { signer: null },
    claimRefund: { signer: null },
  },
  // ARCHITECTURE 8s, W7.5.
  recoveryVault: {
    setContacts: { signer: "owner" },
    open: { signer: null },
    approve: { signer: "contact" },
    veto: { signer: "owner" },
    finalize: { signer: null },
    noteOutage: { signer: null },
  },
  // ARCHITECTURE 8s, W8.1: opening a one-time deposit address sends what arrived there into the escrow entry its
  // terms describe, or back to the buyer; it needs nobody's key.
  escrowAddresses: { open: { signer: null } },
};

/**
 * Calls the relay takes without a session, each on a small per-network budget: a name reservation (it reveals
 * nothing); the escrow's three calls that can pay only the party the entry names (the seller on release, the buyer's
 * refund address otherwise), which a buyer may need with no account; and opening a recovery attempt, made from a new
 * device that has no session yet and gives nobody anything until the owner's contacts approve and the wait passes,
 * and recording that the wait passed (the contract checks it), which the waiting device or the API's keeper sends.
 */
export const ANONYMOUS_CALLS: ReadonlySet<string> = new Set([
  "registry.commit",
  "shopEscrow.release",
  "shopEscrow.refundUndelivered",
  "shopEscrow.claimRefund",
  "recoveryVault.open",
  "recoveryVault.finalize",
  "recoveryVault.noteOutage",
  "escrowAddresses.open",
]);

/**
 * The calls this API's own keepers send when the contract says they are due (pay a delivered order's seller, return an
 * undelivered one, record a recovery's release): none can pay anyone the entry or attempt does not already name, so
 * the keepers are held only to the relay's overall cap, not to an anonymous network's small one.
 */
export const KEEPER_CALLS: ReadonlySet<string> = new Set([
  "shopEscrow.release",
  "shopEscrow.refundUndelivered",
  "recoveryVault.finalize",
  "recoveryVault.noteOutage",
  "escrowAddresses.open",
]);

/**
 * How the relay budgets a call. "protect": the safety actions on a time capsule (check in, refuse a release, cancel,
 * release now, finalise, record an outage), which no flood of other calls may crowd out; "unsigned": a name
 * reservation, on a small budget of its own; "signed": every other action.
 */
export type RelayClass = "protect" | "unsigned" | "signed";
const PROTECT = new Set(["checkIn", "reject", "cancel", "releaseNow", "finalize", "noteOutage"]);
const RECOVERY_PROTECT = new Set(["veto", "finalize", "noteOutage"]);
export function relayClassOf(contract: RelayContract, functionName: string): RelayClass {
  // Finalising a capsule and recording a precompile outage carry no signature, but a relay that turned them away
  // could keep a release from being recorded or an outage from counting: they are safety actions too.
  if (contract === "vault" && PROTECT.has(functionName)) return "protect";
  // The owner's veto of a recovery attempt, and recording its outcome, are safety actions like a capsule's.
  if (contract === "recoveryVault" && RECOVERY_PROTECT.has(functionName)) return "protect";
  if (RELAY_CALLS[contract][functionName]?.signer === null) return "unsigned";
  return "signed";
}

const ABIS: Record<RelayContract, Abi> = {
  registry: mizuhikiRegistryAbi,
  vault: capsuleVaultAbi,
  anchorBook: anchorBookAbi,
  shopEscrow: shopEscrowAbi,
  escrowAddresses: escrowDepositAddressesAbi,
  recoveryVault: recoveryVaultAbi,
};

const RELAY_CONTRACTS: readonly RelayContract[] = [
  "registry",
  "vault",
  "anchorBook",
  "shopEscrow",
  "recoveryVault",
  "escrowAddresses",
];

export function relayContractOf(address: string): RelayContract | undefined {
  const a = address.toLowerCase();
  return RELAY_CONTRACTS.find((k) => CONTRACTS[k].toLowerCase() === a);
}

export interface RelayCall {
  contract: RelayContract;
  to: Address;
  functionName: string;
  /** The account whose signature authorises the call, or null for an unsigned call. */
  signer: Address | null;
  data: Hex;
}

/** Read a call back out of its calldata and check the relay carries it. Throws REFUSED with the reason otherwise. */
export function parseRelayCall(to: string, data: string): RelayCall {
  const contract = relayContractOf(to);
  if (!contract) throw new ChainError("REFUSED", "The relay carries calls to Mizuhiki's contracts only.");
  if (!/^0x(?:[0-9a-fA-F]{2})+$/.test(data) || data.length < 10)
    throw new ChainError("REFUSED", "The call data is not hex.");
  let decoded: { functionName: string; args: readonly unknown[] | undefined };
  try {
    const d = decodeFunctionData({ abi: ABIS[contract], data: data as Hex });
    decoded = { functionName: d.functionName, args: d.args };
  } catch {
    throw new ChainError("REFUSED", "The call data does not match the contract.");
  }
  const rule = RELAY_CALLS[contract][decoded.functionName];
  if (!rule) throw new ChainError("REFUSED", `The relay does not carry ${decoded.functionName}.`);
  // Re-encode what was decoded: a call with trailing bytes or a non-canonical encoding is refused.
  const canonical = encodeFunctionData({
    abi: ABIS[contract],
    functionName: decoded.functionName,
    args: decoded.args ?? [],
  });
  if (canonical.toLowerCase() !== data.toLowerCase())
    throw new ChainError("REFUSED", "The call data is not in canonical form.");
  let signer: Address | null = null;
  if (rule.signer) {
    const fn = (
      ABIS[contract] as readonly { type: string; name?: string; inputs?: readonly { name: string }[] }[]
    ).find((f) => f.type === "function" && f.name === decoded.functionName);
    const i = fn?.inputs?.findIndex((x) => x.name === rule.signer) ?? -1;
    const v = i >= 0 ? decoded.args?.[i] : undefined;
    if (typeof v !== "string") throw new ChainError("REFUSED", "The call names no signer.");
    try {
      signer = getAddress(v);
    } catch {
      throw new ChainError("REFUSED", "The call names no valid signer.");
    }
  }
  return { contract, to: CONTRACTS[contract], functionName: decoded.functionName, signer, data: data as Hex };
}

/** The name of a contract error from its revert data, against our contracts' errors. */
export function contractErrorName(data: Hex): string | undefined {
  try {
    return decodeErrorResult({
      abi: [
        ...mizuhikiRegistryAbi,
        ...capsuleVaultAbi,
        ...anchorBookAbi,
        ...shopEscrowAbi,
        ...recoveryVaultAbi,
        ...escrowDepositAddressesAbi,
      ].filter((x) => x.type === "error"),
      data,
    }).errorName;
  } catch {
    return undefined;
  }
}

export interface RelayResult {
  /** A native hash (64 hex) for a hybrid-signed cross-VM call; a 0x hash from a relay that still sends EVM. */
  txHash: string;
  blockNumber: bigint;
  gasUsed: bigint;
  /** The account that sent it (Mizuhiki's relay): qor1… on the native lane, 0x… on the EVM lane. */
  from: string;
  lane: "native" | "evm";
}

export { configureRelay, setRelayToken, relayEndpoint, type RelayToken } from "./hooks";

/** How long the browser watches a relayed transaction for its receipt. */
const RECEIPT_WAIT_MS = 120_000;
const unknown = (txHash?: string) =>
  new ChainError(
    "NETWORK",
    txHash
      ? "Mizuhiki's relay sent this step, but QoreChain has not confirmed it yet. It may still go through."
      : "No answer from Mizuhiki's relay. This step may still go through.",
    { moved: "unknown", detail: txHash ? "UNCONFIRMED" : "NO_ANSWER", ...(txHash ? { txHash } : {}) },
  );

/** The contract's action counter for a signer, or undefined for an unsigned call or a failed read. */
async function nonceOf(call: { to: Address; data: Hex }): Promise<bigint | undefined> {
  let parsed: RelayCall;
  try {
    parsed = parseRelayCall(call.to, call.data);
  } catch {
    return undefined;
  }
  if (!parsed.signer) return undefined;
  const v: unknown = await publicClient()
    .readContract({ address: parsed.to, abi: ABIS[parsed.contract], functionName: "nonceOf", args: [parsed.signer] })
    .catch(() => undefined);
  return typeof v === "bigint" ? v : undefined;
}

/**
 * How long the browser gives the relay, answer and receipt together, for a name claim. Short on purpose: a relay that
 * holds a claim back learns the name, and the person's own copy of the claim must land before the relay could claim
 * it for itself (MizuhikiRegistry.MIN_COMMIT_AGE after its own fresh reservation), so the question comes quickly.
 */
export const NAME_CLAIM_RELAY_MS = 15_000;
export const isNameClaim = (call: { to: Address; data: Hex }): boolean => {
  try {
    const c = parseRelayCall(call.to, call.data);
    return c.contract === "registry" && (c.functionName === "register" || c.functionName === "claimName");
  } catch {
    return false;
  }
};

/**
 * Hand a call signed by `account` to the relay, then read its receipt from QoreChain here: the relay's word is not
 * taken for it. Nothing is sent if the contract would refuse it, and the relay pays the fee. `account` null sends
 * without a session, which the relay takes only for a name reservation (an unsigned commitment that reveals nothing).
 */
export async function relaySubmit(account: string | null, call: { to: Address; data: Hex }): Promise<RelayResult> {
  try {
    return await relaySubmitOnce(account, call);
  } catch (e) {
    // Whatever goes wrong on the way, the owner hears it as the relay not delivering, never as a dead end: a relay
    // that broke its own sign-in, or any page it answers with, still leads to the question whether to send it
    // themselves (security review, 2026-11-30).
    if (e instanceof ChainError) throw e;
    throw unknown();
  }
}

/** A session for the relay within the time the relay has: failing that, nothing was sent and the owner is asked. */
async function sessionWithin(get: RelayToken, account: string, fresh: boolean, ms: number): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      get(account, fresh),
      new Promise<never>((_, no) => {
        timer = setTimeout(() => no(new Error("timeout")), Math.max(1000, ms));
      }),
    ]);
  } catch {
    throw new ChainError("REFUSED", "Mizuhiki's relay could not start a session for this step. Nothing was sent.", {
      detail: "NO_SESSION",
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function relaySubmitOnce(account: string | null, call: { to: Address; data: Hex }): Promise<RelayResult> {
  const url = relayEndpoint();
  if (!url) throw new ChainError("NETWORK", "No relay is configured.");
  const getToken = relayTokenGetter();
  if (account && !getToken) throw new ChainError("REFUSED", "Unlock Mizuhiki on this device first. Nothing was sent.");
  const before = await nonceOf(call);
  const claim = isNameClaim(call);
  const startedAt = Date.now();
  const budget = claim ? NAME_CLAIM_RELAY_MS : 90_000;

  const ask = async (fresh: boolean) => {
    const token =
      account && getToken
        ? await sessionWithin(getToken, account, fresh, budget - (Date.now() - startedAt))
        : undefined;
    try {
      return await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ to: call.to, data: call.data }),
        signal: AbortSignal.timeout(Math.max(1000, budget - (Date.now() - startedAt))),
      });
    } catch {
      // A request that went out may have been taken even though no answer came back.
      throw unknown();
    }
  };
  let res = await ask(false);
  if (res.status === 401 && account) res = await ask(true); // the session ended: sign in again, once
  const body = (await res.json().catch(() => ({}))) as {
    txHash?: string;
    error?: string | { code?: string; message?: string; reason?: string };
  };

  // A relayed step that failed on chain: if the signer's contract nonce moved, the signed step can no longer be used
  // (it was sent another way, or another of the owner's steps went first); which one happened is read on the screen
  // that shows the result.
  const failedOnChain = async (hash: string): Promise<never> => {
    const after = await nonceOf(call);
    if (before !== undefined && after !== undefined && after > before)
      throw new ChainError(
        "FAILED_IN_BLOCK",
        "The relay's copy failed and cost you nothing: this signed step can no longer be used, because it was sent another way or another of your steps went first. Check the result before trying again.",
        { moved: "unknown", txHash: hash },
      );
    throw new ChainError(
      "FAILED_IN_BLOCK",
      "The step failed on chain. Mizuhiki's relay paid the fee; it cost you nothing.",
      {
        txHash: hash,
      },
    );
  };
  const lied = (hash: string, why: string) =>
    new ChainError("REFUSED", `Mizuhiki's relay answered with a transaction that is not this step: ${why}.`, {
      moved: "unknown",
      txHash: hash,
      detail: "LIED",
    });
  const waitMs = claim ? Math.max(1000, budget - (Date.now() - startedAt)) : RECEIPT_WAIT_MS;

  // The relay's native answer (ARCHITECTURE 8s): a hybrid-signed transaction carrying the call. Read on both public
  // nodes here, so the relay's word is not taken for it: exactly this call, run, with its ML-DSA-87 layer.
  if (res.ok && typeof body.txHash === "string" && isNativeHash(body.txHash)) {
    const hash = body.txHash.toUpperCase();
    let tx: CrossVmTx | null;
    try {
      tx = await waitCrossVmTx(hash, waitMs);
    } catch {
      throw unknown(hash);
    }
    if (!tx) throw unknown(hash);
    const wrong = notThisCall(tx, call);
    if (wrong) throw lied(hash, wrong);
    if (tx.code !== 0) return failedOnChain(hash);
    const gas = await getTx(hash)
      .then((r) => (r ? BigInt(r.gas_used) : 0n))
      .catch(() => 0n);
    return { txHash: hash, blockNumber: tx.height, gasUsed: gas, from: tx.sender, lane: "native" };
  }

  // An EVM answer, from a relay that predates the native lane.
  if (res.ok && typeof body.txHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(body.txHash)) {
    const hash = body.txHash as Hex;
    const pub = publicClient();
    let receipt;
    try {
      receipt = await pub.waitForTransactionReceipt({ hash, timeout: waitMs });
    } catch {
      throw unknown(hash);
    }
    const tx = await pub.getTransaction({ hash });
    if (receipt.to?.toLowerCase() !== call.to.toLowerCase() || tx.input.toLowerCase() !== call.data.toLowerCase())
      throw lied(hash, "it calls something else");
    if (receipt.status !== "success") return failedOnChain(hash);
    return {
      txHash: hash,
      blockNumber: receipt.blockNumber,
      gasUsed: receipt.gasUsed,
      from: receipt.from,
      lane: "evm",
    };
  }

  // The rate limiter answers with a plain `error` string; the relay route with an object.
  const e = typeof body.error === "object" ? body.error : {};
  if (e.code === "RELAY_OFF")
    throw new ChainError("REFUSED", "This copy of Mizuhiki runs no relay. Nothing was sent.", { detail: "RELAY_OFF" });
  if (res.status === 503 || res.status === 429)
    // The relay answered that it sent nothing and cannot now: busy, low on test QOR, or a limit reached.
    throw new ChainError("REFUSED", e.message ?? "Mizuhiki's relay is busy. Nothing was sent. Try again later.", {
      detail: e.code ?? "RATE_LIMITED",
    });
  if (e.code === "CONTRACT_REVERT")
    throw new ChainError("CONTRACT_REVERT", revertSentence(e.reason ?? ""), { detail: e.reason ?? "" });
  if (e.code === "SEND_FAILED" || e.code === "CHAIN_UNREACHABLE" || e.code === "RELAY_ERROR")
    throw new ChainError("NETWORK", e.message ?? "Mizuhiki's relay did not send this step. Nothing was sent.", {
      detail: e.code,
    });
  if (res.status >= 500 && !e.code) throw unknown(); // a proxy's error page: the relay's own answer never came
  throw new ChainError(
    res.status >= 500 ? "NETWORK" : "REFUSED",
    e.message ?? "Mizuhiki's relay did not send this step. Nothing was sent.",
    { detail: e.code ?? `HTTP_${String(res.status)}` },
  );
}
