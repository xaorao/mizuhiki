/**
 * Sign In With QoreChain sessions. The server issues a nonce and the exact
 * message; the owner's device signs it (secp256k1 + ML-DSA-87); the server
 * verifies against the key registered on chain and returns a short-lived token.
 * Only the token's SHA-256 is stored.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  createSiwqMessage,
  parseSiwqMessage,
  verifyMessage,
  verifySiwq,
  type MessageSignature,
  type SiwqSignature,
} from "@qorechain/qoresign";
import { NETWORK } from "@mizuhiki/chain";
import { and, eq, gt, lt } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import type { Db } from "@mizuhiki/db";
import { accounts, authNonces, sessions } from "@mizuhiki/db";
import { pqKeyOf } from "./chainreads";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export async function issueChallenge(
  db: Db,
  address: string,
  origin: string,
): Promise<{ message: string; nonce: string }> {
  const url = new URL(origin);
  const nonce = randomBytes(16).toString("hex");
  const issuedAt = new Date();
  const message = createSiwqMessage({
    domain: url.host,
    scheme: url.protocol.replace(":", ""),
    address,
    statement: "Sign in to Mizuhiki. This proves you hold this account's keys. It costs nothing and sends nothing.",
    uri: origin,
    version: "1",
    chainId: NETWORK.chainId,
    nonce,
    issuedAt: issuedAt.toISOString(),
    expirationTime: new Date(issuedAt.getTime() + 5 * 60_000).toISOString(),
  });
  await db.delete(authNonces).where(lt(authNonces.expiresAt, new Date()));
  await db.insert(authNonces).values({ nonce, address, message, expiresAt: new Date(issuedAt.getTime() + 5 * 60_000) });
  return { message, nonce };
}

export class AuthError extends Error {}

export async function completeSignIn(
  db: Db,
  args: { nonce: string; signature: SiwqSignature; origin: string; sessionHours: number },
): Promise<{ token: string; address: string; expiresAt: Date }> {
  // One use only, whatever the outcome: taken and deleted in one statement, so two answers cannot both use it.
  const row = await takeNonce(db, args.nonce);
  if (!row) throw new AuthError("This sign-in request expired. Please try again.");
  // A challenge made on one of our sites and answered from another: say so, rather than blame the keys.
  if (parseSiwqMessage(row.message).domain !== new URL(args.origin).host)
    throw new AuthError("This sign-in was started on a different Mizuhiki site. Start again here.");
  const key = await keyFor(row.address);
  if (!key.registered || !key.publicKey) throw new AuthError("This account has no post-quantum key on chain yet.");
  if (!key.possessionProven)
    throw new AuthError("This account has not proven it holds its post-quantum key on chain, so it cannot sign in.");
  try {
    verifySiwq({
      message: row.message,
      signature: args.signature,
      domain: new URL(args.origin).host,
      nonce: row.nonce,
      chainId: NETWORK.chainId,
      pqPublicKey: key.publicKey,
      requirePq: true,
    });
  } catch {
    throw new AuthError("The signature did not match this account's keys.");
  }
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + args.sessionHours * 3600_000);
  await db.insert(sessions).values({ tokenHash: sha(token), address: row.address, expiresAt });
  await db
    .insert(accounts)
    .values({ address: row.address })
    .onConflictDoUpdate({ target: accounts.address, set: { lastSeen: new Date() } });
  return { token, address: row.address, expiresAt };
}

/**
 * Sign-in with a wallet's message signature (QoreSign message-signing-v1: QoreX `signArbitrary`, the SDK's
 * `signMessage`), for collecting what was sealed to an address at /open (W7.3). The message is one plain sentence,
 * since QoreX signs readable text only; it names the site, the address, a one-time nonce and when it stops being
 * valid. Both halves are checked: the classical key must control the address, and the ML-DSA-87 half must verify
 * under the key registered on chain for it, as for SIWQ.
 */
