/**
 * The relay (ARCHITECTURE 8j). A signed-in account hands over one contract call that already carries its own ML-DSA-87
 * signature; the relay checks it is one of the product's own calls, signed by that same account, and that the
 * contract accepts it, then sends it from the relay account's own EVM window and pays the gas. Without a session it
 * takes only a name reservation (ARCHITECTURE 8l), on a small per-network limit. The user's account
 * opens no window, so a stolen classical key cannot make it pay for anything, and the relay cannot change or invent
 * an action: the contract checks the signature, not the sender. A call the contract refuses is never sent.
 *
 * Sending: one at a time per relay account (an in-process queue, and a database lock so a second process cannot
 * interleave), the transaction signed here first so its hash is known before it is broadcast, the answer returned as
 * soon as the node has it, and the receipt awaited in the queue before the next send. The browser reads that receipt
 * from QoreChain itself. Limits per class of call (relayClassOf), per account, per network and overall, counted and
 * recorded under a lock. Testnet only.
 */
import type { FastifyPluginCallback, FastifyRequest } from "fastify";
import { and, count, eq, gt, inArray, lt, sql, type SQL } from "drizzle-orm";
import { createHmac, randomUUID } from "node:crypto";
import { z } from "zod";
import { createPublicClient, decodeFunctionData, http, keccak256, type Abi, type Address, type Hex } from "viem";
import {
  CONTRACTS,
  ChainError,
  DENOMS,
  PER_ACTION_UQOR,
  anchorBookAbi,
  balanceOf,
  capsuleVaultAbi,
  closeWindow,
  explainEvmError,
  mizuhikiRegistryAbi,
  openWindow,
  NETWORK,
  chainNow,
  lastCheckInOf,
  parseRelayCall,
  publicClient,
  qorechainTestnet,
  readCapsule,
  readWindow,
  relayClassOf,
  walletFor,
  windowCovers,
  type Owner,
  type RelayCall,
  type RelayClass,
  type RelayContract,
} from "@mizuhiki/chain";
import { deriveAccount, sha256Hex, utf8 } from "@mizuhiki/core";
import { capsules, relayLog } from "@mizuhiki/db";
import type { Ctx } from "../server";
import { sessionAddress } from "../lib/auth";
import { networkOf } from "../lib/network";
import { fail } from "../lib/http";
import { parseAddress } from "@qorechain/qoresign";

const ABIS: Record<RelayContract, Abi> = {
  registry: mizuhikiRegistryAbi,
  vault: capsuleVaultAbi,
  anchorBook: anchorBookAbi,
};

/** The relay's own window: our three contracts only, up to 200 actions, as long as the chain allows (about 6 hours). */
const RELAY_WINDOW = { minutes: 360, maxTxs: 200, perTx: PER_ACTION_UQOR } as const;
/** Reopen the window before it has fewer blocks left than this, so a send never lands after it closes. */
const MIN_WINDOW_BLOCKS = 60n;
/** Safety actions are sent down to this balance: one action and one window reopening, with room. */
const PROTECT_FLOOR_UQOR = PER_ACTION_UQOR * 3n;
/** How long the queue waits for a receipt before moving on (the browser keeps watching the hash). */
const RECEIPT_WAIT_MS = 60_000;

const Body = z.object({
  to: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
  data: z
    .string()
    .regex(/^0x(?:[0-9a-fA-F]{2})+$/)
    .max(64 * 1024),
});

const dayAgo = () => new Date(Date.now() - 24 * 3600_000);
/** A stable 64-bit key for a Postgres advisory lock. */
const lockKey = (s: string) => BigInt.asIntN(64, BigInt(`0x${sha256Hex(utf8(s)).slice(0, 16)}`));

/** A relay refusal: nothing was sent. */
class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly reason?: string,
  ) {
    super(message);
  }
}

