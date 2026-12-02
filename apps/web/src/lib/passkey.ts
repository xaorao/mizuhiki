/**
 * Passkey unlock through the WebAuthn PRF extension: the authenticator returns
 * the same 32-byte secret for the same salt on every unlock, and that secret
 * wraps the phrase (core vault). Verified in Chromium with a virtual
 * authenticator (spec section 10, test 8); real phones NOT VERIFIED.
 */
import { fromBase64Url, toBase64Url } from "@mizuhiki/core";

const enc = (s: string) => new TextEncoder().encode(s);

export function passkeysPossible(): boolean {
  return typeof window !== "undefined" && "PublicKeyCredential" in window && window.isSecureContext;
}

function prfOf(cred: PublicKeyCredential): Uint8Array | undefined {
  const ext = cred.getClientExtensionResults() as { prf?: { enabled?: boolean; results?: { first?: BufferSource } } };
  const first = ext.prf?.results?.first;
  if (!first) return undefined;
  return first instanceof ArrayBuffer
    ? new Uint8Array(first)
    : new Uint8Array((first as ArrayBufferView).buffer.slice(0));
}

/**
 * This authenticator cannot give Mizuhiki a secret (no WebAuthn PRF), so its passkeys cannot unlock the account.
 * Not named "...Error": its message is meant for the person (failureText passes it through).
 */
export class PasskeyUnsupported extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PasskeyUnsupported";
  }
}

/**
 * Tell the browser a passkey it just made is not used here, so it can remove it (WebAuthn Signal API, newer
 * Chromium). A web page cannot delete a passkey itself; where the signal is missing or refused, nothing is claimed.
 */
async function signalUnused(credentialId: Uint8Array): Promise<boolean> {
  const pkc = PublicKeyCredential as unknown as {
    signalUnknownCredential?: (o: { rpId: string; credentialId: string }) => Promise<void>;
  };
  if (typeof pkc.signalUnknownCredential !== "function") return false;
  try {
    await pkc.signalUnknownCredential({ rpId: location.hostname, credentialId: toBase64Url(credentialId) });
    return true;
  } catch {
    return false;
  }
}

async function unsupported(credentialId: Uint8Array): Promise<never> {
  const signalled = await signalUnused(credentialId);
  throw new PasskeyUnsupported(
    `This device cannot unlock Mizuhiki with a passkey: its passkeys do not offer the secret Mizuhiki needs (the WebAuthn PRF extension). Keep using your passphrase. ${
      signalled
        ? "Your browser was told that the passkey it just made is not used here, so it can remove it."
        : "If your device now lists a Mizuhiki passkey, it unlocks nothing and you can delete it in your device's passkey settings."
    }`,
  );
}

/** Create a passkey for this account and return its PRF secret. */
export async function createPasskey(args: {
  address: string;
  name: string;
  prfSalt: Uint8Array;
}): Promise<{ credentialId: Uint8Array; secret: Uint8Array }> {
  const cred = (await navigator.credentials.create({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      rp: { name: "Mizuhiki", id: location.hostname },
      user: { id: enc(args.address).slice(0, 64), name: `@${args.name}`, displayName: `Mizuhiki @${args.name}` },
      pubKeyCredParams: [
        { type: "public-key", alg: -7 },
        { type: "public-key", alg: -257 },
      ],
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
      extensions: {
        prf: { eval: { first: args.prfSalt as Uint8Array<ArrayBuffer> } },
      },
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error("No passkey was created.");
  const credentialId = new Uint8Array(cred.rawId);
  const prf = (cred.getClientExtensionResults() as { prf?: { enabled?: boolean } }).prf;
  // The authenticator says it has no PRF (or the browser does not know the extension): no secret will ever come, so
  // the person is told now instead of being asked for their fingerprint a second time for nothing.
  if (!prf || prf.enabled === false) return unsupported(credentialId);
  // Some authenticators only return PRF output on get(), not create().
  const first = prfOf(cred);
  if (first) return { credentialId, secret: first };
  try {
    return { credentialId, secret: await passkeySecret({ credentialId, prfSalt: args.prfSalt }) };
  } catch (e) {
    if (e instanceof DOMException && e.name === "NotAllowedError") throw e;
    return unsupported(credentialId);
  }
}

export async function passkeySecret(args: { credentialId: Uint8Array; prfSalt: Uint8Array }): Promise<Uint8Array> {
  const a = (await navigator.credentials.get({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      rpId: location.hostname,
      allowCredentials: [{ type: "public-key", id: args.credentialId as Uint8Array<ArrayBuffer> }],
      userVerification: "required",
      extensions: {
        prf: { eval: { first: args.prfSalt as Uint8Array<ArrayBuffer> } },
      },
    },
  })) as PublicKeyCredential | null;
  const secret = a ? prfOf(a) : undefined;
  if (!secret) throw new Error("This device's passkeys cannot unlock Mizuhiki. Use your passphrase.");
  return secret;
}

export const passkeyIdFromWrap = (b64: string): Uint8Array => fromBase64Url(b64);
