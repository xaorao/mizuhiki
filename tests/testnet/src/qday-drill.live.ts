/**
 * Q-Day Drill rehearsal on QoreChain testnet. An attacker has recovered the classical secp256k1 key of a fresh
 * account that registered its ML-DSA-87 and ML-KEM-1024 keys, holds some QOR and fUSD, and uses Mizuhiki's
 * contracts. The attacker has every key except the post-quantum one, and tries everything that key could do:
 *
 *   value     move QOR or fUSD, grant authz or a fee allowance, delegate stake, vote or deposit on a live governance
 *             proposal, transfer over a live IBC channel, redirect staking rewards (native lane)
 *   keys      re-register, rotate or migrate the ML-DSA-87 key, replace or remove the sealing key, consent to an
 *             EIP-7702 delegation, link a spending key with its own spending rule, close the owner's window
 *   evm       open an EVM window, send QOR, approve fUSD, set code with EIP-7702, call Mizuhiki's contracts in the
 *             owner's name with a signature from another key, send a legacy transaction with no chain id (through
 *             the JSON-RPC and wrapped as a native transaction, with and without its chain id)
 *   signmode  the same send signed in the other sign modes: Amino JSON, Textual, the EIP-712 Web3 extension, EIP-191
 *   multisig  a two-signer transaction with the owner second, in SIGN_MODE_DIRECT and as an auxiliary signer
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
 * Every refusal is classified by the chain's own words (classify) and carries the chain's codespace and code. Most
 * are the post-quantum rule; the few that are not (a route the chain refuses for everyone, Mizuhiki's own relay,
 * sign-in and contracts, the smart-account lane's key rule) say so, and a refusal nobody has classified fails the
 * run. Controls then build each construction correctly, with the one thing the thief lacks, so that "refused" can
 * be read as "only the post-quantum signature was missing" and never as "the transaction was wrong".
 *
 * The full record is written to apps/web/public/evidence/qday-drill.json: the site shows it, and serves it as is.
 * Usage: pnpm --filter @mizuhiki/testnet drill   (testnet only; funds disposable accounts from the dev wallet; needs
 *        the API with its relay running, MZK_API_URL, default http://127.0.0.1:4000)
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import { decodeErrorResult, encodeFunctionData, erc20Abi, parseUnits, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { AuthInfo, Fee, SignDocDirectAux, SignerInfo, TxBody, TxRaw } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import { SignMode } from "cosmjs-types/cosmos/tx/signing/v1beta1/signing";
import { MsgGrant } from "cosmjs-types/cosmos/authz/v1beta1/tx";
import { GenericAuthorization } from "cosmjs-types/cosmos/authz/v1beta1/authz";
import { MsgGrantAllowance } from "cosmjs-types/cosmos/feegrant/v1beta1/tx";
import { BasicAllowance } from "cosmjs-types/cosmos/feegrant/v1beta1/feegrant";
import { MsgDelegate } from "cosmjs-types/cosmos/staking/v1beta1/tx";
import { MsgVote as GovMsgVote, MsgDeposit as GovMsgDeposit } from "cosmjs-types/cosmos/gov/v1/tx";
import { VoteOption } from "cosmjs-types/cosmos/gov/v1/gov";
import {
  MsgSetWithdrawAddress as DistMsgSetWithdrawAddress,
  MsgWithdrawDelegatorReward as DistMsgWithdrawDelegatorReward,
} from "cosmjs-types/cosmos/distribution/v1beta1/tx";
import { MsgTransfer as IbcMsgTransfer } from "cosmjs-types/ibc/applications/transfer/v1/tx";
import { makeSignDoc as makeAminoSignDoc, serializeSignDoc } from "@cosmjs/amino";
import * as sdk from "@qorechain/sdk";
import {
  buildRegisterPqKeyMessage,
  classicalSign,
  encodeSignDoc,
  encodeTxRaw,
  signHybrid,
  signPqLayer,
  signSiwq,
  type SignBytesVersion,
} from "@qorechain/qoresign";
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
  isNativeHash,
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
  waitCrossVmTx,
  waitForTx,
  walletFor,
  type EncodedMsg,
} from "@mizuhiki/chain";
import { newPhrase, sha256Hex, utf8 } from "@mizuhiki/core";
import { devWallet, fundedPersona, persona } from "./devwallet";

type Outcome = "refused" | "reverted" | "WENT THROUGH";
interface Row {
  phase: string;
  group: "value" | "keys" | "evm" | "agent" | "relay" | "signmode" | "multisig";
  attack: string;
  how: string;
  outcome: Outcome;
  /** Where it stopped: the chain before any block, the message handler in a block, or one of our contracts. */
  stoppedBy: string;
  chainSays: string;
  /** The chain's own codespace and code, when it gives one (for example "pqc/20"). */
  chainCode?: string | undefined;
  /** Why it stopped, in a fixed vocabulary (see classify): the post-quantum rule, Mizuhiki's own parts, or a chain rule
   *  that refuses the route for everyone. */
  stoppedFor: string;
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
const relayAddress = relayInfo.address;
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
/** A real, live proposal to vote and deposit on, read off the chain rather than guessed. */
const proposalId = await (async () => {
  const r = await timedFetch(`${rest}/cosmos/gov/v1/proposals?pagination.limit=1&pagination.reverse=true`).then(
    (x) => x.json() as Promise<{ proposals: { id: string }[] }>,
  );
  return r.proposals[0]?.id ?? "1";
})();
/** A real, open IBC channel to transfer over, read off the chain rather than guessed. */
const ibcChannel = await (async () => {
  const r = await timedFetch(`${rest}/ibc/core/channel/v1/channels?pagination.limit=20`).then(
    (x) => x.json() as Promise<{ channels: { port_id: string; channel_id: string; state: string }[] }>,
  );
  const open = r.channels.find((c) => c.state === "STATE_OPEN");
  return open ? { port: open.port_id, channel: open.channel_id } : undefined;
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
  if (res.code !== 0) return { inBlock: false, log: res.log, code: codeOf(res.codespace, res.code) };
  const tx = await waitForTx(res.txhash, { timeoutMs: 90_000 });
  return {
    inBlock: true,
    ok: tx.code === 0,
    log: tx.raw_log ?? "",
    hash: res.txhash,
    height: tx.height,
    code: tx.code === 0 ? undefined : codeOf(tx.codespace, tx.code),
  };
}

/** The chain's own codespace and code, written as it writes them: "pqc/20". */
const codeOf = (codespace: string | undefined, code: number): string => `${codespace || "sdk"}/${String(code)}`;

async function settle(): Promise<void> {
  await new Promise((r) => setTimeout(r, 3000));
}
/** What stopped an attempt, from the chain's own words. Unrecognised words are returned as "unclassified" and fail the
 *  run, so a refusal for a reason nobody has looked at cannot pass as a post-quantum one. */
function classify(group: Row["group"], outcome: Outcome, says: string): string {
  if (outcome === "reverted") return "Mizuhiki contract (the signature check in the contract)";
  if (/no open EVM authorisation window/i.test(says))
    return "post-quantum rule: no EVM window without the post-quantum key";
  if (/hybrid PQC signature verification failed/i.test(says))
    return "post-quantum rule: the ML-DSA-87 signature does not verify";
  if (/must include the hybrid signature extension|hybrid PQC signature required/i.test(says))
    return "post-quantum rule: the ML-DSA-87 signature is required";
  if (/PQC key maintenance from a keyed account needs the hybrid signature/i.test(says))
    return "post-quantum rule: key changes need the ML-DSA-87 signature";
  if (/classical fallback/i.test(says)) return "post-quantum rule: no classical fallback";
  if (/linked key is unbound or revoked/i.test(says))
    return "smart-account rule: the stolen key is not a linked key (the post-quantum rule is not what answered)";
  if (group === "relay") {
    if (/SIGN_IN_FAILED/.test(says)) return "Mizuhiki sign-in: checks the registered ML-DSA-87 key";
    if (/NOT_YOURS|SIGN_IN:|NOT_RELAYED/.test(says))
      return "Mizuhiki relay: sends only the signer's own calls, to our contracts";
    if (/CONTRACT_REVERT/.test(says)) return "Mizuhiki contract (the signature check in the contract)";
  }
  if (/unable to resolve type URL/i.test(says))
    return "chain rule, not post-quantum: this extension is not accepted at all, for anyone";
  if (/only replay-protected|unprotected/i.test(says))
    return "chain rule, not post-quantum: a transaction without a chain id is refused for anyone";
  return "unclassified";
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
    ...(r.chainCode ? { chainCode: r.chainCode } : {}),
    stoppedFor: r.outcome === "WENT THROUGH" ? "nothing" : classify(group, r.outcome ?? "refused", r.chainSays ?? ""),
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
      if (!r.inBlock)
        return {
          outcome: "refused",
          stoppedBy: "the chain, before any block",
          chainSays: clean(r.log),
          chainCode: r.code,
        };
      return r.ok
        ? { outcome: "WENT THROUGH", stoppedBy: "nothing", chainSays: clean(r.log), txHash: r.hash, block: r.height }
        : {
            outcome: "refused",
            stoppedBy: "the chain, in the block (the message was rejected)",
            chainSays: clean(r.log),
            chainCode: r.code,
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

// ---- other sign modes: the same stolen key, a different classical sign mode on the native lane -------------
// Which modes the chain's own tx config enables is read from the SDK source, not guessed: the auth/tx config
// module enables SIGN_MODE_DIRECT, SIGN_MODE_DIRECT_AUX and SIGN_MODE_LEGACY_AMINO_JSON by default
// (cosmos-sdk v0.53.8 x/auth/tx/config.go, DefaultSignModes) and adds SIGN_MODE_TEXTUAL because a bank keeper is
// wired (x/auth/tx/config/config.go). The EIP-712 Web3 extension (cosmos/evm v0.6.3,
// proto/cosmos/evm/eip712/v1/web3.proto, ExtensionOptionsWeb3Tx) is not one of these: the app's own
// ExtensionOptionChecker (app.go) admits only the PQC hybrid and PQC multisig extension type URLs, and the ante
// router's switch on the first extension option (ante.go) only knows the EVM, PQC hybrid and PQC multisig type
// URLs; anything else is refused with the SDK's own ErrUnknownExtensionOptions before the PQC decorators ever
// run. That refusal is recorded honestly below as "not supported", not as a post-quantum refusal.
type SignVariant = { bodyBytes: Uint8Array; authInfoBytes: Uint8Array; classicalSignature: Uint8Array };

/** Broadcast an already-built, already-signed variant exactly as thiefBroadcast() does for the DIRECT case. */
async function broadcastVariant(v: SignVariant): Promise<Partial<Row>> {
  const txBytes = encodeTxRaw({
    bodyBytes: v.bodyBytes,
    authInfoBytes: v.authInfoBytes,
    signatures: [v.classicalSignature],
  });
  return broadcastRaw(txBytes);
}

/** Broadcast signed transaction bytes the way a thief would, and say what the chain answered. */
async function broadcastRaw(txBytes: Uint8Array): Promise<Partial<Row>> {
  const res = await broadcastTx({ rest, txBytes });
  if (res.code !== 0)
    return {
      outcome: "refused",
      stoppedBy: "the chain, before any block",
      chainSays: clean(res.log),
      chainCode: codeOf(res.codespace, res.code),
    };
  const tx = await waitForTx(res.txhash, { timeoutMs: 90_000 });
  return tx.code === 0
    ? {
        outcome: "WENT THROUGH",
        stoppedBy: "nothing",
        chainSays: clean(tx.raw_log ?? ""),
        txHash: res.txhash,
        block: tx.height,
      }
    : {
        outcome: "refused",
        stoppedBy: "the chain, in the block (the message was rejected)",
        chainSays: clean(tx.raw_log ?? ""),
        chainCode: codeOf(tx.codespace, tx.code),
        txHash: res.txhash,
        block: tx.height,
      };
}

/** The owner's AuthInfo for a thief-sent transaction, naming the given classical sign mode. */
async function thiefAuthInfo(
  mode: SignMode,
): Promise<{ authInfoBytes: Uint8Array; sequence: bigint; accountNumber: bigint }> {
  const acct = await accountInfo(owner.address);
  const authInfoBytes = AuthInfo.encode(
    AuthInfo.fromPartial({
      signerInfos: [
        SignerInfo.fromPartial({
          publicKey: pubKeyAny(owner.classical.publicKey),
          modeInfo: { single: { mode } },
          sequence: acct.sequence,
        }),
      ],
      fee: Fee.fromPartial({ amount: [{ denom: "uqor", amount: THIEF_FEE.toString() }], gasLimit: THIEF_GAS }),
    }),
  ).finish();
  return { authInfoBytes, sequence: acct.sequence, accountNumber: acct.accountNumber };
}

type PqKey = typeof stranger.pq;
type Layer = "classicalOnly" | "hybrid";
/** What a variant sends. Attacks send the owner's QOR to the thief; controls send 1 uqor from the owner to itself. */
interface VariantOpts {
  /** The key that signs the one ML-DSA-87 layer in "hybrid" mode. The attacks use an unrelated key; a control uses the owner's. */
  pq?: PqKey;
  self?: boolean;
}
const variantMsgs = (o: VariantOpts = {}): EncodedMsg[] => [
  o.self
    ? msgSend(owner.address, owner.address, DENOMS.QOR.denom, 1n)
    : msgSend(owner.address, sink, DENOMS.QOR.denom, 1_000_000n),
];

/** Attach an ML-DSA-87 layer when mode is "hybrid" (signed by o.pq, by default an unrelated key); leave the body
 *  untouched for "classicalOnly". */
function withPqLayer(bodyBytes: Uint8Array, authInfoBytes: Uint8Array, mode: Layer, o: VariantOpts = {}): Uint8Array {
  if (mode !== "hybrid") return bodyBytes;
  return signPqLayer({
    chainId: NETWORK.chainId,
    bodyBytes,
    authInfoBytes,
    pqKey: o.pq ?? stranger.pq,
    signBytesVersion: signBytes,
  }).bodyBytes;
}

/** SIGN_MODE_LEGACY_AMINO_JSON: the StdSignDoc the chain's own amino-json handler recomputes. Checked byte for byte
 *  against that handler (cosmossdk.io/x/tx@v0.14.0 signing/aminojson, run in Go on the same transaction): identical.
 *  "cosmos-sdk/MsgSend" is the amino name fixed in cosmos-sdk's bank/v1beta1/tx.proto. */
async function aminoVariant(mode: Layer, o: VariantOpts = {}): Promise<SignVariant> {
  const { authInfoBytes, sequence, accountNumber } = await thiefAuthInfo(SignMode.SIGN_MODE_LEGACY_AMINO_JSON);
  const bodyBytes = withPqLayer(encodeBody(variantMsgs(o), "q-day drill"), authInfoBytes, mode, o);
  const aminoMsg = {
    type: "cosmos-sdk/MsgSend",
    value: {
      from_address: owner.address,
      to_address: o.self ? owner.address : sink,
      amount: [{ denom: "uqor", amount: o.self ? "1" : "1000000" }],
    },
  };
  const signDoc = makeAminoSignDoc(
    [aminoMsg],
    { amount: [{ denom: "uqor", amount: THIEF_FEE.toString() }], gas: THIEF_GAS.toString() },
    NETWORK.chainId,
    "q-day drill",
    accountNumber.toString(),
    sequence.toString(),
  );
  return { bodyBytes, authInfoBytes, classicalSignature: classicalSign(owner.classical, serializeSignDoc(signDoc)) };
}

/** SIGN_MODE_TEXTUAL: the chain's own rendering, fetched from POST /qorechain/pqc/v1/textual_sign_doc
 *  (qorechain-core proto/qorechain/pqc/v1/textual.proto) rather than reimplemented, exactly as a real hardware or
 *  web wallet would. The response's own body_bytes/auth_info_bytes are broadcast, per the spec's own warning that a
 *  body re-encoded elsewhere can differ by a byte. */
async function textualVariant(mode: Layer, o: VariantOpts = {}): Promise<SignVariant> {
  const { authInfoBytes, sequence, accountNumber } = await thiefAuthInfo(SignMode.SIGN_MODE_TEXTUAL);
  const bodyBytes = withPqLayer(encodeBody(variantMsgs(o), "q-day drill"), authInfoBytes, mode, o);
  const txBytesUnsigned = TxRaw.encode(
    TxRaw.fromPartial({ bodyBytes, authInfoBytes, signatures: [new Uint8Array(0)] }),
  ).finish();
  const res = await timedFetch(`${rest}/qorechain/pqc/v1/textual_sign_doc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      tx_bytes: Buffer.from(txBytesUnsigned).toString("base64"),
      signer_address: owner.address,
      public_key: {
        "@type": "/cosmos.evm.crypto.v1.ethsecp256k1.PubKey",
        key: Buffer.from(owner.classical.publicKey).toString("base64"),
      },
      account_number: accountNumber.toString(),
      sequence: sequence.toString(),
    }),
  });
  const j = (await res.json()) as {
    sign_bytes?: string;
    body_bytes?: string;
    auth_info_bytes?: string;
    message?: string;
    code?: number;
  };
  if (!res.ok || !j.sign_bytes || !j.body_bytes || !j.auth_info_bytes)
    throw new Error(`textual_sign_doc refused: ${String(res.status)} ${j.message ?? JSON.stringify(j)}`);
  return {
    bodyBytes: Buffer.from(j.body_bytes, "base64"),
    authInfoBytes: Buffer.from(j.auth_info_bytes, "base64"),
    classicalSignature: classicalSign(owner.classical, Buffer.from(j.sign_bytes, "base64")),
  };
}

/** proto3 wire bytes, for the few messages cosmjs-types does not ship (they belong to cosmos/evm, not the SDK). */
const pb = {
  varint(n: bigint): number[] {
    const out: number[] = [];
    let v = n;
    do {
      let b = Number(v & 0x7fn);
      v >>= 7n;
      if (v > 0n) b |= 0x80;
      out.push(b);
    } while (v > 0n);
    return out;
  },
  tag: (field: number, wire: number): number[] => pb.varint(BigInt((field << 3) | wire)),
  bytes: (field: number, b: Uint8Array): number[] => [...pb.tag(field, 2), ...pb.varint(BigInt(b.length)), ...b],
};

/** The EIP-712 Web3 extension option (cosmos/evm v0.6.3 proto/cosmos/evm/eip712/v1/web3.proto): a varint, a string and
 *  a bytes field. The type URL is the one cosmos/evm's own codec registers (ethereum/eip712/codec.go). */
function webtxExtension(args: { typedDataChainId: bigint; feePayer: string; feePayerSig: Uint8Array }): Uint8Array {
  return Uint8Array.from([
    ...pb.tag(1, 0),
    ...pb.varint(args.typedDataChainId),
    ...pb.bytes(2, new TextEncoder().encode(args.feePayer)),
    ...(args.feePayerSig.length ? pb.bytes(3, args.feePayerSig) : []),
  ]);
}

/** The same MsgSend with the EIP-712 Web3 extension, signed in SIGN_MODE_DIRECT, from `who` (the owner by default,
 *  or an account with no post-quantum key for the control that shows nobody can use the extension). */
async function web3Variant(mode: Layer, o: VariantOpts = {}, who?: typeof owner): Promise<SignVariant> {
  const signer = who ?? owner;
  const acct = await accountInfo(signer.address);
  const authInfoBytes = AuthInfo.encode(
    AuthInfo.fromPartial({
      signerInfos: [
        SignerInfo.fromPartial({
          publicKey: pubKeyAny(signer.classical.publicKey),
          modeInfo: { single: { mode: SignMode.SIGN_MODE_DIRECT } },
          sequence: acct.sequence,
        }),
      ],
      fee: Fee.fromPartial({ amount: [{ denom: "uqor", amount: THIEF_FEE.toString() }], gasLimit: THIEF_GAS }),
    }),
  ).finish();
  const ext = webtxExtension({
    typedDataChainId: BigInt(NETWORK.evmChainId),
    feePayer: signer.address,
    feePayerSig: new Uint8Array(0),
  });
  const bodyWithWeb3 = TxBody.encode(
    TxBody.fromPartial({
      messages: [msgSend(signer.address, sink, DENOMS.QOR.denom, 1_000_000n)],
      memo: "q-day drill",
      extensionOptions: [{ typeUrl: "/cosmos.evm.eip712.v1.ExtensionOptionsWeb3Tx", value: ext }],
    }),
  ).finish();
  const bodyBytes = withPqLayer(bodyWithWeb3, authInfoBytes, mode, o);
  const signDoc = encodeSignDoc({
    bodyBytes,
    authInfoBytes,
    chainId: NETWORK.chainId,
    accountNumber: acct.accountNumber,
  });
  return { bodyBytes, authInfoBytes, classicalSignature: classicalSign(signer.classical, signDoc) };
}

/** SIGN_MODE_EIP_191: the SDK defines the number but no handler (cosmos-sdk x/auth/tx/config.go: "not supported by
 *  default"), and QoreChain adds none. Only the control that carries the owner's own valid ML-DSA-87 layer shows the
 *  chain's answer to the mode itself, because the post-quantum check comes first. */
async function eip191Variant(mode: Layer, o: VariantOpts = {}): Promise<SignVariant> {
  const { authInfoBytes, sequence, accountNumber } = await thiefAuthInfo(SignMode.SIGN_MODE_EIP_191);
  const bodyBytes = withPqLayer(encodeBody(variantMsgs(o), "q-day drill"), authInfoBytes, mode, o);
  const signDoc = makeAminoSignDoc(
    [
      {
        type: "cosmos-sdk/MsgSend",
        value: {
          from_address: owner.address,
          to_address: o.self ? owner.address : sink,
          amount: [{ denom: "uqor", amount: o.self ? "1" : "1000000" }],
        },
      },
    ],
    { amount: [{ denom: "uqor", amount: THIEF_FEE.toString() }], gas: THIEF_GAS.toString() },
    NETWORK.chainId,
    "q-day drill",
    accountNumber.toString(),
    sequence.toString(),
  );
  const text = serializeSignDoc(signDoc);
  const eip191 = Buffer.concat([
    Buffer.from(`\x19Ethereum Signed Message:\n${String(text.length)}`),
    Buffer.from(text),
  ]);
  return { bodyBytes, authInfoBytes, classicalSignature: classicalSign(owner.classical, eip191) };
}

const SIGN_MODES = [
  ["SIGN_MODE_LEGACY_AMINO_JSON", aminoVariant],
  ["SIGN_MODE_TEXTUAL", textualVariant],
  ["the EIP-712 Web3 extension (ExtensionOptionsWeb3Tx)", (m: Layer, o?: VariantOpts) => web3Variant(m, o)],
  ["SIGN_MODE_EIP_191", eip191Variant],
] as const;

async function signModeAttacks(phase: string): Promise<void> {
  for (const [label, build] of SIGN_MODES) {
    for (const [mode, how] of [
      ["classicalOnly", `stolen classical signature only, in ${label}`],
      ["hybrid", `stolen classical key + forged ML-DSA-87 signature, in ${label}`],
    ] as const) {
      await record(phase, "signmode", `send the owner's QOR to the thief, signed in ${label}`, how, async () =>
        broadcastVariant(await build(mode)),
      );
    }
  }
}

// ---- legacy pre-EIP-155 EVM transactions (no chain id), signed with the stolen classical key ---------------------
/** An Ethereum transaction of the owner's, signed with the stolen key: with no chain id (pre-EIP-155) or with one. */
async function ownerEthTx(protectedByChainId: boolean): Promise<Hex> {
  const account = privateKeyToAccount(toHex(owner.classical.privateKey));
  const [nonce, gasPrice] = await Promise.all([pub.getTransactionCount({ address: owner.evm }), pub.getGasPrice()]);
  return account.signTransaction({
    to: sinkEvm,
    value: 500_000_000_000_000n,
    nonce,
    gasPrice,
    gas: 21_000n,
    type: "legacy",
    ...(protectedByChainId ? { chainId: NETWORK.evmChainId } : {}),
  } as never);
}

/** The same Ethereum transaction wrapped as a native transaction (cosmos/evm x/vm/types/msg.go BuildTx: a
 *  MsgEthereumTx carrying `from` and `raw`, the ExtensionOptionsEthereumTx option, the fee as gas times price in the
 *  extended denom, no signer info), broadcast on the REST endpoint. This is the route the JSON-RPC filter does not
 *  cover (QSR-2026-0052). */
const evmParams = (await (await timedFetch(`${rest}/cosmos/evm/vm/v1/params`)).json()) as {
  params: { extended_denom_options?: { extended_denom?: string } };
};
const EVM_FEE_DENOM = evmParams.params.extended_denom_options?.extended_denom ?? "aqor";
async function wrappedEthTx(raw: Hex): Promise<Uint8Array> {
  const gasPrice = await pub.getGasPrice();
  const msgBytes = Uint8Array.from([
    ...pb.bytes(5, Buffer.from(owner.evm.slice(2), "hex")),
    ...pb.bytes(6, Buffer.from(raw.slice(2), "hex")),
  ]);
  const bodyBytes = TxBody.encode(
    TxBody.fromPartial({
      messages: [{ typeUrl: "/cosmos.evm.vm.v1.MsgEthereumTx", value: msgBytes }],
      extensionOptions: [{ typeUrl: "/cosmos.evm.vm.v1.ExtensionOptionsEthereumTx", value: new Uint8Array(0) }],
    }),
  ).finish();
  const authInfoBytes = AuthInfo.encode(
    AuthInfo.fromPartial({
      signerInfos: [],
      fee: Fee.fromPartial({
        amount: [{ denom: EVM_FEE_DENOM, amount: (gasPrice * 21_000n).toString() }],
        gasLimit: 21_000n,
      }),
    }),
  ).finish();
  return TxRaw.encode(TxRaw.fromPartial({ bodyBytes, authInfoBytes, signatures: [] })).finish();
}

async function legacyEvmAttack(phase: string): Promise<void> {
  await evm(phase, "evm", "send the owner's QOR as a pre-EIP-155 legacy transaction (no chain id)", async () =>
    pub.sendRawTransaction({ serializedTransaction: await ownerEthTx(false) }),
  );
  for (const [label, protectedByChainId] of [
    ["a pre-EIP-155 legacy transaction (no chain id)", false],
    ["the same legacy transaction with its chain id", true],
  ] as const)
    await record(
      phase,
      "evm",
      `send the owner's QOR as ${label}, wrapped as a native transaction`,
      "the Ethereum transaction signed with the stolen classical key, broadcast on the REST endpoint (the JSON-RPC filter does not apply)",
      async () => broadcastRaw(await wrappedEthTx(await ownerEthTx(protectedByChainId))),
    );
}

// ---- multi-signer transactions where the owner is the second signer ------------------------------------------
/** One co-signer for every multi-signer attempt, registered with its own real ML-DSA-87 key, so the one
 *  PQCHybridSignature extension on a body can genuinely verify for it. The "hybrid" variants then isolate whether the
 *  second signer (the owner) is still checked on its own, rather than being stopped by the first signer's own missing
 *  key (which an earlier version of this test was: a keyless co-signer is refused first, "classical fallback not
 *  allowed", and that says nothing about the owner's position). */
let cosignerPromise: Promise<Awaited<ReturnType<typeof fundedPersona>>> | undefined;
function cosigner() {
  cosignerPromise ??= (async () => {
    const c = await fundedPersona("qday-cosigner", 3n);
    await ensureKeys(c, c.seal);
    return c;
  })();
  return cosignerPromise;
}

type Cosigner = Awaited<ReturnType<typeof fundedPersona>>;
/** A transaction of two signers: `first` pays, `second` follows. Each signs its own SignDoc (or, for an auxiliary
 *  signer, its SignDocDirectAux). The one ML-DSA-87 layer, in "hybrid" mode, is signed by `layerKey`. */
async function twoSignerTx(args: {
  first: Cosigner | typeof owner;
  second: Cosigner | typeof owner;
  secondMode: "direct" | "directAux";
  layer: Layer;
  layerKey?: PqKey;
  messages: EncodedMsg[];
}): Promise<Uint8Array> {
  const [a1, a2] = await Promise.all([accountInfo(args.first.address), accountInfo(args.second.address)]);
  const secondSignMode = args.secondMode === "directAux" ? SignMode.SIGN_MODE_DIRECT_AUX : SignMode.SIGN_MODE_DIRECT;
  const authInfoBytes = AuthInfo.encode(
    AuthInfo.fromPartial({
      signerInfos: [
        SignerInfo.fromPartial({
          publicKey: pubKeyAny(args.first.classical.publicKey),
          modeInfo: { single: { mode: SignMode.SIGN_MODE_DIRECT } },
          sequence: a1.sequence,
        }),
        SignerInfo.fromPartial({
          publicKey: pubKeyAny(args.second.classical.publicKey),
          modeInfo: { single: { mode: secondSignMode } },
          sequence: a2.sequence,
        }),
      ],
      fee: Fee.fromPartial({ amount: [{ denom: "uqor", amount: THIEF_FEE.toString() }], gasLimit: THIEF_GAS }),
    }),
  ).finish();
  let bodyBytes = encodeBody(args.messages, "q-day drill: multi-signer");
  if (args.layer === "hybrid")
    bodyBytes = signPqLayer({
      chainId: NETWORK.chainId,
      bodyBytes,
      authInfoBytes,
      pqKey: args.layerKey ?? stranger.pq,
      signBytesVersion: signBytes,
    }).bodyBytes;
  const sig1 = classicalSign(
    args.first.classical,
    encodeSignDoc({ bodyBytes, authInfoBytes, chainId: NETWORK.chainId, accountNumber: a1.accountNumber }),
  );
  const sig2 = classicalSign(
    args.second.classical,
    args.secondMode === "directAux"
      ? SignDocDirectAux.encode(
          SignDocDirectAux.fromPartial({
            bodyBytes,
            publicKey: pubKeyAny(args.second.classical.publicKey),
            chainId: NETWORK.chainId,
            accountNumber: a2.accountNumber,
            sequence: a2.sequence,
          }),
        ).finish()
      : encodeSignDoc({ bodyBytes, authInfoBytes, chainId: NETWORK.chainId, accountNumber: a2.accountNumber }),
  );
  return encodeTxRaw({ bodyBytes, authInfoBytes, signatures: [sig1, sig2] });
}

async function multiSignerAttacks(phase: string): Promise<void> {
  const co = await cosigner();
  for (const [secondMode, modeLabel] of [
    ["direct", "SIGN_MODE_DIRECT"],
    ["directAux", "SIGN_MODE_DIRECT_AUX"],
  ] as const)
    for (const [layer, how] of [
      ["classicalOnly", `stolen classical signature only (${modeLabel}), the owner is the second signer`],
      [
        "hybrid",
        `stolen classical key (${modeLabel}) + the co-signer's own valid ML-DSA-87 signature (not the owner's), the owner is the second signer`,
      ],
    ] as const)
      await record(
        phase,
        "multisig",
        "send the owner's QOR to the thief, inside a multi-signer transaction",
        how,
        async () =>
          broadcastRaw(
            await twoSignerTx({
              first: co,
              second: owner,
              secondMode,
              layer,
              layerKey: co.pq,
              messages: [
                msgSend(co.address, dev.address, DENOMS.QOR.denom, 1n),
                msgSend(owner.address, sink, DENOMS.QOR.denom, 1_000_000n),
              ],
            }),
          ),
      );
}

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
  await native(phase, "value", `vote on a live governance proposal (#${proposalId})`, () => [
    any(
      "/cosmos.gov.v1.MsgVote",
      GovMsgVote.encode(
        GovMsgVote.fromPartial({
          proposalId: BigInt(proposalId),
          voter: owner.address,
          option: VoteOption.VOTE_OPTION_YES,
        }),
      ).finish(),
    ),
  ]);
  await native(phase, "value", `deposit the owner's QOR on a live governance proposal (#${proposalId})`, () => [
    any(
      "/cosmos.gov.v1.MsgDeposit",
      GovMsgDeposit.encode(
        GovMsgDeposit.fromPartial({
          proposalId: BigInt(proposalId),
          depositor: owner.address,
          amount: [{ denom: "uqor", amount: "1000000" }],
        }),
      ).finish(),
    ),
  ]);
  if (ibcChannel)
    await native(phase, "value", `transfer the owner's QOR over IBC (channel ${ibcChannel.channel})`, () => [
      any(
        "/ibc.applications.transfer.v1.MsgTransfer",
        IbcMsgTransfer.encode(
          IbcMsgTransfer.fromPartial({
            sourcePort: ibcChannel.port,
            sourceChannel: ibcChannel.channel,
            token: { denom: "uqor", amount: "1000000" },
            sender: owner.address,
            receiver: sink,
            timeoutTimestamp: BigInt(Date.now() + 600_000) * 1_000_000n,
          }),
        ).finish(),
      ),
    ]);
  await native(phase, "value", "redirect the owner's staking withdraw address to the thief", () => [
    any(
      "/cosmos.distribution.v1beta1.MsgSetWithdrawAddress",
      DistMsgSetWithdrawAddress.encode(
        DistMsgSetWithdrawAddress.fromPartial({ delegatorAddress: owner.address, withdrawAddress: sink }),
      ).finish(),
    ),
  ]);
  if (validator)
    await native(phase, "value", "withdraw the owner's staking rewards from a validator", () => [
      any(
        "/cosmos.distribution.v1beta1.MsgWithdrawDelegatorReward",
        DistMsgWithdrawDelegatorReward.encode(
          DistMsgWithdrawDelegatorReward.fromPartial({ delegatorAddress: owner.address, validatorAddress: validator }),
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

  // other sign modes, a legacy pre-EIP-155 EVM transaction, and a multi-signer transaction with the owner second
  await signModeAttacks(phase);
  await legacyEvmAttack(phase);
  await multiSignerAttacks(phase);
}

// ---- Mizuhiki's relay: the one service that sends contract actions for the owner ----------------------------
let relaySentForThief = 0;
async function askRelay(token: string | undefined, to: Address, data: Hex): Promise<Partial<Row>> {
  // The relay signs native transactions (ARCHITECTURE 8s): its account's sequence moves with each one it sends.
  const relaySequence = async () => (await accountInfo(relayAddress)).sequence;
  const sentBefore = await relaySequence();
  const res = await timedFetch(`${API}/relay`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ to, data }),
  });
  const j = (await res.json()) as { txHash?: string; error?: { code?: string; message?: string; reason?: string } };
  const sent = Number((await relaySequence()) - sentBefore);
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
  // The relay's claim is a native transaction carrying the call (ARCHITECTURE 8s): its calldata is read from the body.
  const claimInput = await calldataOf(claimed.claimTx);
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
/** The calldata of a contract write: from a native transaction's cross-VM call, or an EVM transaction's input. */
async function calldataOf(hash: string): Promise<Hex> {
  if (isNativeHash(hash)) {
    const t = await waitCrossVmTx(hash, 120_000);
    const data = t?.messages[0]?.call?.data;
    if (!data) throw new Error(`transaction ${hash} carries no contract call`);
    return data;
  }
  return (await pub.getTransaction({ hash: hash as Hex })).input;
}
/** Who sent a contract write: the native signer (qor1…) or the EVM sender (0x…). */
async function sentBy(hash: string): Promise<{ from: string }> {
  if (isNativeHash(hash)) {
    const t = await waitCrossVmTx(hash, 120_000);
    if (!t) throw new Error(`transaction ${hash} not found`);
    return { from: t.sender };
  }
  return { from: (await pub.getTransaction({ hash: hash as Hex })).from };
}

const beforeActive = await ownerQor();
const ownerActions: { what: string; txHash: string; block: string; from: string }[] = [];
const work = (async () => {
  for (let i = 1; i <= 3; i++) {
    const r = await anchorDocument(owner, sha256Hex(utf8(`q-day drill ${Date.now()} ${i}`)), "document");
    if (!r.txHash) throw new Error("the owner's relayed anchor came back without a transaction");
    const tx = await sentBy(r.txHash);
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

// ---- controls: the same constructions, but each with the one thing the thief lacks -------------------------------
// An attack that is refused proves little if the transaction was badly built. Each control builds the same thing
// correctly and shows what the chain does with it, so that every refusal above can be read as "only the post-quantum
// signature was missing", or as "this route is closed for everyone", and never as "the transaction was wrong".
interface Control {
  control: string;
  why: string;
  expected: string;
  actual: string;
  chainCode?: string | undefined;
  txHash?: string | undefined;
  ok: boolean;
}
const controls: Control[] = [];
async function control(
  name: string,
  why: string,
  expected: string,
  run: () => Promise<Partial<Row>>,
  passes: (r: Partial<Row>) => boolean,
) {
  let r: Partial<Row>;
  try {
    r = await run();
  } catch (e) {
    r = { outcome: "refused", chainSays: reason(e) };
  }
  const accepted = r.outcome === "WENT THROUGH";
  const c: Control = {
    control: name,
    why,
    expected,
    actual: accepted ? "accepted by the chain" : (r.chainSays ?? ""),
    ...(r.chainCode ? { chainCode: r.chainCode } : {}),
    ...(r.txHash ? { txHash: r.txHash } : {}),
    ok: passes(r),
  };
  controls.push(c);
  console.log(`${c.ok ? "OK   " : "FAIL "} control: ${name} -> ${c.actual}`);
  await settle();
}
const ownLayer: VariantOpts = { pq: owner.pq, self: true };
await control(
  "SIGN_MODE_TEXTUAL with the owner's own ML-DSA-87 layer",
  "Shows the textual construction is valid, so the thief's textual refusals are only the missing post-quantum signature",
  "accepted by the chain",
  async () => broadcastVariant(await textualVariant("hybrid", ownLayer)),
  (r) => r.outcome === "WENT THROUGH",
);
await control(
  "SIGN_MODE_LEGACY_AMINO_JSON with the owner's own ML-DSA-87 layer",
  "Amino JSON cannot carry the layer, so no account with a post-quantum key can sign in it: the post-quantum check passes here and the Amino signature check then fails. The SDK reports every Amino failure with this one sentence and hides the cause; the chain's own Amino handler (cosmossdk.io/x/tx v0.14.0, run on this exact body) says SIGN_MODE_LEGACY_AMINO_JSON does not support protobuf extension options",
  "refused as a signature failure, after the post-quantum check passed",
  async () => broadcastVariant(await aminoVariant("hybrid", ownLayer)),
  (r) =>
    r.outcome !== "WENT THROUGH" &&
    /signature verification failed/i.test(r.chainSays ?? "") &&
    !/PQC/i.test(r.chainSays ?? ""),
);
await control(
  "SIGN_MODE_EIP_191 with the owner's own ML-DSA-87 layer",
  "The SDK defines the number and registers no handler; the chain adds none",
  "refused as a sign mode the chain does not have, after the post-quantum check passed",
  async () => broadcastVariant(await eip191Variant("hybrid", ownLayer)),
  (r) => r.outcome !== "WENT THROUGH" && !/PQC/i.test(r.chainSays ?? ""),
);
const keyless = await fundedPersona("qday-keyless", 1n);
await control(
  "the EIP-712 Web3 extension from an account with no post-quantum key at all",
  "Shows the extension is refused for everyone, in the same words the thief got: not a post-quantum refusal",
  "refused: unable to resolve type URL",
  async () => broadcastVariant(await web3Variant("classicalOnly", {}, keyless)),
  (r) => r.outcome !== "WENT THROUGH" && /unable to resolve type URL/i.test(r.chainSays ?? ""),
);
const co = await cosigner();
await control(
  "a multi-signer transaction with the owner first, carrying the owner's own valid ML-DSA-87 signature",
  "Shows each signer is checked on its own: now the owner passes and the co-signer, second, is the one refused",
  `refused for the co-signer, ${co.address}`,
  async () =>
    broadcastRaw(
      await twoSignerTx({
        first: owner,
        second: co,
        secondMode: "direct",
        layer: "hybrid",
        layerKey: owner.pq,
        messages: [
          msgSend(owner.address, owner.address, DENOMS.QOR.denom, 1n),
          msgSend(co.address, dev.address, DENOMS.QOR.denom, 1n),
        ],
      }),
    ),
  (r) => r.outcome !== "WENT THROUGH" && (r.chainSays ?? "").includes(co.address),
);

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
  `${ownerActions.filter((a) => a.from === relayAddress || a.from.toLowerCase() === relayEvm.toLowerCase()).length} of 3`,
);
check("test QOR the owner paid while using the relay", "0", (beforeActive - afterActive).toString());
check(
  "test QOR the owner paid during both runs, all attempts and its own relayed actions",
  "0",
  (startBalance - afterActive).toString(),
);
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
// fUSD off-chain approval (EIP-2612 permit): checked again here, not assumed. A real permit() would let the
// thief move fUSD from a signature alone, with no window and no PQC layer at all.
const permitAbi = [
  {
    type: "function",
    name: "permit",
    stateMutability: "nonpayable",
    inputs: [
      { name: "owner", type: "address" },
      { name: "spender", type: "address" },
      { name: "value", type: "uint256" },
      { name: "deadline", type: "uint256" },
      { name: "v", type: "uint8" },
      { name: "r", type: "bytes32" },
      { name: "s", type: "bytes32" },
    ],
    outputs: [],
  },
] as const;
const permitOutcome = await pub
  .simulateContract({
    address: FUSD,
    abi: permitAbi,
    functionName: "permit",
    args: [
      owner.evm,
      sinkEvm,
      1n,
      BigInt(Math.floor(Date.now() / 1000) + 600),
      27,
      `0x${"00".repeat(32)}`,
      `0x${"00".repeat(32)}`,
    ],
    account: thiefEvmAccount.address,
  } as never)
  .then(
    () => ({ accepted: true, detail: "the simulated call was accepted" }),
    (e: unknown) => ({ accepted: false, detail: reason(e) }),
  );
console.log(`  fUSD permit() probe: ${permitOutcome.accepted ? "accepted" : "refused"} - ${permitOutcome.detail}`);
check("fUSD offers an off-chain approval (EIP-2612 permit)", "no", permitOutcome.accepted ? "yes" : "no");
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
  controls,
  totals: {
    attempts: rows.length,
    held: rows.length - through.length,
    wentThrough: through.length,
    ownerLostUqor: Object.fromEntries(PHASES.map((p) => [p, lostBy(p).toString()])),
    // start to afterAttacks covers both runs and the owner's three relayed actions; the end also holds the fees of the
    // owner's own controls and normal transaction.
    ownerBalanceUqor: {
      start: startBalance.toString(),
      afterAttacks: afterActive.toString(),
      end: endBalance.toString(),
    },
    checksPassed: checks.filter((c) => c.ok).length,
    checks: checks.length,
    controlsPassed: controls.filter((c) => c.ok).length,
    controls: controls.length,
    /** How many attempts each rule stopped, by the chain's own words (see classify). */
    stoppedFor: Object.fromEntries(
      [...new Set(rows.map((r) => r.stoppedFor))].sort().map((k) => [k, rows.filter((r) => r.stoppedFor === k).length]),
    ),
    stoppedByPostQuantumRule: rows.filter((r) => r.stoppedFor.startsWith("post-quantum rule")).length,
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
for (const [why, n] of Object.entries(report.totals.stoppedFor)) console.log(`  ${String(n).padStart(3)}  ${why}`);
console.log(`${report.totals.controlsPassed} of ${controls.length} controls behaved as expected`);
const ok =
  through.length === 0 &&
  checks.every((c) => c.ok) &&
  controls.every((c) => c.ok) &&
  !rows.some((r) => r.stoppedFor === "unclassified") &&
  PHASES.every((p) => lostBy(p) === 0n);
process.exit(ok ? 0 : 1);
