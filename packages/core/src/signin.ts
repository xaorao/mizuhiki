/**
 * The check made before signing a "Sign in with QoreChain" message our server sent. The message comes from the server,
 * so a server that was taken over could send a sign-in for another site, another account or another chain and replay
 * the signature there. The keys sign only a message for this site, this account, this chain and this challenge, and
 * only while it is fresh.
 */
import { parseSiwqMessage } from "@qorechain/qoresign";
import { CHAIN_ID } from "./seal";
import { MizuhikiError } from "./errors";

export interface SignInExpectation {
  /** The host the person is signed in on, e.g. `mizuhiki-app.vercel.app` (`location.host` in a browser). */
  host: string;
  address: string;
  nonce: string;
  now?: number;
}

export function checkSignInMessage(message: string, want: SignInExpectation): void {
  const refuse = (why: string): never => {
    throw new MizuhikiError("SIGN_IN_REFUSED", `Our server sent a sign-in ${why}. Nothing was signed.`, {
      dataState: "nothing-changed",
    });
  };
  let m: ReturnType<typeof parseSiwqMessage>;
  try {
    m = parseSiwqMessage(message);
  } catch {
    return refuse("that could not be read");
  }
  if (m.domain !== want.host) refuse(`for ${m.domain}, not this site`);
  if (m.address !== want.address) refuse("for another account");
  if (m.chainId !== CHAIN_ID) refuse(`for ${m.chainId}, not ${CHAIN_ID}`);
  if (m.nonce !== want.nonce) refuse("for another challenge");
  const now = want.now ?? Date.now();
  const issued = Date.parse(m.issuedAt);
  const expires = m.expirationTime ? Date.parse(m.expirationTime) : NaN;
  if (!Number.isFinite(issued) || issued > now + 5 * 60_000) refuse("dated in the future");
  if (!Number.isFinite(expires) || expires <= now || expires - issued > 15 * 60_000) refuse("that is not short-lived");
}