export async function issueMessageChallenge(
  db: Db,
  address: string,
  origin: string,
): Promise<{ message: string; nonce: string }> {
  const nonce = randomBytes(16).toString("hex");
  const until = new Date(Date.now() + 5 * 60_000);
  const host = new URL(origin).host;
  const message = `Sign in to Mizuhiki at ${host} as ${address} to collect what was sealed to this address. Sign this only on ${host}. One-time code ${nonce}, valid until ${until.toISOString().slice(0, 19)}Z. It lets that page list what is waiting for you and nothing else; it costs nothing and sends nothing.`;
  await db.delete(authNonces).where(lt(authNonces.expiresAt, new Date()));
  await db.insert(authNonces).values({ nonce, address, message, expiresAt: until });
  return { message, nonce };
}

export async function completeMessageSignIn(
  db: Db,
  args: { nonce: string; signature: MessageSignature; origin: string; sessionHours: number },
): Promise<{ token: string; address: string; expiresAt: Date }> {
  const row = await takeNonce(db, args.nonce);
  if (!row) throw new AuthError("This sign-in request expired. Please try again.");
  if (!row.message.startsWith(`Sign in to Mizuhiki at ${new URL(args.origin).host} as `))
    throw new AuthError("This sign-in was started on a different Mizuhiki site. Start again here.");
  const key = await keyFor(row.address);
  if (!key.registered || !key.publicKey)
    throw new AuthError(
      "This address has no post-quantum key on QoreChain yet. Send one transaction from your QoreChain wallet first.",
    );
  if (!key.possessionProven)
    throw new AuthError(
      "This address has not proven it holds its post-quantum key on QoreChain, so it cannot sign in.",
    );
  if (!args.signature.pq)
    throw new AuthError(
      "This wallet signed with its classical key only. Use a wallet that adds the ML-DSA-87 half, such as QoreX.",
    );
  try {
    verifyMessage({
      chainId: NETWORK.chainId,
      signer: row.address,
      data: row.message,
      signature: args.signature,
      pqPublicKey: key.publicKey,
      requirePq: true,
    });
  } catch {
    throw new AuthError("The signature did not match this address's keys on QoreChain.");
  }
  // A collect session: it lists what waits for the address and nothing else, for 15 minutes (see `collectAddress`).
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + COLLECT_MINUTES * 60_000);
  await db.insert(sessions).values({ tokenHash: sha(token), address: row.address, expiresAt, scope: "collect" });
  return { token, address: row.address, expiresAt };
}

const COLLECT_MINUTES = 15;

/** Take a sign-in nonce: returned and deleted in one statement, or undefined when unknown or expired. */
async function takeNonce(db: Db, nonce: string) {
  const [row] = await db.delete(authNonces).where(eq(authNonces.nonce, nonce)).returning();
  return row && row.expiresAt > new Date() ? row : undefined;
}

/** The account's ML-DSA-87 key on chain; a chain or address problem is a sign-in failure, not a server error. */
async function keyFor(address: string) {
  try {
    return await pqKeyOf(address);
  } catch {
    throw new AuthError("This account's key could not be read on QoreChain just now. Try again.");
  }
}

/** The address of a session of either kind: the account's own, or a collect session from /open (W7.3). */
export async function collectAddress(db: Db, req: FastifyRequest): Promise<string | undefined> {
  return (await sessionRow(db, req))?.address;
}

async function sessionRow(db: Db, req: FastifyRequest) {
  const h = req.headers.authorization;
  if (!h?.startsWith("Bearer ")) return undefined;
  const token = h.slice(7).trim();
  if (token.length < 20) return undefined;
  const [row] = await db
    .select()
    .from(sessions)
    .where(and(eq(sessions.tokenHash, sha(token)), gt(sessions.expiresAt, new Date())));
  return row;
}

/** The signed-in address for a request, or undefined. Only an account's own (SIWQ) session counts here. */
export async function sessionAddress(db: Db, req: FastifyRequest): Promise<string | undefined> {
  const row = await sessionRow(db, req);
  return row?.scope === "full" ? row.address : undefined;
}

export async function endSession(db: Db, req: FastifyRequest): Promise<void> {
  const h = req.headers.authorization;
  if (!h?.startsWith("Bearer ")) return;
  await db.delete(sessions).where(eq(sessions.tokenHash, sha(h.slice(7).trim())));
}
