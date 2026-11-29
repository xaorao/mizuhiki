/**
 * Every contract write the product makes goes through `submitCall`. With a relay configured (the web app), the call
 * is signed here and sent by Mizuhiki's relay account, so the owner's account never holds an EVM window (ARCHITECTURE
 * 8j). When the relay answers that it sent nothing and cannot (this copy runs none, it is busy or low on test QOR, or a
 * limit is reached), the owner is asked, with the cost and the risk, whether to send that one action itself, from a
 * window opened for exactly that action and closed after; never without that yes. Without a relay configured (scripts
 * and tests), calls go from the signer's own session window.
 */
import { encodeFunctionData, type Abi, type Address, type Hex } from "viem";
import { CONTRACTS } from "./deployment";
import { ChainError } from "./errors";
import { explainEvmError, publicClient, writeContract } from "./evm";
import type { Signer } from "./native";
import { parseRelayCall, relayClassOf, relayEndpoint, relaySubmit } from "./relay";
import { noteWriteBlock } from "./nodes";
import { closeWindow, openWindow, readWindow, windowCovers, type EvmWindow } from "./window";

export type Owner = Signer & { evm: Address };

/** Fee budget per contract action, in uqor: ~300k gas used; the window counts gas limit x fee cap. */
export const PER_ACTION_UQOR = 150_000n;

/** Make sure a window is open that covers `txs` more actions on our contracts; open one if not (scripts, tests). */
export async function ensureWindow(owner: Owner, txs = 1, onOpen?: (w: EvmWindow) => void): Promise<EvmWindow> {
  const targets = [CONTRACTS.registry, CONTRACTS.vault, CONTRACTS.anchorBook];
  const w = await readWindow(owner.address);
  if (windowCovers(w, targets, txs, PER_ACTION_UQOR * BigInt(txs))) return w;
  if (w.found && w.live) await closeWindow(owner);
  const opened = await openWindow(owner, { minutes: 120, maxTxs: 20, maxValueUqor: PER_ACTION_UQOR * 20n, targets });
  onOpen?.(opened.window);
  return opened.window;
}

export interface Submitted {
  txHash: Hex;
  blockNumber: bigint;
  gasUsed: bigint;
  /** "relay": sent by Mizuhiki's relay, at no cost to the signer; "own": from the signer's own window. */
  via: "relay" | "own";
}

type WriteArgs = { address: Address; abi: Abi | readonly unknown[]; functionName: string; args: readonly unknown[] };

/** The relay's answers that mean "nothing was sent, and it cannot send now": the owner may send it instead. */
/**
 * The relay's answers after which the owner may send the step themselves. "no": it said it sent nothing and cannot
 * now. "unknown": it did not deliver (no answer, not confirmed, a failed send, or an answer that was not this step);
 * sending the same signed step again is still safe, because the contract's nonce lets only one copy take effect.
 */
const OFFER_WHEN_NOT_SENT = new Set(["RELAY_OFF", "RELAY_LOW", "BUSY", "CAP", "ACCOUNT_CAP", "IP_CAP", "RATE_LIMITED"]);
const OFFER_WHEN_UNKNOWN = new Set([
  "NO_ANSWER",
  "UNCONFIRMED",
  "LIED",
  "SEND_FAILED",
  "CHAIN_UNREACHABLE",
  "RELAY_ERROR",
]);
/** A capsule owner's safety action (check in, refuse a release, cancel, release now)? */
function isProtect(to: Address, data: Hex): boolean {
  try {
    const c = parseRelayCall(to, data);
    return relayClassOf(c.contract, c.functionName) === "protect";
  } catch {
    return false;
  }
}

/** The contract's own refusal of this call from the signer's address, or null if it would accept it. */
async function refusedByContract(signer: Owner, args: WriteArgs): Promise<ChainError | null> {
  try {
    await publicClient().simulateContract({ ...args, account: signer.evm } as never);
    return null;
  } catch (e) {
    const err = explainEvmError(e);
    return err.code === "CONTRACT_REVERT" ? err : null;
  }
}

/** Set once the API answered that it runs no relay at all: later actions skip asking it. */
let relayOff = false;

/** What the owner is told before sending an action from their own account. */
export interface OwnSendQuestion {
  /** The relay's reason, in a sentence. */
  why: string;
  /** "RELAY_OFF" when this copy runs no relay at all; otherwise the relay's code (busy, a limit, no answer...). */
  code: string;
  /** "no": the relay sent nothing. "unknown": it may still have sent it; a second copy cannot take effect twice. */
  sent: "no" | "unknown";
  contract: Address;
  functionName: string;
}
/** Asks the owner; resolves true only on an explicit yes. Unset (scripts), the relay's refusal stands. */
let askOwnSend: ((q: OwnSendQuestion) => Promise<boolean>) | undefined;
export function setOwnSendConsent(ask: ((q: OwnSendQuestion) => Promise<boolean>) | undefined): void {
  askOwnSend = ask;
}

