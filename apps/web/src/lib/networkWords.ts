/**
 * What to say when something did not answer, told apart honestly: this device being offline is the person's to fix;
 * Mizuhiki's server or QoreChain not answering while the device is online is not, so it is never blamed on their
 * connection. Kept apart from api.ts and failure.ts so both can use the same words.
 */

/** The browser itself says it has no network. */
export const OFFLINE_TEXT = "This device is offline. Check your connection, then try again.";

/** Mizuhiki's server did not answer, though the device is online. */
export const SERVER_UNREACHABLE_TEXT =
  "Mizuhiki's server did not answer. If other sites open on this device, the problem is on our side: try again in a minute.";

/** Mizuhiki or QoreChain did not answer (a read that may have gone to either), though the device is online. */
export const UNREACHABLE_TEXT =
  "Mizuhiki or QoreChain did not answer just now. If other sites open on this device, the problem is not yours: try again in a minute.";

/** Whether the browser reports no network at all. */
export const deviceOffline = (): boolean =>
  typeof navigator !== "undefined" && "onLine" in navigator && !navigator.onLine;
