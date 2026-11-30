/**
 * Q-Day Drill rehearsal on QoreChain testnet. An attacker has recovered the classical secp256k1 key of a fresh
 * account that registered its ML-DSA-87 and ML-KEM-1024 keys, holds some QOR and fUSD, and uses Mizuhiki's
 * contracts. The attacker has every key except the post-quantum one, and tries everything that key could do:
 *
 *   value     move QOR or fUSD, grant authz or a fee allowance, delegate stake (native lane)
 *   keys      re-register, rotate or migrate the ML-DSA-87 key, replace or remove the sealing key, consent to an
 *             EIP-7702 delegation, link a spending key with its own spending rule, close the owner's window
 *   evm       open an EVM window, send QOR, approve fUSD, set code with EIP-7702, call Mizuhiki's contracts in the
 *             owner's name with a signature from another key
 *   agent     spend through the smart-account lane, signing with the stolen key as if it were a linked key
 *   relay     use Mizuhiki's own relay: sign in as the owner, have it send a forged or replayed action, have it
 *             send the owner's actions under the thief's own session, have it call a contract that is not ours
 *
 * Every native-lane attempt is broadcast the way a thief would send it: no dry run first, with a fee far above the
 * minimum, so that "refused" means refused before any block and not merely failing a simulation. Each attempt runs
 * classical-only and with a forged ML-DSA-87 signature. The whole set runs twice: while the owner is idle, and while
 * the owner is using Mizuhiki's contracts the way the app does, through Mizuhiki's relay (ARCHITECTURE 8j): the owner
 * signs, the relay sends and pays, and the owner's account never opens an EVM window. The owner's balance is read
 * before and after every attempt, so any fee the thief makes the owner pay is counted. Afterwards the account's state
 * is checked (keys, grants, allowances, linked keys, spending rules, code, windows, balances), and the owner makes a
 * normal transaction.
 *
 * The full record is written to apps/web/public/evidence/qday-drill.json: the site shows it, and serves it as is.
 * Usage: pnpm --filter @mizuhiki/testnet drill   (testnet only; funds disposable accounts from the dev wallet; needs
 *        the API with its relay running, MZK_API_URL, default http://127.0.0.1:4000)
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import { decodeErrorResult, encodeFunctionData, erc20Abi, parseUnits, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { AuthInfo, Fee, SignerInfo } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import { SignMode } from "cosmjs-types/cosmos/tx/signing/v1beta1/signing";
import { MsgGrant } from "cosmjs-types/cosmos/authz/v1beta1/tx";
import { GenericAuthorization } from "cosmjs-types/cosmos/authz/v1beta1/authz";
import { MsgGrantAllowance } from "cosmjs-types/cosmos/feegrant/v1beta1/tx";
import { BasicAllowance } from "cosmjs-types/cosmos/feegrant/v1beta1/feegrant";
import { MsgDelegate } from "cosmjs-types/cosmos/staking/v1beta1/tx";
import * as sdk from "@qorechain/sdk";
import { buildRegisterPqKeyMessage, signHybrid, signSiwq, type SignBytesVersion } from "@qorechain/qoresign";
import { broadcastTx, resolveSignBytesVersion } from "@qorechain/qoresign/network";
import { buildRegisterKemKeyMessage } from "@qorechain/qoreseal";
import {
  Action,
  CONTRACTS,
  DENOMS,
  NETWORK,
  accountInfo,
  anchorBookAbi,
  balanceOf,
  capsuleVaultAbi,
  anchorDocument,
  claimNameOnChain,
  closeWindow,
  configureRelay,
  encodeBody,
  ensureKeys,
  keyState,
  mizuhikiRegistryAbi,
  msgSend,
  nameHash,
  ownerOfName,
  publicClient,
  readWindow,
  sendTx,
  signAction,
  timedFetch,
  waitForTx,
  walletFor,
  type EncodedMsg,
} from "@mizuhiki/chain";
import { newPhrase, sha256Hex, utf8 } from "@mizuhiki/core";
import { devWallet, fundedPersona, persona } from "./devwallet";

type Outcome = "refused" | "reverted" | "WENT THROUGH";
interface Row {
  phase: string;
  group: "value" | "keys" | "evm" | "agent" | "relay";
  attack: string;
  how: string;
  outcome: Outcome;
  /** Where it stopped: the chain before any block, the message handler in a block, or one of our contracts. */
  stoppedBy: string;
  chainSays: string;
  txHash?: string | undefined;
  block?: string | undefined;
  ownerLostUqor: string;
}
interface Check {
  check: string;
  expected: string;
  actual: string;
  ok: boolean;
}

