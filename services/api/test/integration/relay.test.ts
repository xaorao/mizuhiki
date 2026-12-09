/**
 * The relay (ARCHITECTURE 8j, 8s) against the real testnet: a signed-in account's own signed action is sent by the
 * relay account as a hybrid-signed native transaction carrying the call (no EVM window anywhere), at no cost to the
 * account; everything else is refused with nothing sent. Covers the limits
 * per class (and under concurrent requests), one call in flight per signer and contract, the queue limit, the
 * browser's own check of the receipt, a fresh session after a 401, and sending it yourself only on a yes. The test
 * runs its own relay account (a funded test persona), so it never shares nonces with a running API's relay.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signSiwq } from "@qorechain/qoresign";
import type { FastifyInstance } from "fastify";
import { encodeFunctionData, erc20Abi, toHex, type Hex } from "viem";
import {
  Action,
  CONTRACTS,
  DENOMS,
  anchorBookAbi,
  anchorDocument,
  balanceOf,
  capsuleVaultAbi,
  chainNow,
  configureRelay,
  isChainError,
  lastCheckInOf,
  mizuhikiRegistryAbi,
  accountInfo,
  crossVmCallMsg,
  escrowIdOf,
  escrowPayMessages,
  estimateTx,
  notThisCall,
  readEscrowEntry,
  readWindow,
  sampleEscrowTerms,
  sendTx,
  shopEscrowAbi,
  waitCrossVmTx,
  setOwnSendConsent,
  newCapsuleId,
  signAction,
  type OwnSendQuestion,
} from "@mizuhiki/chain";
import { deriveAccount, newPhrase, randomBytes, sha256Hex, utf8 } from "@mizuhiki/core";
import { runMigrations } from "@mizuhiki/db";
import { ensurePersona, type ReadyPersona } from "@mizuhiki/testnet";
import { loadConfig } from "../../src/config";
import { buildServer } from "../../src/server";

const DB = "postgres://mizuhiki:mizuhiki-local-dev@127.0.0.1:5432/mizuhiki_test";
let relayPhrase = "";
let relayEvm = "";
let relayAccount: ReadyPersona;
const hx = (v: string): Hex => `0x${v}`;

const servers: { close: () => Promise<void> }[] = [];
async function server(env: Record<string, string>): Promise<FastifyInstance> {
  const cfg = loadConfig({
    ...process.env,
    NODE_ENV: "test",
    DATABASE_URL: DB,
    BLOB_DIR: mkdtempSync(join(tmpdir(), "mzk-relay-")),
    SPONSOR_PHRASE: "",
    RELAY_PHRASE: "",
    RELAY_REQUESTS_PER_MIN: "100",
    RELAY_RESERVE_UQOR: "300000",
    ...env,
  });
  const s = await buildServer(cfg);
  servers.push(s);
  return s.app;
}
/** A server listening on a port, with the client's relay pointed at it, as the web app is. */
async function listening(env: Record<string, string>, who: ReadyPersona): Promise<FastifyInstance> {
  const s = await server(env);
  await s.listen({ port: 0, host: "127.0.0.1" });
  const t = await signIn(s, who);
  configureRelay(`http://127.0.0.1:${(s.server.address() as AddressInfo).port}/relay`, () => Promise.resolve(t));
  return s;
}

async function signIn(app: FastifyInstance, p: ReadyPersona): Promise<string> {
  const ch = (await app.inject({ method: "POST", url: "/auth/challenge", payload: { address: p.address } })).json<{
    message: string;
    nonce: string;
  }>();
  const signature = signSiwq({ message: ch.message, classicalKey: p.classical, pqKey: p.pq });
  const r = await app.inject({ method: "POST", url: "/auth/verify", payload: { nonce: ch.nonce, signature } });
  return r.json<{ token: string }>().token;
}

const relay = (app: FastifyInstance, token: string | undefined, to: string, data: string) =>
  app.inject({
    method: "POST",
    url: "/relay",
    payload: { to, data },
    ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
  });
