/**
 * The relay (ARCHITECTURE 8j) against the real testnet: a signed-in account's own signed action is sent by the relay
 * account from its window, at no cost to the account; everything else is refused with nothing sent. Covers the limits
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
  publicClient,
  readWindow,
  setOwnSendConsent,
  newCapsuleId,
  signAction,
  walletFor,
  type OwnSendQuestion,
} from "@mizuhiki/chain";
import { deriveAccount, newPhrase, sha256Hex, utf8 } from "@mizuhiki/core";
import { runMigrations } from "@mizuhiki/db";
import { ensurePersona, type ReadyPersona } from "@mizuhiki/testnet";
import { loadConfig } from "../../src/config";
import { buildServer } from "../../src/server";

const DB = "postgres://mizuhiki:mizuhiki-local-dev@127.0.0.1:5432/mizuhiki_test";
let relayPhrase = "";
let relayEvm = "";
let relayAccount: ReadyPersona;
const pub = publicClient();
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
const relayNonce = () => pub.getTransactionCount({ address: relayEvm as Hex });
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
    const body = r.json<{ txHash: Hex; from: string }>();
    expect(body.from.toLowerCase()).toBe(relayEvm);
    // The answer comes as soon as the node has it; the receipt is read from the chain.
    const receipt = await pub.waitForTransactionReceipt({ hash: body.txHash });
    expect(receipt.status).toBe("success");
    expect(receipt.from.toLowerCase()).toBe(relayEvm);
    expect(receipt.to?.toLowerCase()).toBe(CONTRACTS.anchorBook.toLowerCase());
    expect((await pub.getTransaction({ hash: body.txHash })).input).toBe(data);
    expect(receipt.logs.length).toBeGreaterThan(0);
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
    expect((await pub.waitForTransactionReceipt({ hash: r.json<{ txHash: Hex }>().txHash })).status).toBe("success");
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
    for (const r of ok) await pub.waitForTransactionReceipt({ hash: r.json<{ txHash: Hex }>().txHash });
    expect(await relayNonce()).toBe(n + 2);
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
    expect((await pub.waitForTransactionReceipt({ hash: made.json<{ txHash: Hex }>().txHash })).status).toBe("success");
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
      expect((await pub.waitForTransactionReceipt({ hash: r.json<{ txHash: Hex }>().txHash })).status).toBe("success");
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
    expect((await pub.waitForTransactionReceipt({ hash: cancel.json<{ txHash: Hex }>().txHash })).status).toBe(
      "success",
    );
    await pub.waitForTransactionReceipt({ hash: (a.statusCode === 200 ? a : b).json<{ txHash: Hex }>().txHash });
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
    expect((await pub.getTransactionReceipt({ hash: real.txHash })).from.toLowerCase()).toBe(relayEvm);

    // A lying relay: answers with that earlier, real transaction for a new call.
    const liar = createServer((_q, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ txHash: real.txHash, from: relayEvm }));
    });
    await new Promise<void>((ok) => liar.listen(0, "127.0.0.1", ok));
    configureRelay(`http://127.0.0.1:${(liar.address() as AddressInfo).port}/relay`, () => Promise.resolve("t"));
    const lied = await anchorDocument(user, sha256Hex(utf8(`lied ${Date.now()}`)), "document").catch((e: unknown) => e);
    expect(isChainError(lied, "REFUSED")).toBe(true);
    expect((lied as Error).message).toBe("Mizuhiki's relay answered with a transaction that is not this step.");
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
          // Above the chain's minimums (96,268 intrinsic; 208,960 for this calldata), below what the call needs.
          const hash = await walletFor(relayAccount).sendTransaction({ to, data, gas: 220_000n } as never);
          await pub.waitForTransactionReceipt({ hash });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ txHash: hash, from: relayEvm }));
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

  it("over the limit, on a yes: one action through a one-action window, paid by the owner, nothing left open", async () => {
    await listening({ RELAY_PHRASE: relayPhrase, RELAY_PER_ACCOUNT_DAY: "0" }, user);
    setOwnSendConsent(() => Promise.resolve(true));
    const before = await balanceOf(user.address, DENOMS.QOR.denom);
    const n = await relayNonce();
    const r = await anchorDocument(user, sha256Hex(utf8(`fallback cap ${Date.now()}`)), "document");
    expect(r.fresh).toBe(true);
    if (!r.txHash) throw new Error("no transaction");
    const receipt = await pub.getTransactionReceipt({ hash: r.txHash });
    expect(receipt.status).toBe("success");
    expect(receipt.from.toLowerCase()).toBe(user.evm.toLowerCase());
    expect(await relayNonce()).toBe(n);
    expect(await noUsableWindow(user.address)).toBe(true);
    expect((await readWindow(user.address)).maxTxs).toBe(1n);
    const paid = before - (await balanceOf(user.address, DENOMS.QOR.denom));
    // the window's opening plus the action: under the "up to about 0.2 test QOR" the question states
    expect(paid).toBeGreaterThan(0n);
    expect(paid).toBeLessThan(200_000n);
  }, 300_000);

  it("a copy with no relay: the same on a yes", async () => {
    await listening({}, user);
    setOwnSendConsent((q) => Promise.resolve(q.code === "RELAY_OFF"));
    const r = await anchorDocument(user, sha256Hex(utf8(`fallback off ${Date.now()}`)), "document");
    if (!r.txHash) throw new Error("no transaction");
    expect((await pub.getTransactionReceipt({ hash: r.txHash })).from.toLowerCase()).toBe(user.evm.toLowerCase());
    expect(await noUsableWindow(user.address)).toBe(true);
    configureRelay(undefined);
  }, 300_000);
});
