/**
 * What the web app sets once, when a page starts: where the relay is and how to get a session for it, where finished
 * capsules are kept between page loads, and how the person is asked before a step that needs their yes.
 *
 * It holds state and imports nothing, on purpose. The page shell sets these on every page, and importing them from
 * relay.ts, capsules.ts, submit.ts or nodes.ts would load the whole of QoreChain's code (viem, the contract tables,
 * the signing libraries) onto pages that only show text. Those modules read the values from here and re-export the
 * setters, so `@mizuhiki/chain` is unchanged for everyone else; the web app's shell imports `@mizuhiki/chain/hooks`.
 */

/** A signed-in session for an account; `fresh` asks for a new one (after the old one was refused). */
export type RelayToken = (address: string, fresh?: boolean) => Promise<string>;
let relayUrl: string | undefined;
let relayToken: RelayToken | undefined;
/** Where the relay is, and a session getter; with no URL, contract writes go from the signer's own window. */
export function configureRelay(url: string | undefined, token?: RelayToken): void {
  relayUrl = url?.replace(/\/+$/, "");
  if (token) relayToken = token;
}
/** The session getter changes with the unlocked account; the URL does not. */
export function setRelayToken(token: RelayToken | undefined): void {
  relayToken = token;
}
export const relayEndpoint = (): string | undefined => relayUrl;
export const relayTokenGetter = (): RelayToken | undefined => relayToken;

/**
 * Where finished capsules are also kept between page loads (a browser's own storage; the web app sets it). Only
 * two-node reads of a released or cancelled capsule are kept, and a kept entry that does not parse as one is ignored.
 */
export interface FinishedStore {
  get(key: string): string | null;
  set(key: string, value: string): void;
}
let finishedStore: FinishedStore | null = null;
export function configureFinishedCapsules(s: FinishedStore | null): void {
  finishedStore = s;
}
export const finishedCapsuleStore = (): FinishedStore | null => finishedStore;

/** What the owner is told before sending an action from their own account. */
export interface OwnSendQuestion {
  /** The relay's reason, in a sentence. */
  why: string;
  /** "RELAY_OFF" when this copy runs no relay at all; otherwise the relay's code (busy, a limit, no answer...). */
  code: string;
  /** "no": the relay sent nothing. "unknown": it may still have sent it; a second copy cannot take effect twice. */
  sent: "no" | "unknown";
  /** The contract's address (0x...). */
  contract: `0x${string}`;
  functionName: string;
}
type OwnSendAsk = (q: OwnSendQuestion) => Promise<boolean>;
let askOwnSend: OwnSendAsk | undefined;
/** Asks the owner; resolves true only on an explicit yes. Unset (scripts), the relay's refusal stands. */
export function setOwnSendConsent(ask: OwnSendAsk | undefined): void {
  askOwnSend = ask;
}
export const ownSendConsent = (): OwnSendAsk | undefined => askOwnSend;

type OneNodeAsk = (q: { missing: string }) => Promise<boolean>;
let askOneNode: OneNodeAsk | undefined;
/** Asks the person whether to go on with one node; resolves true only on a clear yes. Unset: refuse. */
export function setOneNodeConsent(ask: OneNodeAsk | undefined): void {
  askOneNode = ask;
}
export const oneNodeConsent = (): OneNodeAsk | undefined => askOneNode;