const code = (r: { json: () => unknown }) => (r.json() as { error: { code: string; reason?: string } }).error;
/** The relay account's native sequence: it moves with every transaction the relay signs, sent or failed. */
const relayNonce = async () => (await accountInfo(relayAccount.address)).sequence;
/** A native transaction read on both nodes, waited for. */
const nativeTx = async (hash: string) => {
  const t = await waitCrossVmTx(hash, 120_000);
  if (!t) throw new Error(`transaction ${hash} not found`);
  return t;
};
/** No window the account could still spend from. */
const noUsableWindow = async (address: string) => {
  const w = await readWindow(address);
  return !w.live || w.remainingTxs === 0n;
};

async function anchorCall(p: ReadyPersona, label: string, signer: ReadyPersona = p): Promise<Hex> {
  const content: Hex = `0x${sha256Hex(utf8(`relay integration ${label} ${Date.now()} ${Math.random()}`))}`;
  const kind = toHex("document", { size: 32 });
  const sig = await signAction(signer, CONTRACTS.anchorBook, anchorBookAbi, Action.anchor(content, kind));
  return encodeFunctionData({
    abi: anchorBookAbi,
    functionName: "anchor",
    args: [p.evm, content, kind, sig.deadline, sig.signature],
  });
}
const commitCall = (label: string) =>
  encodeFunctionData({
    abi: mizuhikiRegistryAbi,
    functionName: "commit",
    args: [`0x${sha256Hex(utf8(`commit ${label} ${Date.now()} ${Math.random()}`))}`],
  });

let app: FastifyInstance;
/** The user's "if I go quiet" capsule, made in the check-in test and cancelled in the queue test. */
let quietCapsule: Hex | undefined;
let user: ReadyPersona;
let other: ReadyPersona;
let token: string;
beforeAll(async () => {
  relayAccount = await ensurePersona("relay-int-relay", { minQor: 3n });
  relayPhrase = relayAccount.phrase;
  relayEvm = relayAccount.evm.toLowerCase();
  await runMigrations(DB);
  const postgres = (await import("postgres")).default;
  const sql = postgres(DB);
  await sql`truncate relay_log, auth_nonces, sessions`;
  await sql.end();
  app = await server({ RELAY_PHRASE: relayPhrase });
  [user, other] = await Promise.all([ensurePersona("relay-int-user"), ensurePersona("relay-int-other")]);
  token = await signIn(app, user);
}, 300_000);

afterAll(async () => {
  configureRelay(undefined);
  setOwnSendConsent(undefined);
  for (const s of servers) await s.close();
});

