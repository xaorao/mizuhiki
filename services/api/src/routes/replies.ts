/**
 * Replies to anonymous senders (ARCHITECTURE 8n). Content-blind: it stores sealed reply bytes and a status keyed by the
 * hash of an unguessable id. The id and the key that opens a reply live only in the visitor's private link; the owner's
 * reply is sealed on the owner's device to a key this server never sees.
 *
 *  - GET  /status/:id                     the visitor's status page: what it is, delivered, opened (only if the owner
 *                                         allows), replies
 *  - POST /owner/inbox/:hash/reply        the owner's sealed reply to one anonymous message
 *  - GET  /owner/inbox/:hash/replies      the replies the owner already sent to it
 *  - GET/PUT /owner/reply-settings        whether anonymous senders may see "opened"
 */
import type { FastifyPluginCallback } from "fastify";
import { and, asc, eq, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { STATUS_ID_RE, envelopeFacts, fromBase64Url, isStatusKind, statusIdHash } from "@mizuhiki/core";
import { accounts, blobs, envelopes, replyMessages, replyStatus, type Db } from "@mizuhiki/db";
import type { Ctx } from "../server";
import { sessionAddress } from "../lib/auth";
import { sha256Hex } from "../lib/blobstore";
import { fail, isHash } from "../lib/http";
import { hold } from "../lib/holds";
import { MAX_ENVELOPE_BYTES, SignatureShape } from "./drop";

/** Replies one message may take. A status is not a chat room: this bounds what one link can store. */
export const MAX_REPLIES = 20;

const ReplyBody = z.object({
  envelope: z.string().max(Math.ceil((MAX_ENVELOPE_BYTES * 4) / 3) + 8),
  sig: z.object({
    kind: z.literal("reply"),
    signer: z.string(),
    body: z.object({
      status: z.string().regex(/^[0-9a-f]{64}$/),
      envelope: z.string().regex(/^[0-9a-f]{64}$/),
      inReplyTo: z.string().regex(/^[0-9a-f]{64}$/),
      at: z.iso.datetime(),
    }),
    signature: SignatureShape,
  }),
});

export const replyRoutes =
  (ctx: Ctx): FastifyPluginCallback =>
  (app, _opts, done) => {
    const db = ctx.db;
    const retentionMs = () => ctx.cfg.DROP_RETENTION_DAYS * 86400_000;

    /**
     * What a visitor holding a status link may learn: that it arrived, when the owner opened it (only while the owner
     * allows that), and the owner's sealed replies. Every unknown, malformed or expired id gets the same answer, so
     * the route says nothing about which ids ever existed.
     */
    app.get("/status/:id", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (req, reply) => {
      const gone = () =>
        fail(
          reply,
          404,
          "NO_STATUS",
          "There is nothing at this link. It may have expired: sealed copies are deleted after a while.",
        );
      const { id } = req.params as { id: string };
      if (!STATUS_ID_RE.test(id)) return gone();
      const [st] = await db
        .select()
        .from(replyStatus)
        .where(eq(replyStatus.idHash, statusIdHash(id)));
      if (!st || st.expiresAt < new Date()) return gone();
      const [acct] = await db
        .select({ showOpened: accounts.showOpened })
        .from(accounts)
        .where(eq(accounts.address, st.owner));
      // What the visitor sent, so the page can say "your files" or "your answers": the kind is public metadata the
      // visitor chose themselves, and says nothing about what is inside.
      const [env] = await db.select({ kind: envelopes.kind }).from(envelopes).where(eq(envelopes.hash, st.envelope));
      const shared = acct?.showOpened === true;
      const replies = await db
        .select({ hash: replyMessages.hash, at: replyMessages.createdAt, sig: replyMessages.sig })
        .from(replyMessages)
        .where(eq(replyMessages.idHash, st.idHash))
        .orderBy(asc(replyMessages.createdAt));
      return reply.header("cache-control", "no-store").send({
        kind: env && isStatusKind(env.kind) ? env.kind : "message",
        deliveredAt: st.createdAt.toISOString(),
        expiresAt: st.expiresAt.toISOString(),
        owner: st.owner,
        openedShared: shared,
        // Withheld entirely, not sent as false, while the owner keeps it private.
        ...(shared ? { opened: st.openedAt !== null, openedAt: st.openedAt?.toISOString() ?? null } : {}),
        replies: replies.map((r) => ({ hash: r.hash, at: r.at.toISOString(), sig: r.sig })),
      });
    });

    /** The owner's sealed reply to an anonymous message that came with a status link. */
    app.post(
      "/owner/inbox/:hash/reply",
      {
        bodyLimit: Math.ceil((MAX_ENVELOPE_BYTES * 4) / 3) + 64 * 1024,
        config: { rateLimit: { max: 60, timeWindow: "1 hour" } },
      },
      async (req, reply) => {
        const owner = await sessionAddress(db, req);
        if (!owner)
          return fail(
            reply,
            401,
            "SIGNED_OUT",
            "Unlock Mizuhiki on this device first. Nothing was sent.",
            "nothing-stored",
          );
        const { hash } = req.params as { hash: string };
        if (!isHash(hash)) return fail(reply, 400, "BAD_HASH", "Not an item id. Nothing was sent.", "nothing-stored");
        const b = ReplyBody.safeParse(req.body);
        if (!b.success)
          return fail(
            reply,
            400,
            "BAD_REQUEST",
            "The sealed reply was incomplete. Nothing was sent.",
            "nothing-stored",
          );
        const [st] = await db
          .select()
          .from(replyStatus)
          .where(and(eq(replyStatus.envelope, hash), eq(replyStatus.owner, owner)));
        if (!st || st.expiresAt < new Date())
          return fail(
            reply,
            404,
            "NO_STATUS",
            "This sender did not leave a way to reply, or their link has expired. Nothing was sent.",
            "nothing-stored",
          );
        let bytes: Uint8Array;
        try {
          bytes = fromBase64Url(b.data.envelope);
          if (bytes.length > MAX_ENVELOPE_BYTES) throw new Error("too large");
          envelopeFacts(bytes);
        } catch {
          return fail(reply, 400, "NOT_SEALED", "That is not a sealed envelope. Nothing was sent.", "nothing-stored");
        }
        const replyHash = sha256Hex(bytes);
        const { sig } = b.data;
        if (
          sig.signer !== owner ||
          sig.body.envelope !== replyHash ||
          sig.body.inReplyTo !== hash ||
          sig.body.status !== st.idHash
        )
          return fail(
            reply,
            400,
            "BAD_SIGNATURE",
            "The signature is for a different reply. Nothing was sent.",
            "nothing-stored",
          );
        const until = new Date(Date.now() + retentionMs());
        await ctx.blobs.put(bytes);
        const at = await db.transaction(async (tx) => {
          // Count under a lock on the status, so replies sent at the same moment cannot pass the cap together.
          await tx.execute(sql`select 1 from reply_status where id_hash = ${st.idHash} for update`);
          const [{ n } = { n: 0 }] = await tx
            .select({ n: sql<number>`count(*)::int` })
            .from(replyMessages)
            .where(eq(replyMessages.idHash, st.idHash));
          if (n >= MAX_REPLIES) return null;
          await tx.insert(blobs).values({ hash: replyHash, size: bytes.length }).onConflictDoNothing();
          // The owner keeps the sealed reply, like every sealed copy they hold, until the visitor's link would expire.
          await hold(tx, [replyHash], owner, `reply:${st.idHash}`, until);
          const [row] = await tx
            .insert(replyMessages)
            .values({ hash: replyHash, idHash: st.idHash, sig })
            .onConflictDoNothing()
            .returning({ at: replyMessages.createdAt });
          // Answering a message means it was opened; the link lives on for as long as a fresh drop would.
          await tx
            .update(replyStatus)
            .set({
              // Answering means it was opened; recorded only while the owner lets senders see opens.
              openedAt: sql`case when exists (select 1 from accounts where accounts.address = ${owner} and accounts.show_opened) then coalesce(${replyStatus.openedAt}, now()) else ${replyStatus.openedAt} end`,
              expiresAt: sql`greatest(${replyStatus.expiresAt}, ${until.toISOString()}::timestamptz)`,
            })
            .where(eq(replyStatus.idHash, st.idHash));
          return row?.at ?? new Date();
        });
        if (!at)
          return fail(
            reply,
            409,
            "TOO_MANY",
            `One message takes up to ${MAX_REPLIES} replies. Nothing was sent.`,
            "nothing-stored",
          );
        return { hash: replyHash, at: at.toISOString() };
      },
    );

    /** The replies the owner already sent to one message, for the thread under it (sealed to the owner too). */
    app.get("/owner/inbox/:hash/replies", async (req, reply) => {
      const owner = await sessionAddress(db, req);
      if (!owner) return fail(reply, 401, "SIGNED_OUT", "Unlock Mizuhiki on this device first.");
      const { hash } = req.params as { hash: string };
      if (!isHash(hash)) return fail(reply, 400, "BAD_HASH", "Not an item id.");
      const rows = await db
        .select({ hash: replyMessages.hash, at: replyMessages.createdAt })
        .from(replyMessages)
        .innerJoin(replyStatus, eq(replyStatus.idHash, replyMessages.idHash))
        .where(and(eq(replyStatus.envelope, hash), eq(replyStatus.owner, owner)))
        .orderBy(asc(replyMessages.createdAt));
      return { replies: rows.map((r) => ({ hash: r.hash, at: r.at.toISOString() })) };
    });

    app.get("/owner/reply-settings", async (req, reply) => {
      const owner = await sessionAddress(db, req);
      if (!owner) return fail(reply, 401, "SIGNED_OUT", "Unlock Mizuhiki on this device first.");
      const [a] = await db
        .select({ showOpened: accounts.showOpened })
        .from(accounts)
        .where(eq(accounts.address, owner));
      return { showOpened: a?.showOpened === true };
    });

    app.put("/owner/reply-settings", async (req, reply) => {
      const owner = await sessionAddress(db, req);
      if (!owner) return fail(reply, 401, "SIGNED_OUT", "Unlock Mizuhiki on this device first. Nothing changed.");
      const b = z.object({ showOpened: z.boolean() }).safeParse(req.body);
      if (!b.success) return fail(reply, 400, "BAD_REQUEST", "Nothing changed.");
      await db
        .insert(accounts)
        .values({ address: owner, showOpened: b.data.showOpened })
        .onConflictDoUpdate({ target: accounts.address, set: { showOpened: b.data.showOpened } });
      return { showOpened: b.data.showOpened };
    });

    done();
  };

/** End status links past their time. Their sealed replies go with the blob sweep once their holds run out. */
export async function sweepReplyStatus(db: Db): Promise<number> {
  const gone = await db
    .delete(replyStatus)
    .where(lt(replyStatus.expiresAt, new Date()))
    .returning({ idHash: replyStatus.idHash });
  return gone.length;
}