/**
 * Send one action from the owner's own account through a window opened for exactly this action: one transaction,
 * this contract only, one action's fee, about two minutes, closed again if anything is left of it.
 */
async function sendOwnOnce(signer: Owner, args: WriteArgs): Promise<Submitted> {
  // First: would the contract take it (it may have landed already)? A refused step opens no window and costs nothing.
  try {
    await publicClient().simulateContract({ ...args, account: signer.evm } as never);
  } catch (e) {
    throw explainEvmError(e);
  }
  const w = await readWindow(signer.address);
  if (!windowCovers(w, [args.address], 1, PER_ACTION_UQOR)) {
    if (w.found && w.live) await closeWindow(signer);
    await openWindow(signer, { minutes: 2, maxTxs: 1, maxValueUqor: PER_ACTION_UQOR, targets: [args.address] });
  }
  try {
    const r = await writeContract(signer, args as never);
    noteWriteBlock(r.blockNumber);
    return { ...r, via: "own" };
  } finally {
    const after = await readWindow(signer.address).catch(() => null);
    if (after?.live && after.remainingTxs > 0n) await closeWindow(signer).catch(() => undefined);
  }
}

/** Send one contract write that carries the signer's own ML-DSA-87 signature in its arguments. */
export async function submitCall(signer: Owner, args: WriteArgs): Promise<Submitted> {
  if (!relayEndpoint()) {
    await ensureWindow(signer, 1);
    const r = await writeContract(signer, args as never);
    noteWriteBlock(r.blockNumber);
    return { ...r, via: "own" };
  }
  let refusal = new ChainError("REFUSED", "This copy of Mizuhiki runs no relay. Nothing was sent.", {
    detail: "RELAY_OFF",
  });
  let offered: "no" | "unknown" = "no";
  if (!relayOff) {
    const data = encodeFunctionData({ abi: args.abi as Abi, functionName: args.functionName, args: args.args });
    try {
      const r = await relaySubmit(signer.address, { to: args.address, data });
      noteWriteBlock(r.blockNumber);
      return { txHash: r.txHash, blockNumber: r.blockNumber, gasUsed: r.gasUsed, via: "relay" };
    } catch (e) {
      if (!(e instanceof ChainError)) throw e;
      const d = e.detail ?? "";
      const protect = isProtect(args.address, data);
      let sent: "no" | "unknown" | undefined = OFFER_WHEN_NOT_SENT.has(d)
        ? "no"
        : OFFER_WHEN_UNKNOWN.has(d) || (protect && d === "IN_FLIGHT")
          ? "unknown"
          : undefined;
      // A refusal is believed only when the contract itself agrees: the browser asks it directly. That covers a relay
      // that says "the contract refuses" falsely, and, for a capsule owner's safety actions, any other reason it gives.
      // The relay's own final answers to a check-in (nothing to protect, or done within the hour) stand as they are.
      const final = d === "NOT_NEEDED" || d === "RECENT";
      // A relayed step that failed on chain is checked too: a relay could send it with too little gas on purpose.
      if (!sent && !final && (e.code === "CONTRACT_REVERT" || e.code === "FAILED_IN_BLOCK" || protect)) {
        const own = await refusedByContract(signer, args);
        // A step that failed on chain keeps the relay's account of it (it says why it can no longer be used).
        if (own) throw e.code === "FAILED_IN_BLOCK" ? e : own;
        sent = e.moved === "unknown" ? "unknown" : "no";
      }
      // Every other answer stands: another account's action, a call the relay does not carry, a refusal or failure
      // the contract confirms.
      if (!sent) throw e;
      if (d === "RELAY_OFF") relayOff = true;
      refusal =
        e.code === "CONTRACT_REVERT"
          ? new ChainError(
              "REFUSED",
              "Mizuhiki's relay said the contract refuses this step, but the contract accepts it.",
              {
                detail: "DISPUTED",
              },
            )
          : e;
      offered = sent;
    }
  }
  // Sending it from the owner's own account opens a short window a classical key could use: only on a clear yes.
  const yes = askOwnSend
    ? await askOwnSend({
        why: refusal.message,
        code: refusal.detail ?? refusal.code,
        sent: offered,
        contract: args.address,
        functionName: args.functionName,
      })
    : false;
  if (!yes) throw refusal;
  return sendOwnOnce(signer, args);
}
