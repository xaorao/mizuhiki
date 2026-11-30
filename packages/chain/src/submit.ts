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
import { explainEvmError, publicClient, signAction, writeContract, type SignedAction } from "./evm";
import type { Signer } from "./native";
import { isNameClaim, parseRelayCall, relayClassOf, relayEndpoint, relaySubmit } from "./relay";
import { bitsOf, mapSlot, noteWriteBlock, snapshot } from "./nodes";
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
const OFFER_WHEN_NOT_SENT = new Set([
  "RELAY_OFF",
  "RELAY_LOW",
  "BUSY",
  "CAP",
  "ACCOUNT_CAP",
  "IP_CAP",
  "RATE_LIMITED",
  "NO_SESSION",
]);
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

/** CapsuleVault's `lastCheckIn` mapping (capsules.ts VAULT_SLOTS; pinned by test/layout.test.ts). */
const LAST_CHECK_IN_SLOT = 4n;

/**
 * The relay's two final answers to a check-in, checked on QoreChain (security review, 2026-11-30): a relay that said
 * "you checked in recently" or "nothing needs it" to every check-in could otherwise stop an owner's quiet clock from
 * ever restarting, until the capsule opened. "Recently" is believed only when both nodes show a check-in under an hour
 * ago. "Not needed" is never believed: the app checks in only for an owner it has seen holding an armed "if I go
 * quiet" capsule on chain, so it contradicts what this device has already read.
 */
async function checkInAnswerHolds(signer: Owner, detail: string): Promise<boolean> {
  if (detail !== "RECENT") return false;
  const snap = await snapshot();
  const last = bitsOf(await snap.storage(CONTRACTS.vault, mapSlot("address", signer.evm, LAST_CHECK_IN_SLOT)), 0, 8);
  return last > 0n && snap.time - last < 3600n;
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

/**
 * Send a name reservation (MizuhikiRegistry.commit) through the relay without a session: it carries no signature and
 * reveals nothing, so it can go out before the account has a key on chain (sign-up reserves the name as soon as it is
 * chosen). Throws when no relay is configured or it refuses; the caller then reserves later, signed in.
 */
export async function submitCommit(call: { to: Address; data: Hex }): Promise<Submitted> {
  if (!relayEndpoint()) throw new ChainError("REFUSED", "This copy of Mizuhiki runs no relay. Nothing was sent.");
  const r = await relaySubmit(null, call);
  noteWriteBlock(r.blockNumber);
  return { txHash: r.txHash, blockNumber: r.blockNumber, gasUsed: r.gasUsed, via: "relay" };
}

/** Send one contract write that carries the signer's own ML-DSA-87 signature in its arguments. */
export async function submitCall(
  signer: Owner,
  args: WriteArgs,
  resign?: () => Promise<WriteArgs>,
): Promise<Submitted> {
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
    } catch (thrown) {
      let e =
        thrown instanceof ChainError
          ? thrown
          : new ChainError("NETWORK", "No answer from Mizuhiki's relay. This step may still go through.", {
              moved: "unknown",
              detail: "NO_ANSWER",
            });
      const d = e.detail ?? "";
      // A capsule owner's safety actions and a name claim: no answer short of delivery is final. A relay that turned
      // these away could open a capsule or take the name, so the browser asks the contract and offers the own send.
      const protect = isProtect(args.address, data) || isNameClaim({ to: args.address, data });
      let sent: "no" | "unknown" | undefined = OFFER_WHEN_NOT_SENT.has(d)
        ? "no"
        : OFFER_WHEN_UNKNOWN.has(d) || (protect && d === "IN_FLIGHT")
          ? "unknown"
          : undefined;
      if (d === "NOT_NEEDED" || d === "RECENT") {
        // The relay's final answers to a check-in stand only when QoreChain bears them out (checkInAnswerHolds).
        if (await checkInAnswerHolds(signer, d)) throw e;
        sent = "no";
        e = new ChainError(
          "REFUSED",
          d === "RECENT"
            ? "Mizuhiki's relay said you checked in within the hour, but QoreChain shows no check-in that recent."
            : "Mizuhiki's relay said this check-in is not needed, but this device has seen your capsule waiting on one.",
          { detail: "DISPUTED" },
        );
      } else if (!sent && (e.code === "CONTRACT_REVERT" || e.code === "FAILED_IN_BLOCK" || protect)) {
        // A refusal is believed only when the contract itself agrees: the browser asks it directly. That covers a relay
        // that says "the contract refuses" falsely, and, for a capsule owner's safety actions, any other reason it
        // gives. A relayed step that failed on chain is checked too: a relay could send it with too little gas.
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
  // The person may have taken a while to answer: the own copy is signed again with a fresh deadline, for the same
  // action counter, so it cannot have expired and still only one of the two copies can ever take effect.
  return sendOwnOnce(signer, resign ? await resign() : args);
}

/**
 * Sign one action for `owner` and send it: `call` without its last two arguments (the deadline and the signature,
 * which every signed function of our contracts takes last) and the action's hash (evm.ts Action).
 */
export async function sendSigned(
  owner: Owner,
  call: { address: Address; abi: Abi | readonly unknown[]; functionName: string; args: readonly unknown[] },
  actionHash: Hex,
): Promise<Submitted> {
  const first = await signAction(owner, call.address, call.abi as never, actionHash);
  const withSig = (s: SignedAction): WriteArgs => ({ ...call, args: [...call.args, s.deadline, s.signature] });
  return submitCall(owner, withSig(first), async () => {
    const again = await signAction(owner, call.address, call.abi as never, actionHash);
    if (again.nonce !== first.nonce)
      throw new ChainError(
        "REFUSED",
        "This step can no longer be sent: it went through another way, or another of your steps went first. Check the result before trying again.",
        { detail: "NONCE_MOVED" },
      );
    return withSig(again);
  });
}
