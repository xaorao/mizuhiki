import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { sessionAddress } from "./lib/auth";
import { isChainUnreachable } from "./lib/errors";
import websocket from "@fastify/websocket";
import { webOrigins, type Config } from "./config";
import { makeDb, type Db } from "@mizuhiki/db";
import { FsBlobStore, type BlobStore } from "./lib/blobstore";
import { EventHub } from "./lib/events";
import { makePush, type PushSender } from "./lib/push";
import { authRoutes } from "./routes/auth";
import { pageRoutes } from "./routes/pages";
import { blobRoutes } from "./routes/blobs";
import { aiRoutes } from "./routes/ai";
import { dropRoutes } from "./routes/drop";
import { inboxRoutes } from "./routes/inbox";
import { proofRoutes } from "./routes/proof";
import { payRoutes } from "./routes/pay";
import { invoiceRoutes } from "./routes/invoices";
import { formRoutes } from "./routes/forms";
import { snapshotRoutes } from "./routes/snapshots";
import { roomRoutes } from "./routes/rooms";
import { shopRoutes } from "./routes/shop";
import { passRoutes } from "./routes/passes";
import { recoveryRoutes } from "./routes/recovery";
import { capsuleRoutes } from "./routes/capsules";
import { insightRoutes } from "./routes/insights";
import { grantRoutes } from "./routes/grants";
import { readerCardRoutes } from "./routes/readerCards";
import { relayRoutes } from "./routes/relay";
import { proxyTrust } from "./lib/proxy";
import { settingsRoutes } from "./routes/settings";
import { fileRequestRoutes } from "./routes/filerequests";
import { replyRoutes } from "./routes/replies";

export interface Ctx {
  cfg: Config;
  db: Db;
  blobs: BlobStore;
  events: EventHub;
  push: PushSender;
  /**
   * A secret made fresh by each process, so its own keepers (lib/escrowKeeper.ts, lib/recoveryKeeper.ts) can send their
   * due contract calls through its relay without sharing an anonymous network's small daily allowance.
   */
  keeperToken: string;
}