describe("the relay", () => {
  it("says it is on and names its account", async () => {
    const r = (await app.inject({ url: "/relay" })).json<{ enabled: boolean; evm: string; address: string }>();
    expect(r.enabled).toBe(true);
    expect(r.evm.toLowerCase()).toBe(relayEvm);
    expect(r.address).toMatch(/^qor1/);
  });

  it("sends the signed-in account's own action, from the relay, at no cost to the account and with no window", async () => {
    const before = await balanceOf(user.address, DENOMS.QOR.denom);
    const data = await anchorCall(user, "own");
    const r = await relay(app, token, CONTRACTS.anchorBook, data);
    expect(r.statusCode).toBe(200);
    const body = r.json<{ txHash: string; from: string; lane: string }>();
    expect(body).toMatchObject({ from: relayAccount.address, lane: "native" });
    expect(body.txHash).toMatch(/^[0-9A-F]{64}$/);
    // The answer comes as soon as the node has it; the transaction is read from both nodes: exactly this call, run,
    // signed by the relay with its ML-DSA-87 layer.
    const t = await nativeTx(body.txHash);
    expect(t.code).toBe(0);
    expect(t.sender).toBe(relayAccount.address);
    expect(notThisCall(t, { to: CONTRACTS.anchorBook, data })).toBeNull();
    expect(t.hybridLayers).toBe(1);
    expect(await balanceOf(user.address, DENOMS.QOR.denom)).toBe(before);
    expect(await noUsableWindow(user.address)).toBe(true);
    const mine = (await app.inject({ url: "/relay/mine", headers: { authorization: `Bearer ${token}` } })).json<{
      used: number;
      limit: number;
    }>();
    expect(mine).toMatchObject({ used: 1, limit: 100 });

    // The same call again: the contract would refuse it, so it is answered without being sent.
    await new Promise((res) => setTimeout(res, 4000)); // the lane frees when the server has the receipt too
    const n = await relayNonce();
    const again = await relay(app, token, CONTRACTS.anchorBook, data);
    expect(again.statusCode).toBe(422);
    expect(code(again).code).toBe("CONTRACT_REVERT");
    expect(await relayNonce()).toBe(n);
  }, 300_000);

  it("sends an unsigned name commitment", async () => {
    const r = await relay(app, token, CONTRACTS.registry, commitCall("one"));
    expect(r.statusCode).toBe(200);
    expect((await nativeTx(r.json<{ txHash: string }>().txHash)).code).toBe(0);
  }, 300_000);

  it("refuses, with nothing sent, a forged signature, another account's action, no session and calls it does not carry", async () => {
    const n = await relayNonce();
    // signed with another account's real key: the contract's own check refuses it in simulation
    const forged = await relay(app, token, CONTRACTS.anchorBook, await anchorCall(user, "forged", other));
    expect(forged.statusCode).toBe(422);
    expect(code(forged)).toMatchObject({ code: "CONTRACT_REVERT", reason: "BadSignature" });
    // another account's genuinely signed action, through this session
    const theirs = await relay(app, token, CONTRACTS.anchorBook, await anchorCall(other, "theirs"));
    expect(theirs.statusCode).toBe(403);
    expect(code(theirs).code).toBe("NOT_YOURS");
    // no session, and a session token that does not exist
    const own = await anchorCall(user, "no session");
    expect((await relay(app, undefined, CONTRACTS.anchorBook, own)).statusCode).toBe(401);
    expect((await relay(app, "x".repeat(43), CONTRACTS.anchorBook, own)).statusCode).toBe(401);
    // a token contract, a call our contract does not have, trailing bytes, junk
    const transfer = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [other.evm, 1n] });
    const fusd = DENOMS.fUSD.denom.slice("erc20:".length);
    for (const [to, data] of [
      [fusd, transfer],
      [CONTRACTS.registry, transfer],
      [CONTRACTS.anchorBook, `${own}00`],
    ] as const) {
      const r = await relay(app, token, to, data);
      expect(r.statusCode).toBe(400);
      expect(code(r).code).toBe("NOT_RELAYED");
    }
    for (const payload of [
      {},
      { to: CONTRACTS.anchorBook },
      { to: "nope", data: own },
      { to: CONTRACTS.anchorBook, data: "0x1" },
    ]) {
      const r = await app.inject({
        method: "POST",
        url: "/relay",
        payload,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(r.statusCode).toBe(400);
    }
    expect(await relayNonce()).toBe(n);
  }, 300_000);
});

