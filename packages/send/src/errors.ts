/**
 * What went wrong when sending, in words a person can act on. Every message says what happened to their data
 * (the same wording as the app: "Nothing was sent.").
 *
 * `kind` tells a program what to do next, and the command line which exit code to use:
 *  - usage:     the input is wrong (a name that cannot exist, nothing to send, a file over the owner's limit)
 *  - not-found: there is no page by that name, or it takes no messages
 *  - refused:   a check failed (the page, the keys or the card do not match QoreChain): do not retry, tell the owner
 *  - retry:     the check could not be made right now (a node or the API did not answer, the nodes disagreed)
 *  - rejected:  the server would not take the sealed item (anti-spam, a closed page)
 *  - unexpected: anything else; the words say nothing was sent, and it is a bug to report
 */
import { MizuhikiError } from "@mizuhiki/core";
import { isChainError, isNodesDisagree, isUnreachable } from "@mizuhiki/chain";

export type SendErrorKind = "usage" | "not-found" | "refused" | "retry" | "rejected" | "unexpected";

export class SendError extends Error {
  readonly kind: SendErrorKind;
  /** "nothing" = nothing left this device; "pieces" = some sealed file pieces were uploaded (they expire within a day). */
  readonly left: "nothing" | "pieces";
  constructor(kind: SendErrorKind, message: string, left: "nothing" | "pieces" = "nothing", options?: ErrorOptions) {
    super(message, options);
    this.name = "SendError";
    this.kind = kind;
    this.left = left;
  }
}

export const isSendError = (e: unknown, kind?: SendErrorKind): e is SendError =>
  e instanceof SendError && (kind === undefined || e.kind === kind);

/** A failed call to the Mizuhiki API, with the words and data state the API gave. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly dataState: string;
  constructor(status: number, code: string, message: string, dataState: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.dataState = dataState;
  }
}

export const OFFLINE_TEXT =
  "Mizuhiki or QoreChain could not be reached. Check the connection and try again. Nothing was sent.";

/**
 * Any error thrown while resolving or sending, as a SendError. Our own errors pass through; the chain's, the core's and
 * the API's are classified; anything else (a library's raw TypeError) gets the caller's fallback instead of its text.
 */
export function asSendError(e: unknown, fallback: string, left: "nothing" | "pieces" = "nothing"): SendError {
  if (e instanceof SendError) return e;
  if (e instanceof DOMException && e.name === "AbortError")
    return new SendError(
      "retry",
      left === "pieces"
        ? "Cancelled. Sealed pieces already uploaded will be deleted within a day."
        : "Cancelled. Nothing left this device.",
      left,
    );
  // The chain's own errors carry the better words; "the nodes disagree" and "no node answered" are reasons to wait.
  if (isChainError(e)) {
    const wait = e.code === "NETWORK" || isNodesDisagree(e);
    return new SendError(wait ? "retry" : "refused", e.message, left, { cause: e });
  }
  // Node's own fetch reports a refused or dropped connection as TypeError("fetch failed").
  if (isUnreachable(e) || (e instanceof TypeError && e.message === "fetch failed"))
    return new SendError("retry", OFFLINE_TEXT, left, { cause: e });
  if (e instanceof ApiError) {
    if (e.status === 0 || e.status >= 500 || e.status === 429)
      return new SendError("retry", e.message, left, { cause: e });
    return new SendError("rejected", e.message, left, { cause: e });
  }
  if (e instanceof MizuhikiError) {
    const kind: SendErrorKind =
      e.code === "NETWORK" ? "retry" : e.code === "FILE_TOO_LARGE" || e.code === "INVALID_INPUT" ? "usage" : "refused";
    return new SendError(kind, e.message, left, { cause: e });
  }
  return new SendError("unexpected", fallback, left, { cause: e });
}