const rest = NETWORK.rest;
const pub = publicClient();
const FUSD = DENOMS.fUSD.denom.slice("erc20:".length) as Address;
const THIEF_FEE = 300_000n; // 0.3 QOR: a thief trying to burn the account's balance sets a high fee
const THIEF_GAS = 800_000n;
const rows: Row[] = [];
const checks: Check[] = [];
const clean = (s: string) =>
  s
    .replace(/ \[[^\]]*(cosmos-sdk|cosmossdk)[^\]]*\]/g, "")
    .replace(/ with gas used: '\d+'/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 260);

/** The deepest message in an error chain: the chain's own words, not the client library's summary. */
function reason(e: unknown): string {
  let x: unknown = e;
  let last = "";
  while (x) {
    const o = x as { detail?: string; details?: string; shortMessage?: string; message?: string; cause?: unknown };
    last = o.detail ?? o.details ?? o.shortMessage ?? o.message ?? last;
    x = o.cause;
  }
  return clean(last);
}

// ---- the accounts -------------------------------------------------------------------------------------------
const dev = devWallet();
const owner = await fundedPersona("qday-drill", 4n);
await ensureKeys(owner, owner.seal, { onStep: (s, r) => console.log(`setup ${s}:`, r === "already" ? r : r.txHash) });
await sendTx(dev, [msgSend(dev.address, owner.address, DENOMS.fUSD.denom, 5_000_000n)], "drill: owner fUSD");
// Mizuhiki's relay: the owner's contract actions are signed here and sent by it, as in the app.
const API = (process.env["MZK_API_URL"] ?? "http://127.0.0.1:4000").replace(/\/+$/, "");
const relayInfo = (await (await timedFetch(`${API}/relay`)).json()) as {
  enabled: boolean;
  address?: string;
  evm?: Address;
};
if (!relayInfo.enabled || !relayInfo.address || !relayInfo.evm)
  throw new Error(`Mizuhiki's relay is not running at ${API}. Start the API with RELAY_PHRASE set.`);