describe("the relay's limits", () => {
  it("unsigned calls have their own small budget, held exactly under twelve requests at once", async () => {
    const capped = await server({ RELAY_PHRASE: relayPhrase, RELAY_UNSIGNED_PER_ACCOUNT_DAY: "2" });
    const t = await signIn(capped, other);
    const n = await relayNonce();
    const all = await Promise.all(
      Array.from({ length: 12 }, (_, i) => relay(capped, t, CONTRACTS.registry, commitCall(`burst ${i}`))),
    );
    const ok = all.filter((r) => r.statusCode === 200);
    expect(ok).toHaveLength(2);
    expect(all.filter((r) => r.statusCode === 429).map((r) => code(r).code)).toEqual(Array(10).fill("ACCOUNT_CAP"));
    for (const r of ok) await nativeTx(r.json<{ txHash: string }>().txHash);
    expect(await relayNonce()).toBe(n + 2n);
  }, 300_000);

  it("the API's own keepers pass an anonymous network's cap with their token, only for the calls they send", async () => {
    const cfg = loadConfig({
      ...process.env,
      NODE_ENV: "test",
      DATABASE_URL: DB,
      BLOB_DIR: mkdtempSync(join(tmpdir(), "mzk-relay-")),
      SPONSOR_PHRASE: "",
      RELAY_PHRASE: relayPhrase,
      RELAY_REQUESTS_PER_MIN: "100",
      RELAY_RESERVE_UQOR: "300000",
      RELAY_ANON_PER_IP_DAY: "0",
    });
    const keeperToken = "k".repeat(64);
    const s = await buildServer(cfg, { keeperToken });
    servers.push(s);
    const send = (to: string, data: string, header?: string) =>
      s.app.inject({
        method: "POST",
        url: "/relay",
        payload: { to, data },
        ...(header ? { headers: { "x-mzk-keeper": header } } : {}),
      });
    // A real keeper call that is due: an order deposited in escrow and not delivered by its (short) deadline, which
    // anyone may return to the buyer. The relay simulates every call before counting it, so it must be one that works.
    const terms = {
      ...sampleEscrowTerms(other.address, user.address, "QOR", 1_000n, await chainNow()),
      deliverBy: (await chainNow()) + 20n,
      salt: toHex(randomBytes(32)),
    };
    const sent = await sendTx(other, escrowPayMessages(other.address, terms));
    await nativeTx(sent.txHash);
    for (let i = 0; i < 90 && (await chainNow()) <= terms.deliverBy; i++) await new Promise((r) => setTimeout(r, 1000));
    const refund = encodeFunctionData({
      abi: shopEscrowAbi,
      functionName: "refundUndelivered",
      args: [escrowIdOf(terms)],
    });
    const capped = (r: { statusCode: number; json: () => unknown }) =>
      r.statusCode === 429 && ["ACCOUNT_CAP", "IP_CAP"].includes(code(r).code);
    expect(capped(await send(CONTRACTS.shopEscrow, refund))).toBe(true);
    expect(capped(await send(CONTRACTS.shopEscrow, refund, "x".repeat(64)))).toBe(true);
    // The token does not widen what it covers: a name reservation is still an anonymous network's.
    expect(capped(await send(CONTRACTS.registry, commitCall("keeper token"), keeperToken))).toBe(true);
    const kept = await send(CONTRACTS.shopEscrow, refund, keeperToken);
    expect(kept.statusCode, kept.body).toBe(200);
    await nativeTx(kept.json<{ txHash: string }>().txHash);
    expect((await readEscrowEntry(escrowIdOf(terms))).status).toBe("refunded");
  }, 300_000);

  it("a check-in is relayed only for an armed if-quiet capsule, at most hourly, and never held back by other limits", async () => {
    // An "if I go quiet" capsule of the user's, made through the relay and stored as the app stores it.
    const plan = {
      id: newCapsuleId(user.evm),
      mode: 2 as const,
      guardians: [other.evm],
      threshold: 1,
      releaseAt: 0n,
      waitSeconds: 0n,
      quietSeconds: 30n * 86_400n,
      accessSeconds: 7n * 86_400n,
      planHash: hx(sha256Hex(utf8("relay capsule plan"))),
    };
    const createSig = await signAction(user, CONTRACTS.vault, capsuleVaultAbi, Action.capsuleCreate(plan));
    const create = encodeFunctionData({
      abi: capsuleVaultAbi,
      functionName: "create",
      args: [
        user.evm,
        plan.id,
        plan.mode,
        plan.guardians,
        plan.threshold,
        plan.releaseAt,
        plan.waitSeconds,
        plan.quietSeconds,
        plan.accessSeconds,
        plan.planHash,
        createSig.deadline,
        createSig.signature,
      ],
    });
    quietCapsule = plan.id;
    const made = await relay(app, token, CONTRACTS.vault, create);
    expect(made.statusCode).toBe(200);
    expect((await nativeTx(made.json<{ txHash: string }>().txHash)).code).toBe(0);
    // stored as the app stores it (services/api/src/routes/capsules.ts): the id's hex without 0x
    const postgres = (await import("postgres")).default;
    const sql = postgres(DB);
    await sql`insert into capsules (id, owner, label, draft_envelope, state) values (${plan.id.slice(2)}, ${user.address}, ${"relay test"}, ${"x"}, ${"armed"})`;
    await sql.end();
    await new Promise((res) => setTimeout(res, 4000)); // the vault lane frees once the server has its receipt

    // Every limit others could use up is at zero; only the owner's own guaranteed allowance is left.
    const full = await server({
      RELAY_PHRASE: relayPhrase,
      RELAY_PER_ACCOUNT_DAY: "0",
      RELAY_DAILY_CAP: "0",
      RELAY_PER_IP_DAY: "0",
      RELAY_UNSIGNED_DAILY_CAP: "0",
      RELAY_PROTECT_DAILY_CAP: "0",
      RELAY_PROTECT_PER_IP_DAY: "0",
    });
    const [t, to] = await Promise.all([signIn(full, user), signIn(full, other)]);
    const blocked = await relay(full, t, CONTRACTS.anchorBook, await anchorCall(user, "blocked"));
    expect(blocked.statusCode).toBe(429);
    const checkIn = async (who: ReadyPersona) =>
      encodeFunctionData({
        abi: capsuleVaultAbi,
        functionName: "checkIn",
        args: [
          who.evm,
          ...(await signAction(who, CONTRACTS.vault, capsuleVaultAbi, Action.checkIn()).then((x) => [
            x.deadline,
            x.signature,
          ])),
        ] as never,
      });
    // an account with no capsule waiting on it: nothing to protect, nothing sent
    const n = await relayNonce();
    const needless = await relay(full, to, CONTRACTS.vault, await checkIn(other));
    expect(needless.statusCode).toBe(409);
    expect(code(needless).code).toBe("NOT_NEEDED");
    expect(await relayNonce()).toBe(n);

    const recent = (await chainNow()) - (await lastCheckInOf(user.evm)) < 3600n;
    if (!recent) {
      const r = await relay(full, t, CONTRACTS.vault, await checkIn(user));
      expect(r.statusCode).toBe(200);
      expect((await nativeTx(r.json<{ txHash: string }>().txHash)).code).toBe(0);
      await new Promise((res) => setTimeout(res, 4000));
    }
    // again within the hour: the quiet clock already restarted, so nothing is sent
    const n2 = await relayNonce();
    const again = await relay(full, t, CONTRACTS.vault, await checkIn(user));
    expect(again.statusCode).toBe(409);
    expect(code(again).code).toBe("RECENT");
    expect(await relayNonce()).toBe(n2);
  }, 300_000);

  it("one signed call per account and contract at a time, and a queue that answers busy when full", async () => {
    expect(() => loadConfig({ ...process.env, RELAY_QUEUE_MAX: "3", RELAY_PROTECT_SLOTS: "3" })).toThrow(
      /RELAY_PROTECT_SLOTS must be smaller than RELAY_QUEUE_MAX/,
    );
    const one = await server({ RELAY_PHRASE: relayPhrase, RELAY_QUEUE_MAX: "2", RELAY_PROTECT_SLOTS: "1" });
    const [tu, to] = await Promise.all([signIn(one, user), signIn(one, other)]);
    const [ca, cb, cc] = await Promise.all([
      anchorCall(user, "lane a"),
      anchorCall(user, "lane b"),
      anchorCall(other, "busy"),
    ]);
    const [a, b] = await Promise.all([
      relay(one, tu, CONTRACTS.anchorBook, ca),
      relay(one, tu, CONTRACTS.anchorBook, cb),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
    expect(code(a.statusCode === 409 ? a : b).code).toBe("IN_FLIGHT");
    // the first send is still waiting for its receipt in the queue: a second account's call finds it full
    const busy = await relay(one, to, CONTRACTS.anchorBook, cc);
    expect(busy.statusCode).toBe(503);
    expect(code(busy).code).toBe("BUSY");
    // the place kept for safety actions: the owner can still cancel their capsule while ordinary calls wait
    if (!quietCapsule) throw new Error("the check-in test made no capsule");
    const cancelSig = await signAction(user, CONTRACTS.vault, capsuleVaultAbi, Action.cancel(quietCapsule));
    const cancel = await relay(
      one,
      tu,
      CONTRACTS.vault,
      encodeFunctionData({
        abi: capsuleVaultAbi,
        functionName: "cancel",
        args: [user.evm, quietCapsule, cancelSig.deadline, cancelSig.signature],
      }),
    );
    expect(cancel.statusCode).toBe(200);
    expect((await nativeTx(cancel.json<{ txHash: string }>().txHash)).code).toBe(0);
    await nativeTx((a.statusCode === 200 ? a : b).json<{ txHash: string }>().txHash);
  }, 300_000);

  it("is off without a relay account", async () => {
    const off = await server({});
    expect((await off.inject({ url: "/relay" })).json()).toEqual({ enabled: false });
    const t = await signIn(off, user);
    const r = await relay(off, t, CONTRACTS.anchorBook, await anchorCall(user, "off"));
    expect(r.statusCode).toBe(404);
    expect(code(r).code).toBe("RELAY_OFF");
    expect(deriveAccount(newPhrase(24)).address.hex.toLowerCase()).not.toBe(relayEvm);
  }, 300_000);
});

describe("the browser's side", () => {
  it("reads the receipt from the chain itself, and refuses a relay that answers with another transaction", async () => {
    await listening({ RELAY_PHRASE: relayPhrase }, user);
    const real = await anchorDocument(user, sha256Hex(utf8(`client ${Date.now()}`)), "document");
    expect(real.fresh).toBe(true);
    if (!real.txHash) throw new Error("no transaction");
    expect((await nativeTx(real.txHash)).sender).toBe(relayAccount.address);

    // A lying relay: answers with that earlier, real transaction for a new call.
    const liar = createServer((_q, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ txHash: real.txHash, from: relayAccount.address, lane: "native" }));
    });
    await new Promise<void>((ok) => liar.listen(0, "127.0.0.1", ok));
    configureRelay(`http://127.0.0.1:${(liar.address() as AddressInfo).port}/relay`, () => Promise.resolve("t"));
    const lied = await anchorDocument(user, sha256Hex(utf8(`lied ${Date.now()}`)), "document").catch((e: unknown) => e);
    expect(isChainError(lied, "REFUSED")).toBe(true);
    expect((lied as Error).message).toBe(
      "Mizuhiki's relay answered with a transaction that is not this step: the call carries other data.",
    );
    liar.close();

    // A relay that says "the contract refuses" when it does not: the browser asks the contract, and the owner is
    // offered to send it themselves (answered no here, so nothing is sent).
    const naysayer = createServer((_q, res) => {
      res.writeHead(422, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: { code: "CONTRACT_REVERT", message: "refused", dataState: "nothing-changed", reason: "BadSignature" },
        }),
      );
    });
    await new Promise<void>((ok) => naysayer.listen(0, "127.0.0.1", ok));
    configureRelay(`http://127.0.0.1:${(naysayer.address() as AddressInfo).port}/relay`, () => Promise.resolve("t"));
    const asked: OwnSendQuestion[] = [];
    setOwnSendConsent((q) => {
      asked.push(q);
      return Promise.resolve(false);
    });
    const disputed = await anchorDocument(user, sha256Hex(utf8(`disputed ${Date.now()}`)), "document").catch(
      (e: unknown) => e,
    );
    expect(isChainError(disputed, "REFUSED")).toBe(true);
    expect(asked).toEqual([
      expect.objectContaining({
        code: "DISPUTED",
        sent: "no",
        why: "Mizuhiki's relay said the contract refuses this step, but the contract accepts it.",
      }),
    ]);
    naysayer.close();

    // A relay that sends the step with too little gas, so it fails on chain without using the signed step: the
    // browser asks the contract, which would accept it, and offers the owner to send it.
    const starver = createServer((q, res) => {
      let body = "";
      q.on("data", (c: Buffer) => (body += c.toString()));
      q.on("end", () => {
        void (async () => {
          const { to, data } = JSON.parse(body) as { to: Hex; data: Hex };
          // Enough for the transaction to be taken and its signatures checked, not for the call itself: stepped up
          // from half the simulated gas until the chain takes it and it fails in its block (measured 2026-12-08: a
          // small call is refused below about 121k and fails in its block at 200k).
          const msgs = [crossVmCallMsg(relayAccount.address, to, data)];
          const full = (await estimateTx(relayAccount, msgs, "starved")).gasLimit;
          let hash: string | undefined;
          for (const pct of [50n, 60n, 70n, 80n]) {
            const e = await sendTx(relayAccount, msgs, "starved", { gas: (full * pct) / 100n }).then(
              () => undefined,
              (err: unknown) => err as { code?: string; txHash?: string },
            );
            if (e?.code === "FAILED_IN_BLOCK" && e.txHash) {
              hash = e.txHash;
              break;
            }
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ txHash: hash, from: relayAccount.address, lane: "native" }));
        })();
      });
    });
    await new Promise<void>((ok) => starver.listen(0, "127.0.0.1", ok));
    configureRelay(`http://127.0.0.1:${(starver.address() as AddressInfo).port}/relay`, () => Promise.resolve("t"));
    asked.length = 0;
    const starved = await anchorDocument(user, sha256Hex(utf8(`starved ${Date.now()}`)), "document").catch(
      (e: unknown) => e,
    );
    expect(isChainError(starved, "FAILED_IN_BLOCK")).toBe(true);
    expect(asked).toEqual([expect.objectContaining({ code: "FAILED_IN_BLOCK", sent: "no" })]);
    setOwnSendConsent(undefined);
    starver.close();
  }, 300_000);

  it("signs in again once when the session was refused", async () => {
    const s = await server({ RELAY_PHRASE: relayPhrase });
    await s.listen({ port: 0, host: "127.0.0.1" });
    const good = await signIn(s, user);
    const asked: boolean[] = [];
    configureRelay(`http://127.0.0.1:${(s.server.address() as AddressInfo).port}/relay`, (_a, fresh) => {
      asked.push(fresh === true);
      return Promise.resolve(fresh ? good : "x".repeat(43));
    });
    const r = await anchorDocument(user, sha256Hex(utf8(`fresh session ${Date.now()}`)), "document");
    expect(r.fresh).toBe(true);
    expect(asked).toEqual([false, true]);
  }, 300_000);
});