/** Only the short, fixed part of a chain error is logged: never the calldata, which holds a signed action. */
const short = (e: unknown) => {
  const x = e as { shortMessage?: unknown; code?: unknown; name?: unknown; message?: unknown };
  return {
    name: typeof x.name === "string" ? x.name : "Error",
    code: typeof x.code === "string" || typeof x.code === "number" ? x.code : undefined,
    message: (typeof x.shortMessage === "string" ? x.shortMessage : typeof x.message === "string" ? x.message : "")
      .split("\n")[0]
      ?.slice(0, 160),
  };
};

/** The relay keeps its log for 30 days: long enough for the daily limits and a look back, no longer. */
export async function sweepRelayLog(db: Ctx["db"]): Promise<void> {
  await db.delete(relayLog).where(lt(relayLog.createdAt, new Date(Date.now() - 30 * 24 * 3600_000)));
}

export const relayRoutes =
  (ctx: Ctx): FastifyPluginCallback =>
  (app, _opts, done) => {
    const relay: Owner | null = ctx.cfg.RELAY_PHRASE
      ? (() => {
          const k = deriveAccount(ctx.cfg.RELAY_PHRASE);
          return { address: k.address.bech32, classical: k.classical, pq: k.pq, evm: k.address.hex as Address };
        })()
      : null;
    const ipKey = sha256Hex(utf8(`mzk:relay-ip-key|${ctx.cfg.RELAY_PHRASE ?? ""}`));
    const targets = [CONTRACTS.registry, CONTRACTS.vault, CONTRACTS.anchorBook];
    const pub = publicClient();
    const wallet = relay ? walletFor(relay) : null;
    const sendLock = lockKey(`mzk:relay-send|${relay?.evm.toLowerCase() ?? ""}`);
    const limitLock = lockKey("mzk:relay-limits");

    // A node that has not answered a broadcast is not asked again: a retry of a transaction it took would come back
    // as "already known" and read as a refusal. After any error the hash is looked up instead.
    const broadcastClient = createPublicClient({
      chain: qorechainTestnet,
      transport: http(NETWORK.evmRpc, { retryCount: 0, timeout: 20_000 }),
    });
    // One send at a time: nonces, the window and the balance never race.
    let queue: Promise<unknown> = Promise.resolve();
    const serial = (job: () => Promise<void>): Promise<void> => {
      const run = queue.then(job, job);
      queue = run.catch(() => undefined);
      return run;
    };
    // Requests between their queue check and the end of their send. Places are taken at the check itself, so a burst
    // cannot pass it together; the last RELAY_PROTECT_SLOTS places are kept for safety actions.
    let active = 0;
    // The block of the last receipt: a simulation must see at least that block, or a call that just landed looks new.
    let lastBlock = 0n;
    const caughtUp = async () => {
      for (let i = 0; i < 10 && (await pub.getBlockNumber()) < lastBlock; i++)
        await new Promise((r) => setTimeout(r, 500));
    };
    // One signed call per (signer, contract) at a time: the next one needs the contract nonce this one uses.
    const inFlight = new Set<string>();

    const ensureRelayWindow = async (r: Owner) => {
      const w = await readWindow(r.address);
      if (windowCovers(w, targets, 1, RELAY_WINDOW.perTx) && w.remainingBlocks >= MIN_WINDOW_BLOCKS) return;
      if (w.found && w.live) await closeWindow(r);
      await openWindow(r, {
        minutes: RELAY_WINDOW.minutes,
        maxTxs: RELAY_WINDOW.maxTxs,
        maxValueUqor: RELAY_WINDOW.perTx * BigInt(RELAY_WINDOW.maxTxs),
        targets,
      });
    };

    /** Would the contract accept it, from the relay's address? Throws a Refusal with the contract's reason if not. */
    const simulate = async (
      from: Address,
      args: { address: Address; abi: Abi; functionName: string; args: readonly unknown[] },
    ) => {
      try {
        await pub.simulateContract({ ...args, account: from } as never);
      } catch (e) {
        const err = explainEvmError(e);
        if (err.code === "CONTRACT_REVERT") throw new Refusal(422, "CONTRACT_REVERT", err.message, err.detail);
        throw new Refusal(502, "CHAIN_UNREACHABLE", "QoreChain could not be reached just now. Nothing was sent.");
      }
    };

    /** Count and record under one lock, so calls arriving together cannot pass a limit together. */
    const admit = async (req: FastifyRequest, account: string, call: RelayCall, cls: RelayClass): Promise<string> => {
      const ipHash = createHmac("sha256", ipKey).update(networkOf(req.ip)).digest("hex");
      const id = randomUUID();
      const cfg = ctx.cfg;
      const refusal = await ctx.db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(${limitLock})`);
        const n = async (...where: SQL[]) =>
          (
            await tx
              .select({ n: count() })
              .from(relayLog)
              .where(and(gt(relayLog.createdAt, dayAgo()), ...where))
          )[0]?.n ?? 0;
        const mine = (c: RelayClass) => n(eq(relayLog.account, account), eq(relayLog.class, c));
        if (cls === "protect") {
          const used = await mine("protect");
          if (used >= cfg.RELAY_PROTECT_PER_ACCOUNT_DAY)
            return new Refusal(
              429,
              "ACCOUNT_CAP",
              "You have reached today's limit of relayed safety actions. Nothing was sent.",
            );
          // Each owner's first few safety actions a day are theirs whatever others have used: the overall and network
          // caps apply only beyond them, so nobody can use up another owner's check-ins and refusals.
          if (
            used >= cfg.RELAY_PROTECT_GUARANTEED &&
            (await n(eq(relayLog.class, "protect"))) >= cfg.RELAY_PROTECT_DAILY_CAP
          )
            return new Refusal(429, "CAP", "Mizuhiki has relayed all it can of this kind today. Nothing was sent.");
          if (
            used >= cfg.RELAY_PROTECT_GUARANTEED &&
            (await n(eq(relayLog.ipHash, ipHash), eq(relayLog.class, "protect"))) >= cfg.RELAY_PROTECT_PER_IP_DAY
          )
            return new Refusal(
              429,
              "IP_CAP",
              "This network has used today's relayed safety actions. Nothing was sent.",
            );
        } else {
          const [overall, perAccount, label] =
            cls === "unsigned"
              ? [
                  cfg.RELAY_UNSIGNED_DAILY_CAP,
                  account.startsWith("anon:") ? cfg.RELAY_ANON_PER_IP_DAY : cfg.RELAY_UNSIGNED_PER_ACCOUNT_DAY,
                  "name reservations",
                ]
              : [cfg.RELAY_DAILY_CAP, cfg.RELAY_PER_ACCOUNT_DAY, "relayed actions"];
          if ((await n(eq(relayLog.class, cls))) >= overall)
            return new Refusal(429, "CAP", "Mizuhiki has relayed all it can of this kind today. Nothing was sent.");
          if ((await mine(cls)) >= perAccount)
            return new Refusal(
              429,
              "ACCOUNT_CAP",
              `You have reached today's limit of ${perAccount} ${label}. Nothing was sent.`,
            );
          if (
            (await n(eq(relayLog.ipHash, ipHash), inArray(relayLog.class, ["signed", "unsigned"]))) >=
            cfg.RELAY_PER_IP_DAY
          )
            return new Refusal(429, "IP_CAP", "This network has used today's relayed actions. Nothing was sent.");
        }
        await tx.insert(relayLog).values({
          id,
          account,
          signer: call.signer?.toLowerCase() ?? null,
          contract: call.contract,
          fn: call.functionName,
          class: cls,
          ipHash,
          status: "queued",
        });
        return null;
      });
      if (refusal) throw refusal;
      return id;
    };

    const setLog = async (id: string, set: Partial<typeof relayLog.$inferInsert>) => {
      // Bookkeeping never changes what the caller is told about the send.
      try {
        await ctx.db.update(relayLog).set(set).where(eq(relayLog.id, id));
      } catch (e) {
        app.log.error({ err: short(e) }, "relay log update failed");
      }
    };

    /** Refuses a check-in that protects nothing, or one sent again before the quiet clock could matter. */
    const checkInNeeded = async (account: string, evm: string) => {
      const mine = await ctx.db
        .select({ id: capsules.id })
        .from(capsules)
        .where(and(eq(capsules.owner, account), eq(capsules.state, "armed")))
        .limit(20);
      const onChain = await Promise.all(
        mine.map((c) => readCapsule((c.id.startsWith("0x") ? c.id : `0x${c.id}`) as Hex).catch(() => null)),
      );
      const quiet = onChain.filter((c) => c && c.mode === 2 && c.status === "armed" && c.owner?.toLowerCase() === evm);
      if (quiet.length === 0)
        throw new Refusal(
          409,
          "NOT_NEEDED",
          "None of your capsules is waiting on a check-in, so there is nothing to check in to. Nothing was sent.",
        );
      // Once an hour at most: the vault's shortest quiet time is a day (MIN_QUIET), so an hour never matters.
      const every = 3600n;
      const [last, now] = await Promise.all([lastCheckInOf(evm as Address), chainNow()]);
      if (now - last < every)
        throw new Refusal(
          409,
          "RECENT",
          `You checked in ${String(Math.max(1, Math.round(Number(now - last) / 60)))} minutes ago, so your quiet clock has already restarted. Nothing was sent.`,
        );
    };

    app.get("/relay", () =>
      relay ? { enabled: true as const, address: relay.address, evm: relay.evm } : { enabled: false as const },
    );

    // The signed-in account's own use today, for Settings.
    app.get("/relay/mine", async (req, reply) => {
      const account = await sessionAddress(ctx.db, req);
      if (!account) return fail(reply, 401, "SIGN_IN", "Sign in to see this.");
      const [mine] = await ctx.db
        .select({ n: count() })
        .from(relayLog)
        .where(and(eq(relayLog.account, account), eq(relayLog.class, "signed"), gt(relayLog.createdAt, dayAgo())));
      return {
        enabled: relay !== null,
        relay: relay ? { address: relay.address, evm: relay.evm } : null,
        used: mine?.n ?? 0,
        limit: ctx.cfg.RELAY_PER_ACCOUNT_DAY,
      };
    });

    app.post(
      "/relay",
      {
        config: {
          rateLimit: {
            max: ctx.cfg.RELAY_REQUESTS_PER_MIN,
            timeWindow: "1 minute",
            // Per signed-in account, so neighbours on one network address cannot use up each other's minute.
            keyGenerator: async (req) => {
              const a = await sessionAddress(ctx.db, req).catch(() => undefined);
              return a ? `relay:a:${a}` : `relay:ip:${networkOf(req.ip)}`;
            },
            hook: "preHandler",
          },
        },
      },
      async (req, reply) => {
        const refuse = (r: Refusal) =>
          reply.code(r.status).send({
            error: {
              code: r.code,
              message: r.message,
              dataState: "nothing-changed",
              ...(r.reason ? { reason: r.reason } : {}),
            },
          });
        if (!relay || !wallet)
          return fail(reply, 404, "RELAY_OFF", "On-chain actions are not relayed here. Nothing was sent.");
        const session = await sessionAddress(ctx.db, req);
        const b = Body.safeParse(req.body);
        if (!b.success) return fail(reply, 400, "BAD_REQUEST", "The request was incomplete. Nothing was sent.");

        let call: RelayCall;
        try {
          call = parseRelayCall(b.data.to, b.data.data);
        } catch (e) {
          if (!session) return fail(reply, 401, "SIGN_IN", "Sign in again to send this. Nothing was sent.");
          const why = e instanceof ChainError ? e.message : "The call data does not match the contract.";
          return fail(reply, 400, "NOT_RELAYED", `${why} Nothing was sent.`);
        }
        // Without a session the relay takes one call only: a name reservation, which carries no signature and reveals
        // nothing, so sign-up can reserve a name the moment it is chosen, before the account has a key on chain. It is
        // counted per network address (`anon:<network>`), on its own small limit.
        const anonymous = !session;
        if (anonymous && !(call.contract === "registry" && call.functionName === "commit"))
          return fail(reply, 401, "SIGN_IN", "Sign in again to send this. Nothing was sent.");
        const account = session ?? `anon:${createHmac("sha256", ipKey).update(networkOf(req.ip)).digest("hex")}`;
        // A signed call is relayed only for the account that signed it, so a session cannot spend another
        // account's allowance (the signature already stops it acting for one).
        const accountEvm = anonymous ? "" : parseAddress(account).hex.toLowerCase();
        if (call.signer && call.signer.toLowerCase() !== accountEvm)
          return fail(reply, 403, "NOT_YOURS", "This action is signed by another account. Nothing was sent.");
        const cls = relayClassOf(call.contract, call.functionName);
        const decoded = decodeFunctionData({ abi: ABIS[call.contract], data: call.data });
        const args = {
          address: call.to,
          abi: ABIS[call.contract],
          functionName: decoded.functionName,
          args: decoded.args ?? [],
        };

        const lane = call.signer ? `${call.signer.toLowerCase()}:${call.contract}` : null;
        if (lane && inFlight.has(lane))
          return fail(
            reply,
            409,
            "IN_FLIGHT",
            "Your previous step on this is still being recorded. Try again in a moment. Nothing was sent.",
          );
        const places =
          cls === "protect" ? ctx.cfg.RELAY_QUEUE_MAX : ctx.cfg.RELAY_QUEUE_MAX - ctx.cfg.RELAY_PROTECT_SLOTS;
        if (active >= places)
          return fail(reply, 503, "BUSY", "Mizuhiki's relay is busy just now. Nothing was sent. Try again shortly.");
        active++;

        if (lane) inFlight.add(lane);
        let job: Promise<void> | undefined;
        let id: string | undefined;
        try {
          // A check-in is relayed only for an owner it protects: one with an "if I go quiet" capsule armed on
          // chain, and not again before the quiet clock could matter (so it cannot be repeated to drain the relay).

          // Would it succeed, and how much gas? A call the contract refuses is answered without anything sent.
          await simulate(relay.evm, args);
          let gas: bigint;
          try {
            gas = ((await pub.estimateGas({ account: relay.evm, to: call.to, data: call.data })) * 125n) / 100n;
          } catch {
            throw new Refusal(502, "CHAIN_UNREACHABLE", "QoreChain could not be reached just now. Nothing was sent.");
          }
          if (gas > BigInt(ctx.cfg.RELAY_MAX_GAS))
            throw new Refusal(400, "TOO_LARGE", "This action needs more gas than the relay sends. Nothing was sent.");
          id = await admit(req, account, call, cls);
          // After the cheap limits, so a flood of check-ins cannot make the API read the chain for each one.
          if (call.contract === "vault" && call.functionName === "checkIn") await checkInNeeded(account, accountEvm);
          const logId = id;

          // The send: the broadcast settles `sent` with the hash; the job then waits for the receipt before the next.
          let settle!: { ok: (h: Hex) => void; no: (e: unknown) => void };
          const sent = new Promise<Hex>((ok, no) => {
            settle = { ok, no };
          });
          job = serial(async () => {
            const out: { hash?: Hex; broadcastError?: unknown } = {};
            try {
              // One sender per relay account, also across processes sharing this database; held only while the
              // window is checked and the transaction signed and broadcast, not through the receipt wait.
              await ctx.db.transaction(async (tx) => {
                await tx.execute(sql`select pg_advisory_xact_lock(${sendLock})`);
                const have = await balanceOf(relay.address, DENOMS.QOR.denom);
                const floor = cls === "protect" ? PROTECT_FLOOR_UQOR : BigInt(ctx.cfg.RELAY_RESERVE_UQOR);
                if (have < floor)
                  throw new Refusal(
                    503,
                    "RELAY_LOW",
                    "Mizuhiki's relay is being topped up. Nothing was sent. Try again shortly.",
                  );
                await ensureRelayWindow(relay);
                // The chain may have moved while this waited: check again, on a node that has the last receipt.
                await caughtUp();
                await simulate(relay.evm, args);
                const request = await wallet.prepareTransactionRequest({
                  account: wallet.account,
                  chain: wallet.chain,
                  to: call.to,
                  data: call.data,
                  gas,
                });
                const signed = await wallet.signTransaction(request as never);
                out.hash = keccak256(signed);
                await setLog(logId, { txHash: out.hash });
                try {
                  await broadcastClient.sendRawTransaction({ serializedTransaction: signed });
                } catch (e) {
                  out.broadcastError = e;
                }
              });
            } catch (e) {
              settle.no(e); // refused, or failed before anything was broadcast
              return;
            }
            const hash = out.hash;
            if (!hash) {
              settle.no(new Error("no transaction was signed"));
              return;
            }
            if (out.broadcastError !== undefined) {
              // Did the node take it anyway? Only a definite refusal, with the transaction nowhere to be found,
              // counts as "nothing was sent"; anything else hands the caller the hash to watch.
              const found = await pub.getTransaction({ hash }).then(
                () => true,
                () => false,
              );
              // viem's short message for a node error is generic; the node's own words are in details and the cause.
              const be = out.broadcastError as { details?: unknown; cause?: { message?: unknown }; message?: unknown };
              const msg = [be.details, be.cause?.message, be.message].filter((x) => typeof x === "string").join(" ");
              const definite =
                typeof (out.broadcastError as { code?: unknown }).code === "number" &&
                !/already known|known transaction|nonce too low|replacement/i.test(msg);
              if (!found && definite) {
                settle.no(out.broadcastError);
                return;
              }
            }
            settle.ok(hash);
            try {
              const r = await pub.waitForTransactionReceipt({ hash, timeout: RECEIPT_WAIT_MS });
              if (r.blockNumber > lastBlock) lastBlock = r.blockNumber;
              await setLog(logId, {
                status: r.status === "success" ? "sent" : "failed",
                gasUsed: r.gasUsed.toString(),
              });
            } catch {
              await setLog(logId, { status: "unconfirmed" });
            }
          });
          job.catch((e: unknown) => settle.no(e));

          let hash: Hex;
          try {
            hash = await sent;
          } catch (e) {
            if (e instanceof Refusal) throw e;
            req.log.warn({ err: short(e) }, "relay send failed");
            throw new Refusal(
              502,
              "SEND_FAILED",
              "QoreChain did not take this step just now. Nothing was sent. Try again.",
            );
          }
          return { txHash: hash, from: relay.evm };
        } catch (e) {
          if (id)
            await ctx.db
              .delete(relayLog)
              .where(eq(relayLog.id, id))
              .catch(() => undefined);
          if (e instanceof Refusal) return await refuse(e);
          req.log.error({ err: short(e) }, "relay request failed");
          return await fail(reply, 500, "RELAY_ERROR", "Mizuhiki's relay could not take this step. Nothing was sent.");
        } finally {
          // The lane and the queue place free once this call's receipt is in (or its wait ended): the next signed
          // call needs the new nonce.
          const free = () => {
            active--;
            if (lane) inFlight.delete(lane);
          };
          if (job) void job.then(free, free);
          else free();
        }
      },
    );
    done();
  };