export async function buildServer(
  cfg: Config,
  deps: Partial<Ctx> = {},
): Promise<{ app: FastifyInstance; ctx: Ctx; close: () => Promise<void> }> {
  const made = deps.db ? undefined : makeDb(cfg.DATABASE_URL);
  const db = deps.db ?? made?.db;
  if (!db) throw new Error("no database");
  const events = deps.events ?? new EventHub();
  if (!deps.events) await events.start(cfg.DATABASE_URL);
  const push = deps.push ?? makePush(db, cfg);
  const ctx: Ctx = {
    cfg,
    db,
    blobs: deps.blobs ?? new FsBlobStore(cfg.BLOB_DIR),
    events,
    push,
    keeperToken: deps.keeperToken ?? randomBytes(32).toString("hex"),
  };
  // Every dashboard event may also become a Web Push (only its kind, never content).
  events.onEvent((kind, owner) => {
    void push.fromEvent(kind, owner).catch(() => undefined);
  });
  const app = Fastify({
    logger:
      cfg.NODE_ENV === "test"
        ? false
        : {
            level: "info",
            redact: ["req.headers.authorization", 'req.headers["x-mzk-internal"]'],
            // A status id is a capability (anyone holding it can poll that status), so it never reaches a log line.
            serializers: {
              req: (req: { method: string; url: string; ip?: string }) => ({
                method: req.method,
                url: req.url.replace(/^\/status\/[^/?#]+/, "/status/:id"),
                ...(/^\/status\//.test(req.url) ? {} : { remoteAddress: req.ip }),
              }),
            },
          },
    bodyLimit: cfg.MAX_BLOB_BYTES,
    // Trust X-Forwarded-For only through the configured number of proxies (0: none), and only from a known proxy's
    // own address, so a direct connection cannot claim to be someone else.
    trustProxy: proxyTrust(cfg.TRUST_PROXY_FROM, cfg.TRUST_PROXY_HOPS),
    // On shutdown, end idle keep-alive connections instead of waiting for clients to drop them (a tunnel keeps
    // them open for minutes, and a restart must not leave the old process holding the port).
    forceCloseConnections: "idle",
  });
  await app.register(cors, {
    origin: webOrigins(cfg),
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    allowedHeaders: ["content-type", "authorization", "x-pow", "x-recovery-secret", "x-draft-base"],
  });
  // Signed-in calls are counted per account, anonymous ones per IP address: people behind one network
  // (an office, a family's Wi-Fi) must not share one budget. Only a real, unexpired session counts as
  // signed in, so a made-up token falls back to the IP. Sign-in itself is limited per account (auth.ts).
  const accountOf = new Map<string, { address: string | undefined; at: number }>();
  const internalKey = cfg.INTERNAL_READ_KEY ? createHash("sha256").update(cfg.INTERNAL_READ_KEY).digest() : null;
  const internalRead = (h: string | string[] | undefined) =>
    !!internalKey && typeof h === "string" && timingSafeEqual(createHash("sha256").update(h).digest(), internalKey);
  await app.register(rateLimit, {
    global: true,
    // A signed-in account's open dashboards (live rooms, capsule and recovery watchers, several tabs) share one
    // budget, so it is larger than an anonymous network's.
    // The hosted web app's own server renders pages for every visitor from one address; with the shared key its
    // public reads get one larger budget of their own instead of sharing an ordinary network's.
    max: (_req, key) => (key === "srv" ? 6000 : key.startsWith("a:") ? 900 : 300),
    timeWindow: "1 minute",
    keyGenerator: async (req) => {
      if (internalRead(req.headers["x-mzk-internal"])) return "srv";
      const auth = req.headers.authorization;
      if (!auth?.startsWith("Bearer ")) return `ip:${req.ip}`;
      const k = createHash("sha256").update(auth).digest("hex");
      let hit = accountOf.get(k);
      if (!hit || Date.now() - hit.at > 30_000) {
        hit = { address: await sessionAddress(ctx.db, req), at: Date.now() };
        accountOf.set(k, hit);
        if (accountOf.size > 10_000) accountOf.clear();
      }
      return hit.address ? `a:${hit.address}` : `ip:${req.ip}`;
    },
  });
  await app.register(websocket, { options: { maxPayload: 64 * 1024 } });
  app.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_req, body, done) => done(null, body));
  // One answer for failures no route handled. A QoreChain endpoint being unreachable (REST or EVM) is said
  // plainly as 503; anything else is a 500 that still says nothing changed. Both are logged.
  app.setErrorHandler((err, req, reply) => {
    const e = err as Error & { statusCode?: number; code?: string; name?: string; cause?: unknown };
    if (typeof e.statusCode === "number" && e.statusCode >= 400 && e.statusCode < 500) return reply.send(err);
    const chainDown = isChainUnreachable(e);
    req.log.error({ err }, chainDown ? "QoreChain unreachable" : "unhandled error");
    if (chainDown)
      return reply.code(503).send({
        error: {
          code: "CHAIN_UNREACHABLE",
          message: "QoreChain could not be reached just now. Nothing was changed. Try again in a moment.",
          dataState: "nothing-changed",
        },
      });
    return reply.code(500).send({
      error: {
        code: "INTERNAL",
        message: "Something went wrong on our side. Nothing was changed.",
        dataState: "unknown",
      },
    });
  });
  app.get("/health", () => ({ ok: true }));
  await app.register(authRoutes(ctx));
  await app.register(pageRoutes(ctx));
  await app.register(blobRoutes(ctx));
  await app.register(aiRoutes(ctx));
  await app.register(dropRoutes(ctx));
  await app.register(inboxRoutes(ctx));
  await app.register(proofRoutes(ctx));
  await app.register(payRoutes(ctx));
  await app.register(invoiceRoutes(ctx));
  await app.register(formRoutes(ctx));
  await app.register(snapshotRoutes(ctx));
  await app.register(roomRoutes(ctx));
  await app.register(shopRoutes(ctx));
  await app.register(passRoutes(ctx));
  await app.register(recoveryRoutes(ctx));
  await app.register(capsuleRoutes(ctx));
  await app.register(insightRoutes(ctx));
  await app.register(fileRequestRoutes(ctx));
  await app.register(replyRoutes(ctx));
  await app.register(settingsRoutes(ctx));
  await app.register(grantRoutes(ctx));
  await app.register(relayRoutes(ctx));
  await app.register(readerCardRoutes(ctx));
  return {
    app,
    ctx,
    close: async () => {
      await app.close();
      if (!deps.events) await events.stop();
      await made?.sql.end();
    },
  };
}