describe("sending it yourself, when the relay cannot", () => {
  it("is never done without a yes: no question asked, or a no, and nothing is sent", async () => {
    await listening({ RELAY_PHRASE: relayPhrase, RELAY_PER_ACCOUNT_DAY: "0" }, user);
    const before = await balanceOf(user.address, DENOMS.QOR.denom);
    const n = await relayNonce();
    setOwnSendConsent(undefined);
    const unasked = await anchorDocument(user, sha256Hex(utf8(`unasked ${Date.now()}`)), "document").catch(
      (e: unknown) => e,
    );
    expect(isChainError(unasked, "REFUSED")).toBe(true);
    const questions: OwnSendQuestion[] = [];
    setOwnSendConsent((q) => {
      questions.push(q);
      return Promise.resolve(false);
    });
    const declined = await anchorDocument(user, sha256Hex(utf8(`declined ${Date.now()}`)), "document").catch(
      (e: unknown) => e,
    );
    expect(isChainError(declined, "REFUSED")).toBe(true);
    expect(questions).toHaveLength(1);
    expect(questions[0]).toMatchObject({ code: "ACCOUNT_CAP", sent: "no", functionName: "anchor" });
    expect(questions[0]?.contract.toLowerCase()).toBe(CONTRACTS.anchorBook.toLowerCase());
    expect(await balanceOf(user.address, DENOMS.QOR.denom)).toBe(before);
    expect(await relayNonce()).toBe(n);
    expect(await noUsableWindow(user.address)).toBe(true);
  }, 300_000);

  it("over the limit, on a yes: one hybrid-signed native transaction from the owner, paid by the owner, no window", async () => {
    await listening({ RELAY_PHRASE: relayPhrase, RELAY_PER_ACCOUNT_DAY: "0" }, user);
    setOwnSendConsent(() => Promise.resolve(true));
    const before = await balanceOf(user.address, DENOMS.QOR.denom);
    const n = await relayNonce();
    const r = await anchorDocument(user, sha256Hex(utf8(`fallback cap ${Date.now()}`)), "document");
    expect(r.fresh).toBe(true);
    if (!r.txHash) throw new Error("no transaction");
    const t = await nativeTx(r.txHash);
    expect(t.code).toBe(0);
    expect(t.sender).toBe(user.address);
    expect(t.hybridLayers).toBe(1);
    expect(await relayNonce()).toBe(n);
    expect(await noUsableWindow(user.address)).toBe(true);
    const paid = before - (await balanceOf(user.address, DENOMS.QOR.denom));
    // one native transaction's fee: under what the question states
    expect(paid).toBeGreaterThan(0n);
    expect(paid).toBeLessThan(200_000n);
  }, 300_000);

  it("a copy with no relay: the same on a yes", async () => {
    await listening({}, user);
    setOwnSendConsent((q) => Promise.resolve(q.code === "RELAY_OFF"));
    const r = await anchorDocument(user, sha256Hex(utf8(`fallback off ${Date.now()}`)), "document");
    if (!r.txHash) throw new Error("no transaction");
    expect((await nativeTx(r.txHash)).sender).toBe(user.address);
    expect(await noUsableWindow(user.address)).toBe(true);
    configureRelay(undefined);
  }, 300_000);
});
