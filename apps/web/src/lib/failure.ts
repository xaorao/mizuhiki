/**
 * Turning a caught error into words a person can act on. Our own errors already carry such words and pass
 * through; a network failure is named as one (never as "sealing failed" or "your input was wrong"), and blamed on the
 * device's connection only when the device is offline; anything
 * else, such as a library's raw TypeError, gets the caller's fallback instead of its internal message.
 */
import { isChainError, isUnreachable } from "@mizuhiki/chain";
import { MizuhikiError } from "@mizuhiki/core";
import { ApiFailure } from "@/lib/api";
import { OFFLINE_TEXT, UNREACHABLE_TEXT, deviceOffline } from "./networkWords";

export { OFFLINE_TEXT, UNREACHABLE_TEXT } from "./networkWords";

/** For a payment whose outcome is not known: never claim money did or did not move. */
export const PAY_UNKNOWN_TEXT =
  "The payment did not finish here. Look at your wallet's history before paying again: if no new payment is there, no money moved.";

const RAW = ["TypeError", "RangeError", "SyntaxError", "ReferenceError", "AbortError", "DOMException"];
/** Errors this app throws with a person-facing message, whose names would otherwise look like a library's. */
const OURS = new Set(["RoomError"]);

export function failureText(e: unknown, fallback: string): string {
  // A device that is offline is the real cause of whatever failed, so it is said first, before any other wording.
  if (deviceOffline()) return OFFLINE_TEXT;
  if (e instanceof ApiFailure || e instanceof MizuhikiError || isChainError(e)) return e.message;
  // Online, yet a read got no answer: Mizuhiki's server or a QoreChain node, not the person's connection.
  if (isUnreachable(e)) return UNREACHABLE_TEXT;
  // Our own errors carry words meant for people; a library's (TypeError, QoreSignError, ZodError...) do not.
  if (
    e instanceof Error &&
    e.message &&
    (OURS.has(e.name) || (!RAW.includes(e.name) && !/^[A-Z][a-zA-Z]+Error$/.test(e.name)))
  )
    return e.message;
  return fallback;
}