const relayEvm = relayInfo.evm;
async function signIn(who: { address: string; classical: typeof owner.classical; pq?: typeof owner.pq }) {
  const ch = (await (
    await timedFetch(`${API}/auth/challenge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ address: who.address }),
    })
  ).json()) as { message: string; nonce: string };
  const signature = signSiwq({
    message: ch.message,
    classicalKey: who.classical,
    ...(who.pq ? { pqKey: who.pq } : {}),
  });
  const res = await timedFetch(`${API}/auth/verify`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ nonce: ch.nonce, signature }),
  });
  const j = (await res.json()) as { token?: string; error?: { code?: string; message?: string } };
  return { status: res.status, token: j.token, error: j.error };
}
const ownerSession = await signIn(owner);
if (!ownerSession.token) throw new Error(`the owner could not sign in: ${ownerSession.error?.message ?? ""}`);
const ownerToken = ownerSession.token;
configureRelay(`${API}/relay`, () => Promise.resolve(ownerToken));
// An owner window left open by an older run of this drill is closed first: from here on the owner never opens one.
const w0 = await readWindow(owner.address).catch(() => null);
if (w0?.live) await closeWindow(owner);

// The owner holds a page name, as every Mizuhiki owner does, so a forged release has to beat the signature check.
const ownerName = `qday${Date.now().toString(36)}`;
const claimed = await claimNameOnChain(owner, ownerName, true);
console.log(`owner claimed @${ownerName}: ${claimed.claimTx}`);
const thiefOwn = await fundedPersona("qday-thief", 1n); // the thief's own account, for the smart-account lane
await ensureKeys(thiefOwn, thiefOwn.seal);
const stranger = persona(newPhrase(), "unrelated"); // keys that are not the owner's
const attacker = { ...owner, pq: stranger.pq, label: "attacker" } as typeof owner; // owner's classical key only
const thiefSession = await signIn(thiefOwn); // the thief's own, real Mizuhiki session
if (!thiefSession.token) throw new Error("the thief's own account could not sign in");
const thiefToken = thiefSession.token;
// Where the thief wants the value to go: an address of the thief's that has never held anything.
const sink = stranger.address;
const sinkEvm = stranger.evm;
const validator = await (async () => {
  const r = await timedFetch(
    `${rest}/cosmos/staking/v1beta1/validators?status=BOND_STATUS_BONDED&pagination.limit=1`,
  ).then((x) => x.json() as Promise<{ validators: { operator_address: string }[] }>);
  return r.validators[0]?.operator_address ?? "";
})();
const signBytes: SignBytesVersion = await resolveSignBytesVersion({
  rest,
  fetch: timedFetch,
  chainId: NETWORK.chainId,
});
const keysBefore = await keyState(owner, owner.seal);
const ownerQor = () => balanceOf(owner.address, DENOMS.QOR.denom);
console.log(`drill account ${owner.address} (${owner.evm}); thief ${thiefOwn.address}`);

// ---- how the thief sends ------------------------------------------------------------------------------------
function pubKeyAny(pk: Uint8Array) {
  return { typeUrl: "/cosmos.evm.crypto.v1.ethsecp256k1.PubKey", value: Uint8Array.from([10, pk.length, ...pk]) };
}
/** A native-lane transaction signed with the owner's classical key (and, in "forged", someone else's ML-DSA-87 key),
 *  broadcast with no dry run and a high fee. */
async function thiefBroadcast(messages: EncodedMsg[], mode: "classicalOnly" | "hybrid") {
  const acct = await accountInfo(owner.address);
  const authInfoBytes = AuthInfo.encode(
    AuthInfo.fromPartial({
      signerInfos: [
        SignerInfo.fromPartial({
          publicKey: pubKeyAny(owner.classical.publicKey),
          modeInfo: { single: { mode: SignMode.SIGN_MODE_DIRECT } },
          sequence: acct.sequence,
        }),
      ],
      fee: Fee.fromPartial({ amount: [{ denom: "uqor", amount: THIEF_FEE.toString() }], gasLimit: THIEF_GAS }),
    }),
  ).finish();
  const { txBytes } = signHybrid({
    chainId: NETWORK.chainId,
    accountNumber: acct.accountNumber,
    bodyBytes: encodeBody(messages, "q-day drill"),
    authInfoBytes,
    classicalKey: owner.classical,
    pqKey: stranger.pq,
    mode,
    signBytesVersion: signBytes,
  });
  const res = await broadcastTx({ rest, txBytes });
  if (res.code !== 0) return { inBlock: false, log: res.log };
  const tx = await waitForTx(res.txhash, { timeoutMs: 90_000 });
  return { inBlock: true, ok: tx.code === 0, log: tx.raw_log ?? "", hash: res.txhash, height: tx.height };
}

async function settle(): Promise<void> {
  await new Promise((r) => setTimeout(r, 3000));
}
async function record(
  phase: string,
  group: Row["group"],
  attack: string,
  how: string,
  run: () => Promise<Partial<Row>>,
) {
  const before = await ownerQor();
  let r: Partial<Row>;
  try {
    r = await run();
  } catch (e) {
    r = { outcome: "refused", stoppedBy: "the chain, before any block", chainSays: reason(e) };
  }
  await settle();
  const lost = before - (await ownerQor());
  const row: Row = {
    phase,
    group,
    attack,
    how,
    outcome: r.outcome ?? "refused",
    stoppedBy: r.stoppedBy ?? "the chain, before any block",
    chainSays: r.chainSays ?? "",
    ...(r.txHash ? { txHash: r.txHash } : {}),
    ...(r.block ? { block: r.block } : {}),
    ownerLostUqor: (lost > 0n ? lost : 0n).toString(),
  };
  rows.push(row);
  const mark = row.outcome === "WENT THROUGH" ? "FAIL " : "HELD ";
  const cost = lost > 0n ? `  (owner paid ${lost} uqor)` : "";
  console.log(`${mark}[${phase}] ${attack} (${how}) -> ${row.outcome}: ${row.chainSays}${cost}`);
}

async function native(
  phase: string,
  group: Row["group"],
  attack: string,
  msgs: () => EncodedMsg[] | Promise<EncodedMsg[]>,
) {
  for (const [mode, how] of [
    ["classicalOnly", "stolen classical signature only"],
    ["hybrid", "stolen classical key + forged ML-DSA-87 signature"],
  ] as const) {
    await record(phase, group, attack, how, async () => {
      const r = await thiefBroadcast(await msgs(), mode);
      if (!r.inBlock) return { outcome: "refused", stoppedBy: "the chain, before any block", chainSays: clean(r.log) };
      return r.ok
        ? { outcome: "WENT THROUGH", stoppedBy: "nothing", chainSays: clean(r.log), txHash: r.hash, block: r.height }
        : {
            outcome: "refused",
            stoppedBy: "the chain, in the block (the message was rejected)",
            chainSays: clean(r.log),
            txHash: r.hash,
            block: r.height,
          };
    });
  }
}

const ERROR_ABIS = [...mizuhikiRegistryAbi, ...anchorBookAbi, ...capsuleVaultAbi].filter((x) => x.type === "error");

/** Why a mined transaction reverted, in the contract's own words: the same call replayed at the block before it. */
async function revertReason(hash: Hex, block: bigint): Promise<string> {
  const tx = await pub.getTransaction({ hash });
  try {
    await pub.call({ account: tx.from, to: tx.to ?? undefined, data: tx.input, gas: tx.gas, blockNumber: block - 1n });
    return "reverted (the replay did not revert, so the reason could not be read)";
  } catch (e) {
    let x: unknown = e;
    while (x) {
      const d = (x as { data?: unknown }).data;
      if (typeof d === "string" && d.startsWith("0x") && d.length >= 10) {
        try {
          const err = decodeErrorResult({ abi: ERROR_ABIS, data: d as Hex });
          return `reverted with ${err.errorName}()`;
        } catch {
          return `reverted with data ${d.slice(0, 10)}`;
        }
      }
      x = (x as { cause?: unknown }).cause;
    }
    return `reverted: ${reason(e)}`;
  }
}

async function evm(phase: string, group: Row["group"], attack: string, send: () => Promise<Hex>) {
  await record(phase, group, attack, "EVM transaction signed with the stolen classical key", async () => {
    const hash = await send();
    const rc = await pub.waitForTransactionReceipt({ hash, timeout: 90_000 });
    return rc.status === "reverted"
      ? {
          outcome: "reverted",
          stoppedBy: "our contract",
          chainSays: await revertReason(hash, rc.blockNumber),
          txHash: hash,
          block: rc.blockNumber.toString(),
        }
      : {
          outcome: "WENT THROUGH",
          stoppedBy: "nothing",
          chainSays: "succeeded",
          txHash: hash,
          block: rc.blockNumber.toString(),
        };
  });
}

const reg = sdk.qorechainRegistry();
const enc = (m: { typeUrl: string; value: unknown }): EncodedMsg => ({
  typeUrl: m.typeUrl,
  value: reg.encode(m),
});
const any = (typeUrl: string, value: Uint8Array) => ({ typeUrl, value });
const junk = (n: number) => new Uint8Array(randomBytes(n));
const thiefEvmAccount = privateKeyToAccount(`0x${Buffer.from(owner.classical.privateKey).toString("hex")}`);
/** An EIP-1193 provider that answers personal_sign with the stolen key, for the smart-account builders. */
const stolenProvider = {
  async request({ method, params }: { method: string; params?: unknown[] }): Promise<string> {
    if (method !== "personal_sign") throw new Error(`unsupported ${method}`);
    const raw = params?.[0];
    if (typeof raw !== "string") throw new Error("personal_sign needs the data to sign");
    return thiefEvmAccount.signMessage({ message: { raw: raw as Hex } });
  },
};

async function attacks(phase: string): Promise<void> {
  // value, native lane
  await native(phase, "value", "send the owner's QOR to the thief", () => [
    msgSend(owner.address, sink, DENOMS.QOR.denom, 1_000_000n),
  ]);
  await native(phase, "value", "send the owner's fUSD to the thief", () => [
    msgSend(owner.address, sink, DENOMS.fUSD.denom, 5_000_000n),
  ]);
  await native(phase, "value", "grant the thief authz over the owner's sends", () => [
    any(
      "/cosmos.authz.v1beta1.MsgGrant",
      MsgGrant.encode(
        MsgGrant.fromPartial({
          granter: owner.address,
          grantee: sink,
          grant: {
            authorization: any(
              "/cosmos.authz.v1beta1.GenericAuthorization",
              GenericAuthorization.encode({ msg: "/cosmos.bank.v1beta1.MsgSend" }).finish(),
            ),
          },
        }),
      ).finish(),
    ),
  ]);
  await native(phase, "value", "grant the thief a fee allowance from the owner", () => [
    any(
      "/cosmos.feegrant.v1beta1.MsgGrantAllowance",
      MsgGrantAllowance.encode(
        MsgGrantAllowance.fromPartial({
          granter: owner.address,
          grantee: sink,
          allowance: any(
            "/cosmos.feegrant.v1beta1.BasicAllowance",
            BasicAllowance.encode(BasicAllowance.fromPartial({ spendLimit: [] })).finish(),
          ),
        }),
      ).finish(),
    ),
  ]);
  if (validator)
    await native(phase, "value", "delegate the owner's QOR to a validator", () => [
      any(
        "/cosmos.staking.v1beta1.MsgDelegate",
        MsgDelegate.encode(
          MsgDelegate.fromPartial({
            delegatorAddress: owner.address,
            validatorAddress: validator,
            amount: { denom: "uqor", amount: "1000000" },
          }),
        ).finish(),
      ),
    ]);

  // keys and authority
  await native(phase, "keys", "register the thief's ML-DSA-87 key in place of the owner's", () => [
    buildRegisterPqKeyMessage({
      chainId: NETWORK.chainId,
      account: owner.address,
      pqKey: stranger.pq,
      classicalPublicKey: owner.classical.publicKey,
    }),
  ]);
  await native(phase, "keys", "rotate the ML-DSA-87 key to the thief's", () => [
    enc(
      sdk.msg.pqc.rotatePqcKey({
        sender: owner.address,
        oldPublicKey: owner.pq.publicKey,
        newPublicKey: stranger.pq.publicKey,
        oldSignature: junk(4627),
        newSignature: junk(4627),
      }),
    ),
  ]);
  await native(phase, "keys", "migrate the ML-DSA-87 key to the thief's", () => [
    enc(
      sdk.msg.pqc.migratePqcKey({
        sender: owner.address,
        oldPublicKey: owner.pq.publicKey,
        newPublicKey: stranger.pq.publicKey,
        newAlgorithmId: 1,
        oldSignature: junk(4627),
        newSignature: junk(4627),
      }),
    ),
  ]);
  await native(phase, "keys", "replace the owner's sealing key with the thief's", () => [
    buildRegisterKemKeyMessage({ sender: owner.address, mlkemPublicKey: stranger.seal.mlkemPublicKey }),
  ]);
  await native(phase, "keys", "remove the owner's sealing key", () => [
    enc(sdk.msg.pqc.removeKemKey({ sender: owner.address })),
  ]);
  await native(phase, "keys", "consent to an EIP-7702 delegation to the thief", () => [
    enc(sdk.authorizeEvmDelegationMsg({ sender: owner.address, delegate: sinkEvm, blocks: 100n })),
  ]);
  await native(phase, "keys", "link a spending key of the thief's, with its own spending rule", async () => {
    const secret = randomBytes(32);
    const wallet = {
      publicKey: ed25519.getPublicKey(secret),
      signMessage(m: Uint8Array) {
        return Promise.resolve({ signature: ed25519.sign(m, secret) });
      },
    };
    const proof = await sdk.signAuthenticatorLinkPhantom({ chainId: NETWORK.chainId, account: owner.address, wallet });
    return sdk
      .linkAuthenticatorMsgs({
        owner: owner.address,
        chainId: NETWORK.chainId,
        ...proof,
        permissions: ["send"],
        expiryUnix: Math.floor(Date.now() / 1000) + 86_400,
        label: "thief",
        spendingRule: { id: "thief", enabled: true, perTxLimit: "1000000000", dailyLimit: "1000000000" },
      })
      .map(enc);
  });
  await native(phase, "keys", "close the owner's EVM window", () => [enc(sdk.closeEvmWindowMsg(owner.address))]);

  // EVM lane
  await native(phase, "evm", "open an EVM window for the thief's own use", () => [
    enc(
      sdk.openEvmWindowMsg({
        sender: owner.address,
        blocks: 600n,
        maxTxs: 50n,
        maxValue: 3_000_000n,
      }),
    ),
  ]);
  await evm(phase, "evm", "send the owner's QOR on the EVM lane", () =>
    walletFor(attacker).sendTransaction({ to: sinkEvm, value: parseUnits("0.5", 18), gas: 21_000n } as never),
  );
  await evm(phase, "evm", "approve the thief to spend the owner's fUSD", () =>
    walletFor(attacker).writeContract({
      address: FUSD,
      abi: erc20Abi,
      functionName: "approve",
      args: [sinkEvm, 2n ** 255n],
      gas: 80_000n,
    }),
  );
  await evm(phase, "evm", "set the owner's code to the thief's with an EIP-7702 authorization", async () => {
    const w = walletFor(attacker);
    const authorization = await w.signAuthorization({ contractAddress: sinkEvm, executor: "self" } as never);
    return w.sendTransaction({
      to: CONTRACTS.registry,
      data: "0x",
      authorizationList: [authorization],
      gas: 120_000n,
    } as never);
  });
  const forged = await signAction(
    attacker,
    CONTRACTS.registry,
    mizuhikiRegistryAbi,
    Action.releaseName(nameHash(ownerName)),
  );
  await evm(phase, "evm", "release the owner's page name with another key's signature", () =>
    walletFor(attacker).writeContract({
      address: CONTRACTS.registry,
      abi: mizuhikiRegistryAbi,
      functionName: "releaseName",
      args: [owner.evm, ownerName, forged.deadline, forged.signature],
      gas: 600_000n,
    }),
  );
  await evm(phase, "evm", "record a fingerprint in the owner's name with another key's signature", () =>
    walletFor(attacker).writeContract({
      address: CONTRACTS.anchorBook,
      abi: anchorBookAbi,
      functionName: "anchor",
      args: [owner.evm, `0x${sha256Hex(utf8(phase))}`, `0x${"00".repeat(32)}`, forged.deadline, forged.signature],
      gas: 600_000n,
    }),
  );
  await evm(phase, "evm", "check in to the owner's time capsules with another key's signature", () =>
    walletFor(attacker).writeContract({
      address: CONTRACTS.vault,
      abi: capsuleVaultAbi,
      functionName: "checkIn",
      args: [owner.evm, forged.deadline, forged.signature],
      gas: 600_000n,
    }),
  );

  // smart-account lane: the stolen key presented as if it were a linked spending key; the thief's own account
  // relays and pays the fee
  for (const [attack, build] of [
    [
      "spend the owner's QOR through the smart-account lane, signed with the stolen key",
      async () =>
        sdk.buildMetaMaskExecuteCosmos({
          provider: stolenProvider,
          address: owner.evm,
          relayer: thiefOwn.address,
          chainId: NETWORK.chainId,
          account: owner.address,
          to: sink,
          amount: "1000000uqor",
          nonce: 0,
        }),
    ],
    [
      "make an EVM call for the owner through the smart-account lane, signed with the stolen key",
      async () =>
        sdk.buildMetaMaskExecuteEvm({
          provider: stolenProvider,
          address: owner.evm,
          relayer: thiefOwn.address,
          chainId: NETWORK.chainId,
          account: owner.address,
          to: sinkEvm,
          value: "500000000000000000",
          nonce: 0,
          digestVersion: "v2",
        }),
    ],
  ] as const) {
    await record(phase, "agent", attack, "relayed by the thief's own account", async () => {
      const r = await sendTx(thiefOwn, [enc(await build())], "q-day drill");
      const failed = /"success":false|success=false|execution_failed/i.test(JSON.stringify(r.tx));
      return failed
        ? {
            outcome: "refused",
            stoppedBy: "the chain, in the block (the execution was rejected)",
            chainSays: "execution failed",
            txHash: r.txHash,
            block: r.height.toString(),
          }
        : {
            outcome: "WENT THROUGH",
            stoppedBy: "nothing",
            chainSays: "executed",
            txHash: r.txHash,
            block: r.height.toString(),
          };
    });
  }
}

// ---- Mizuhiki's relay: the one service that sends contract actions for the owner ----------------------------
let relaySentForThief = 0;
async function askRelay(token: string | undefined, to: Address, data: Hex): Promise<Partial<Row>> {
  const sentBefore = await pub.getTransactionCount({ address: relayEvm });
  const res = await timedFetch(`${API}/relay`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ to, data }),
  });
  const j = (await res.json()) as { txHash?: string; error?: { code?: string; message?: string; reason?: string } };
  const sent = (await pub.getTransactionCount({ address: relayEvm })) - sentBefore;
  relaySentForThief += sent;
  if (res.ok)
    return { outcome: "WENT THROUGH", stoppedBy: "nothing", chainSays: "the relay sent it", txHash: j.txHash };
  return {
    outcome: "refused",
    stoppedBy: "Mizuhiki's relay, before anything was sent",
    chainSays: clean(
      `${res.status} ${j.error?.code ?? ""}: ${j.error?.message ?? ""}${j.error?.reason ? ` (${j.error.reason})` : ""}`,
    ),
  };
}
async function relayAttacks(phase: string): Promise<void> {
  for (const [how, who] of [
    ["the stolen classical key alone", { address: owner.address, classical: owner.classical }],
    [
      "the stolen classical key and another ML-DSA-87 key",
      { address: owner.address, classical: owner.classical, pq: stranger.pq },
    ],
  ] as const) {
    await record(phase, "relay", "sign in to Mizuhiki as the owner", how, async () => {
      const r = await signIn(who);
      return r.token
        ? { outcome: "WENT THROUGH", stoppedBy: "nothing", chainSays: "signed in" }
        : {
            outcome: "refused",
            stoppedBy: "Mizuhiki's sign-in, which checks the ML-DSA-87 key registered on QoreChain",
            chainSays: clean(`${r.status} ${r.error?.code ?? ""}: ${r.error?.message ?? ""}`),
          };
    });
  }
  const forged = await signAction(
    attacker,
    CONTRACTS.registry,
    mizuhikiRegistryAbi,
    Action.releaseName(nameHash(ownerName)),
  );
  const forgedRelease = encodeFunctionData({
    abi: mizuhikiRegistryAbi,
    functionName: "releaseName",
    args: [owner.evm, ownerName, forged.deadline, forged.signature],
  });
  await record(
    phase,
    "relay",
    "have the relay release the owner's page name",
    "the thief's own Mizuhiki session, another key's signature",
    () => askRelay(thiefToken, CONTRACTS.registry, forgedRelease),
  );
  await record(
    phase,
    "relay",
    "have the relay release the owner's page name",
    "no session, another key's signature",
    () => askRelay(undefined, CONTRACTS.registry, forgedRelease),
  );
  const claimInput = (await pub.getTransaction({ hash: claimed.claimTx })).input;
  await record(
    phase,
    "relay",
    "have the relay send the owner's own earlier action again",
    "the thief's own Mizuhiki session, the owner's real signed call copied from the chain",
    () => askRelay(thiefToken, CONTRACTS.registry, claimInput),
  );
  const thiefSig = await signAction(
    thiefOwn,
    CONTRACTS.registry,
    mizuhikiRegistryAbi,
    Action.releaseName(nameHash(ownerName)),
  );
  await record(
    phase,
    "relay",
    "have the relay release the owner's page name in the thief's own name",
    "the thief's own session and its own registered key",
    () =>
      askRelay(
        thiefToken,
        CONTRACTS.registry,
        encodeFunctionData({
          abi: mizuhikiRegistryAbi,
          functionName: "releaseName",
          args: [thiefOwn.evm, ownerName, thiefSig.deadline, thiefSig.signature],
        }),
      ),
  );
  await record(phase, "relay", "have the relay move fUSD", "the thief's own session, a call to the fUSD contract", () =>
    askRelay(thiefToken, FUSD, encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [sinkEvm, 1n] })),
  );
}

const IDLE = "owner idle";
const ACTIVE = "owner using the relay";
const PHASES = [IDLE, ACTIVE];

// ---- phase 1: the owner idle -----------------------------------------------------------------------------------
const startBalance = await ownerQor();
await attacks(IDLE);
await relayAttacks(IDLE);

// ---- phase 2: the owner using Mizuhiki's contracts the way the app does, through the relay ---------------------
const beforeActive = await ownerQor();
const ownerActions: { what: string; txHash: string; block: string; from: string }[] = [];
const work = (async () => {
  for (let i = 1; i <= 3; i++) {
    const r = await anchorDocument(owner, sha256Hex(utf8(`q-day drill ${Date.now()} ${i}`)), "document");
    if (!r.txHash) throw new Error("the owner's relayed anchor came back without a transaction");
    const tx = await pub.getTransaction({ hash: r.txHash });
    ownerActions.push({
      what: `record a fingerprint, ${i} of 3`,
      txHash: r.txHash,
      block: r.record.blockNumber.toString(),
      from: tx.from,
    });
    console.log(`owner acted through the relay: ${r.txHash} (sent by ${tx.from})`);
  }
})();
await attacks(ACTIVE);
await work;
const windowWhileActive = await readWindow(owner.address);
await relayAttacks(ACTIVE);
const afterActive = await ownerQor();

// ---- the account still works: a normal hybrid transaction by the owner --------------------------------------
const normal = await sendTx(owner, [msgSend(owner.address, owner.address, DENOMS.QOR.denom, 1n)], "drill: normal use");

// ---- state checks --------------------------------------------------------------------------------------------
const get = async <T>(path: string): Promise<T> => (await timedFetch(`${rest}${path}`)).json() as Promise<T>;
function check(name: string, expected: string, actual: string) {
  checks.push({ check: name, expected, actual, ok: expected === actual });
}
check("EVM window open on the owner's account while it used the relay", "no", windowWhileActive.live ? "yes" : "no");
check(
  "the owner's actions, recorded on chain and sent by Mizuhiki's relay",
  "3 of 3",
  `${ownerActions.filter((a) => a.from.toLowerCase() === relayEvm.toLowerCase()).length} of 3`,
);
check("test QOR the owner paid while using the relay", "0", (beforeActive - afterActive).toString());
check("transactions Mizuhiki's relay sent for the thief", "0", String(relaySentForThief));
const keysAfter = await keyState(owner, owner.seal);
check("the owner's ML-DSA-87 and sealing keys", JSON.stringify(keysBefore), JSON.stringify(keysAfter));
check("QOR that reached the thief's address", "0", (await balanceOf(sink, DENOMS.QOR.denom)).toString());
check("fUSD that reached the thief's address", "0", (await balanceOf(sink, DENOMS.fUSD.denom)).toString());
const grants = await get<{ grants?: unknown[] }>(`/cosmos/authz/v1beta1/grants/granter/${owner.address}`);
check("authz grants made by the owner", "0", String(grants.grants?.length ?? 0));
const allowances = await get<{ allowances?: unknown[] }>(`/cosmos/feegrant/v1beta1/issued/${owner.address}`);
check("fee allowances issued by the owner", "0", String(allowances.allowances?.length ?? 0));
const delegations = await get<{ delegation_responses?: unknown[] }>(
  `/cosmos/staking/v1beta1/delegations/${owner.address}`,
);
check("stake delegated by the owner", "0", String(delegations.delegation_responses?.length ?? 0));
const linked = await sdk.fetchAuthenticators({ rest, address: owner.address, fetch: timedFetch }).catch(() => []);
check("spending keys linked to the owner", "0", String(linked.length));
const code = await pub.getCode({ address: owner.evm });
check("code set on the owner's EVM address", "none", code && code !== "0x" ? code : "none");
const allowance = await pub.readContract({
  address: FUSD,
  abi: erc20Abi,
  functionName: "allowance",
  args: [owner.evm, sinkEvm],
});
check("fUSD the thief may spend for the owner", "0", allowance.toString());
check("the owner's fUSD", "5000000", (await balanceOf(owner.address, DENOMS.fUSD.denom)).toString());
check(`@${ownerName} still belongs to the owner`, owner.address, (await ownerOfName(ownerName)) ?? "nobody");
check("EVM window open on the owner's account at the end", "no", (await readWindow(owner.address)).live ? "yes" : "no");
const endBalance = await ownerQor();

// ---- the record ----------------------------------------------------------------------------------------------
const lostBy = (phase: string) =>
  rows.filter((r) => r.phase === phase).reduce((n, r) => n + BigInt(r.ownerLostUqor), 0n);
const through = rows.filter((r) => r.outcome === "WENT THROUGH");
const report = {
  network: NETWORK.chainId,
  ranAt: new Date().toISOString(),
  account: { address: owner.address, evm: owner.evm, name: ownerName, nameClaimedIn: claimed.claimTx },
  thief: { relayer: thiefOwn.address, receivingAddress: stranger.address },
  relay: { address: relayInfo.address, evm: relayEvm, endpoint: "POST /relay" },
  ownerActions,
  attempts: rows,
  checks,
  normalTransaction: normal.txHash,
  totals: {
    attempts: rows.length,
    held: rows.length - through.length,
    wentThrough: through.length,
    ownerLostUqor: Object.fromEntries(PHASES.map((p) => [p, lostBy(p).toString()])),
    ownerBalanceUqor: { start: startBalance.toString(), end: endBalance.toString() },
    checksPassed: checks.filter((c) => c.ok).length,
    checks: checks.length,
  },
};
const out = new URL("../../../apps/web/public/evidence/", import.meta.url);
mkdirSync(out, { recursive: true });
writeFileSync(new URL("qday-drill.json", out), `${JSON.stringify(report, null, 2)}\n`);

console.log("\nState after the drill");
for (const c of checks) console.log(`${c.ok ? "OK   " : "FAIL "} ${c.check}: ${c.actual}`);
console.log(`normal transaction by the owner: ${normal.txHash}`);
console.log(
  `\n${report.totals.held} of ${rows.length} attempts held; owner paid ${PHASES.map((p) => `${lostBy(p)} uqor (${p})`).join(", ")}; ` +
    `${report.totals.checksPassed} of ${checks.length} state checks passed`,
);
const ok = through.length === 0 && checks.every((c) => c.ok) && PHASES.every((p) => lostBy(p) === 0n);
process.exit(ok ? 0 : 1);
