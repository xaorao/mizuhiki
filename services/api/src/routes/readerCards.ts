/**
 * Reader cards (ARCHITECTURE 8s, W8.2): the sealing keys a QoreChain address with no Mizuhiki account made at /open,
 * signed with its wallet. This server only keeps the newest valid card per address and hands it out; every sender's
 * browser checks it again against the address's ML-DSA-87 key on QoreChain before sealing to it.
 *
 *  - GET  /reader-cards/:address   the card in force (404, or `{ card: null }` with `?missing=ok`)
 *  - POST /reader-cards            store a card: verified against the chain here, newer than the one it replaces
 */
import type { FastifyPluginCallback } from "fastify";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { isChainError, isNodesDisagree, isUnreachable, readerCardRecipient, type ReaderCard } from "@mizuhiki/chain";
import { cards, pages, readerCards } from "@mizuhiki/db";
import type { Ctx } from "../server";
import { webOrigins } from "../config";
import { fail, isAddress } from "../lib/http";

const HEX = (n: number) => z.string().regex(new RegExp(`^[0-9a-f]{${n}}$`));

const CardShape = z.object({
  version: z.literal(1),
  chainId: z.string().max(64),
  address: z.string().max(100),
  site: z.string().max(260),
  mlkemKeySha3: HEX(64),
  x25519PublicKey: HEX(64),
  issuedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/),
  mlkemPublicKey: HEX(3136),
  signature: z.object({
    signatureType: z.enum(["ml-dsa-87-hybrid", "secp256k1"]),
    classical: z.object({
      keyType: z.enum(["secp256k1", "eth_secp256k1"]),
      publicKey: z.string().max(200),
      signature: z.string().max(200),
    }),
    pq: z.object({ algorithmId: z.number(), signature: z.string().max(8000) }).optional(),
  }),
});

/** How far ahead of this server's clock a card's time may be (a holder's clock running a little fast). */
const AHEAD_MS = 5 * 60_000;

export const readerCardRoutes =
  (ctx: Ctx): FastifyPluginCallback =>
  (app, _opts, done) => {
    const db = ctx.db;
    const sites = () => webOrigins(ctx.cfg).map((o) => new URL(o).host);

    app.get(
      "/reader-cards/:address",
      { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } },
      async (req, reply) => {
        const { address } = req.params as { address: string };
        const missingOk = (req.query as { missing?: string }).missing === "ok";
        if (!isAddress(address)) return fail(reply, 400, "BAD_ADDRESS", "That is not a QoreChain address.");
        const [row] = await db.select().from(readerCards).where(eq(readerCards.address, address));
        if (!row) return missingOk ? { card: null } : fail(reply, 404, "NO_CARD", "This address has no reader card.");
        return { card: row.card };
      },
    );

    app.post("/reader-cards", { config: { rateLimit: { max: 10, timeWindow: "10 minutes" } } }, async (req, reply) => {
      const b = z.object({ card: CardShape }).safeParse(req.body);
      if (!b.success)
        return fail(
          reply,
          400,
          "BAD_REQUEST",
          "That reader card was incomplete. Nothing was stored.",
          "nothing-stored",
        );
      const card = b.data.card as ReaderCard;
      const address = card.address;
      if (!isAddress(address))
        return fail(
          reply,
          400,
          "BAD_ADDRESS",
          "That is not a QoreChain address. Nothing was stored.",
          "nothing-stored",
        );
      if (Date.parse(card.issuedAt) > Date.now() + AHEAD_MS)
        return fail(
          reply,
          400,
          "BAD_TIME",
          "This card is dated in the future. Check this device's clock and make it again. Nothing was stored.",
          "nothing-stored",
        );
      // A Mizuhiki account reads in its inbox, with the card its own app signed: a reader card would only compete.
      const [page] = await db.select({ a: pages.address }).from(pages).where(eq(pages.address, address));
      const [account] = page
        ? [page]
        : await db.select({ a: cards.address }).from(cards).where(eq(cards.address, address));
      if (account)
        return fail(
          reply,
          409,
          "HAS_ACCOUNT",
          "This address has a Mizuhiki account: what is sealed to it opens in its inbox. Nothing was stored.",
          "nothing-stored",
        );
      try {
        await readerCardRecipient(card, address, sites(), { oneNode: "never" });
      } catch (e) {
        if (isUnreachable(e) || isNodesDisagree(e))
          return fail(
            reply,
            503,
            "CHAIN_UNREACHABLE",
            "QoreChain could not be read just now to check this card. Try again. Nothing was stored.",
            "nothing-stored",
          );
        const why = isChainError(e, "REFUSED") ? (e as Error).message : "This reader card could not be checked.";
        return fail(reply, 400, "BAD_CARD", `${why} Nothing was stored.`, "nothing-stored");
      }
      // Stored only over an older card, in one statement, so two cards sent at once cannot leave the older in force.
      const issuedAt = new Date(card.issuedAt);
      const stored = await db
        .insert(readerCards)
        .values({ address, card, issuedAt, updatedAt: new Date() })
        .onConflictDoUpdate({
          target: readerCards.address,
          set: { card, issuedAt, updatedAt: new Date() },
          setWhere: sql`${readerCards.issuedAt} < excluded.issued_at`,
        })
        .returning({ address: readerCards.address });
      if (stored.length === 0)
        return fail(
          reply,
          409,
          "OLDER_CARD",
          "A newer reader card is already in force for this address. Nothing was stored.",
          "nothing-stored",
        );
      return { card, stored: true };
    });

    done();
  };
