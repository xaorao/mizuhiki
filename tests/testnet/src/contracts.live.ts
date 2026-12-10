/**
 * The live contract suite: the deployed contracts on QoreChain testnet, real ML-DSA-87 keys registered with the real
 * key-status precompile, real signatures checked by the real pqcVerify precompile.
 *
 * Every attack is first refused in a simulation against the live contracts (the same code and state a transaction
 * would meet). The ones that matter most are then also sent as real transactions, with enough gas to be included, so
 * each refusal has a transaction hash anyone can open: it reverted on chain and changed nothing. The honest steps land
 * and are relayed by another account, since authority is the post-quantum signature, not the sender.
 *
 * The record is written to apps/web/public/evidence/contracts-live.json (the proof page shows it).
 *
 *   pnpm --filter @mizuhiki/testnet contracts:live
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { newRoomId, randomBytes, roomIdBytes32, toHex as hexOf } from "@mizuhiki/core";
import {
  Action,
  CONTRACTS,
  NETWORK,
  anchorBookAbi,
  bytes32Text,
  capsuleVaultAbi,
  closeWindow,
  commitAges,
  escrowDepositAddress,
  escrowDepositAddressesAbi,
  escrowIdOf,
  escrowOrderRef,
  msgSend,
  qorOf,
  readAttempt,
  recoveryAttemptId,
  recoveryVaultAbi,
  secretHashOf,
  sendTx,
  shopEscrowAbi,
  DENOMS,
  ZERO_ADDRESS,
  type EscrowTerms,
  commitmentFor,
  ensureKeys,
  explainEvmError,
  localDigest,
  mizuhikiRegistryAbi,
  nameHash,
  newCapsuleId,
  openWindow,
  publicClient,
  signAction,
  signedBytes,
  snapshot,
  walletFor,
  writeContract,
} from "@mizuhiki/chain";
import { getAddress, keccak256, toBytes, toHex, type Abi, type Address, type Hex } from "viem";
import { pqSign } from "@qorechain/qoresign";
import { fundedPersona, type Persona } from "./devwallet";

interface Row {
  name: string;
  ok: boolean;
  /** What happened: the contract error that refused it, or what landed. */
  outcome: string;
  /** For attacks sent as real transactions, and for honest steps: the transaction on QoreChain. */
  txHash?: Hex;
  block?: string;
}
const rows: Row[] = [];
const record = (r: Row) => {
  rows.push(r);
  console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}: ${r.outcome}${r.txHash ? ` ${r.txHash}` : ""}`);
};

const pub = publicClient();
type Call = { address: Address; abi: Abi; functionName: string; args: readonly unknown[]; value?: bigint };
const registry = (functionName: string, args: readonly unknown[]): Call => ({
  address: CONTRACTS.registry,
  abi: mizuhikiRegistryAbi,
  functionName,
  args,
});
const vault = (functionName: string, args: readonly unknown[]): Call => ({
  address: CONTRACTS.vault,
  abi: capsuleVaultAbi,
  functionName,
  args,
});
const book = (functionName: string, args: readonly unknown[]): Call => ({
  address: CONTRACTS.anchorBook,
  abi: anchorBookAbi,
  functionName,
  args,
});
const shop = (functionName: string, args: readonly unknown[], value?: bigint): Call => ({
  address: CONTRACTS.shopEscrow,
  abi: shopEscrowAbi,
  functionName,
  args,
  ...(value === undefined ? {} : { value }),
});
// depositFor calls the escrow, whose refusals (EntryExists, BadTerms...) bubble up: decode them by the escrow's errors.
const depositAddressesWithEscrowErrors = [
  ...escrowDepositAddressesAbi,
  ...shopEscrowAbi.filter((x) => x.type === "error"),
] as Abi;
const depositAddresses = (functionName: string, args: readonly unknown[], value?: bigint): Call => ({
  address: CONTRACTS.escrowAddresses,
  abi: depositAddressesWithEscrowErrors,
  functionName,
  args,
  ...(value === undefined ? {} : { value }),
});
const recovery = (functionName: string, args: readonly unknown[]): Call => ({
  address: CONTRACTS.recoveryVault,
  abi: recoveryVaultAbi,
  functionName,
  args,
});

/** The contract error a call meets now, from the live contract (undefined: it would be accepted). */
async function refusalOf(sender: Persona, call: Call, gas?: bigint): Promise<string | undefined> {
  try {
    await pub.simulateContract({ ...call, account: sender.evm, ...(gas ? { gas } : {}) } as never);
    return undefined;
  } catch (e) {
    const err = explainEvmError(e);
    return err.code === "CONTRACT_REVERT" ? (err.detail ?? "reverted") : `${err.code} ${err.detail ?? err.message}`;
  }
}

/** An attack, refused in simulation against the live contract with exactly `errorName`. */
async function refused(name: string, errorName: string, sender: Persona, call: Call): Promise<void> {
  const why = await refusalOf(sender, call);
  record({ name, ok: why === errorName, outcome: why ? `refused: ${why}` : "ACCEPTED" });
}

/**
 * An attack sent as a real transaction (explicit gas, no simulation first), so the refusal is on chain: it must be
 * included and revert, change nothing, and still meet `errorName` when simulated afterwards.
 */
async function refusedOnChain(
  name: string,
  errorName: string,
  sender: Persona,
  call: Call,
  gas = 1_500_000n,
): Promise<void> {
  const before = await refusalOf(sender, call, gas);
  if (before !== errorName) {
    record({ name, ok: false, outcome: `refused for another reason before sending: ${before ?? "ACCEPTED"}` });
    return;
  }
  const hash = await walletFor(sender).writeContract({ ...call, gas });
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  const after = await refusalOf(sender, call, gas);
  record({
    name,
    ok: r.status === "reverted" && after === errorName,
    outcome: r.status === "reverted" ? `reverted on chain: ${errorName}` : "LANDED",
    txHash: hash,
    block: r.blockNumber.toString(),
  });
}

/** An honest step, sent by `sender` (often another account than the signer: anyone may relay). */
async function lands(name: string, sender: Persona, call: Call): Promise<Hex> {
  const r = await writeContract(sender, call as never);
  record({ name, ok: true, outcome: `landed, gas ${r.gasUsed}`, txHash: r.txHash, block: r.blockNumber.toString() });
  return r.txHash;
}

/** `who` signs `as_`'s next action with `who`'s key: the right digest, the wrong key (a forger, unless who = as_). */
async function signAs(
  who: Persona,
  as_: Address,
  contract: Address,
  abi: Abi,
  actionHash: Hex,
  o: { deadline?: bigint; chainId?: bigint; noPrefix?: boolean } = {},
): Promise<{ signature: Hex; deadline: bigint }> {
  const snap = await snapshot();
  const nonce = (await pub.readContract({ address: contract, abi, functionName: "nonceOf", args: [as_] })) as bigint;
  const deadline = o.deadline ?? snap.time + 600n;
  const digest = localDigest(contract, as_, nonce, deadline, actionHash, o.chainId ?? BigInt(NETWORK.evmChainId));
  const bytes = o.noPrefix ? toBytes(digest) : signedBytes(digest);
  return { signature: toHex(pqSign(who.pq.secretKey, bytes)), deadline };
}

async function setUp(label: string): Promise<Persona> {
  const p = await fundedPersona(label, 6n);
  await ensureKeys(p, p.seal, { onStep: (s, r) => console.log(`  ${label} ${s}:`, r === "already" ? r : r.txHash) });
  return p;
}

const startedAt = new Date();
console.log(
  `QoreChain testnet, contracts v${CONTRACTS.version}:`,
  CONTRACTS.registry,
  CONTRACTS.vault,
  CONTRACTS.anchorBook,
  CONTRACTS.shopEscrow,
  CONTRACTS.escrowAddresses,
  CONTRACTS.recoveryVault,
);
const aria = await setUp("aria");
const bob = await setUp("bob");
const mallory = await setUp("mallory");
// The delivery helper named in bob's order, and aria's second recovery contact. Never sends: others relay her actions.
const carol = await setUp("carol");

// ---- keys, from the real precompiles ---------------------------------------------------------
const keyStatus = await pub.readContract({
  address: "0x0000000000000000000000000000000000000a02",
  abi: [
    {
      type: "function",
      name: "pqcKeyStatus",
      stateMutability: "view",
      inputs: [{ type: "address" }],
      outputs: [{ type: "bool" }, { type: "uint8" }, { type: "bytes" }, { type: "bool" }],
    },
  ] as const,
  functionName: "pqcKeyStatus",
  args: [aria.evm],
});
record({
  name: "the key-status precompile reports aria's ML-DSA-87 key, with proof of possession",
  ok: keyStatus[0] && keyStatus[1] === 1 && (keyStatus[2].length - 2) / 2 === 2592 && keyStatus[3],
  outcome: `registered ${keyStatus[0]}, algorithm ${keyStatus[1]}, ${(keyStatus[2].length - 2) / 2}-byte key, possession ${keyStatus[3]}`,
});

// ---- a stolen classical key on its own ---------------------------------------------------------
try {
  await walletFor(aria).sendTransaction({ to: aria.evm, value: 1n, gas: 21_000n } as never);
  record({ name: "a classical key alone, with no window, cannot send", ok: false, outcome: "ADMITTED" });
} catch (e) {
  const m = (e as { details?: string }).details ?? (e as Error).message;
  record({
    name: "a classical key alone, with no window, cannot send",
    ok: /window/i.test(m),
    outcome: m.split("\n")[0]?.slice(0, 160) ?? "",
  });
}

const targets = [
  CONTRACTS.registry,
  CONTRACTS.vault,
  CONTRACTS.anchorBook,
  CONTRACTS.shopEscrow,
  CONTRACTS.escrowAddresses,
  CONTRACTS.recoveryVault,
];
for (const p of [aria, mallory, bob])
  console.log(
    `  ${p.label} window:`,
    (await openWindow(p, { minutes: 75, maxTxs: 60, maxValueUqor: 3_000_000_000n, targets })).result.txHash,
  );
try {
  await walletFor(aria).sendTransaction({ to: mallory.evm, value: 1n, gas: 21_000n } as never);
  record({ name: "a scoped window refuses any other target", ok: false, outcome: "ADMITTED" });
} catch (e) {
  const m = (e as { details?: string }).details ?? (e as Error).message;
  record({
    name: "a scoped window refuses any other target",
    ok: /target|allowed|window/i.test(m),
    outcome: m.split("\n")[0]?.slice(0, 160) ?? "",
  });
}

// ---- names: reservation age, forgeries, deadlines, the signed prefix -----------------------------------
const name = `aria${hexOf(randomBytes(3))}`;
const secret = toHex(randomBytes(32));
const card = keccak256(toBytes("mzk:live:card"));
const register = Action.register(nameHash(name), card);
await lands("reserve the name (commit)", aria, registry("commit", [commitmentFor(name, aria.evm, secret)]));
{
  const s = await signAction(aria, CONTRACTS.registry, mizuhikiRegistryAbi, register);
  await refused(
    "a claim before the reservation is two minutes old",
    "CommitmentTooNew",
    aria,
    registry("register", [aria.evm, name, card, secret, s.deadline, s.signature]),
  );
}
const malloryOwn = await signAction(mallory, CONTRACTS.registry, mizuhikiRegistryAbi, register);
await refused(
  "a front-runner with aria's name, its own valid signature and no reservation",
  "NoCommitment",
  mallory,
  registry("register", [mallory.evm, name, card, secret, malloryOwn.deadline, malloryOwn.signature]),
);
const { min } = await commitAges();
console.log(`  waiting ${min} s of chain time for the reservation`);
for (;;) {
  const { timestamp } = await pub.getBlock({ blockTag: "latest" });
  const committed = await pub.readContract({
    address: CONTRACTS.registry,
    abi: mizuhikiRegistryAbi,
    functionName: "commitTime",
    args: [commitmentFor(name, aria.evm, secret)],
  });
  if (timestamp >= committed + min) break;
  await new Promise((r) => setTimeout(r, 3000));
}
{
  const forged = await signAs(mallory, aria.evm, CONTRACTS.registry, mizuhikiRegistryAbi, register);
  await refusedOnChain(
    "mallory signs aria's name claim with her own key",
    "BadSignature",
    mallory,
    registry("register", [aria.evm, name, card, secret, forged.deadline, forged.signature]),
  );
  const raw = await signAs(aria, aria.evm, CONTRACTS.registry, mizuhikiRegistryAbi, register, { noPrefix: true });
  await refused(
    "aria's own key over the bare digest, without the signed prefix",
    "BadSignature",
    aria,
    registry("register", [aria.evm, name, card, secret, raw.deadline, raw.signature]),
  );
  const otherChain = await signAs(aria, aria.evm, CONTRACTS.registry, mizuhikiRegistryAbi, register, {
    chainId: 9801n,
  });
  await refused(
    "aria's signature made for another chain id",
    "BadSignature",
    aria,
    registry("register", [aria.evm, name, card, secret, otherChain.deadline, otherChain.signature]),
  );
  const other = await signAction(
    aria,
    CONTRACTS.registry,
    mizuhikiRegistryAbi,
    Action.register(nameHash(`${name}x`), card),
  );
  await refused(
    "aria's signature for another name",
    "BadSignature",
    aria,
    registry("register", [aria.evm, name, card, secret, other.deadline, other.signature]),
  );
  const short = (await signAction(aria, CONTRACTS.registry, mizuhikiRegistryAbi, register)).signature.slice(
    0,
    -2,
  ) as Hex;
  await refused(
    "a signature one byte short",
    "BadSignature",
    aria,
    registry("register", [aria.evm, name, card, secret, (await snapshot()).time + 600n, short]),
  );
  await refused(
    "4,627 random bytes as a signature",
    "BadSignature",
    aria,
    registry("register", [aria.evm, name, card, secret, (await snapshot()).time + 600n, toHex(randomBytes(4627))]),
  );
  const now = (await snapshot()).time;
  const old = await signAs(aria, aria.evm, CONTRACTS.registry, mizuhikiRegistryAbi, register, { deadline: now - 1n });
  await refusedOnChain(
    "aria's own signature after its deadline",
    "Expired",
    mallory,
    registry("register", [aria.evm, name, card, secret, old.deadline, old.signature]),
  );
  const far = await signAs(aria, aria.evm, CONTRACTS.registry, mizuhikiRegistryAbi, register, {
    deadline: now + 7200n,
  });
  await refused(
    "aria's own signature with a deadline two hours ahead",
    "DeadlineTooFar",
    aria,
    registry("register", [aria.evm, name, card, secret, far.deadline, far.signature]),
  );
  const good = await signAction(aria, CONTRACTS.registry, mizuhikiRegistryAbi, register);
  await refused(
    "the deadline changed after signing",
    "BadSignature",
    aria,
    registry("register", [aria.evm, name, card, secret, good.deadline + 1n, good.signature]),
  );
  await lands(
    "aria's name claim, relayed by mallory",
    mallory,
    registry("register", [aria.evm, name, card, secret, good.deadline, good.signature]),
  );
  const [owner, cardBack] = await pub.readContract({
    address: CONTRACTS.registry,
    abi: mizuhikiRegistryAbi,
    functionName: "resolve",
    args: [name],
  });
  record({
    name: "the name is aria's, with aria's card",
    ok: owner.toLowerCase() === aria.evm.toLowerCase() && cardBack === card,
    outcome: `@${name} -> ${owner}`,
  });
  await refusedOnChain(
    "the same signed claim sent again",
    "NameTaken",
    mallory,
    registry("register", [aria.evm, name, card, secret, good.deadline, good.signature]),
  );
  const card2 = keccak256(toBytes("mzk:live:card2"));
  const s = await signAction(aria, CONTRACTS.registry, mizuhikiRegistryAbi, Action.setCard(card2));
  await lands("aria changes her card", aria, registry("setCard", [aria.evm, card2, s.deadline, s.signature]));
  await refusedOnChain(
    "that card change replayed",
    "BadSignature",
    mallory,
    registry("setCard", [aria.evm, card2, s.deadline, s.signature]),
  );
}

// ---- rooms ------------------------------------------------------------------------------------
// Room ids start with their creator's address (MizuhikiRegistry BadId), as the app makes them.
const room = roomIdBytes32(newRoomId(aria.evm));
{
  const m = keccak256(toBytes("m1"));
  const d = keccak256(toBytes("d1"));
  const s = await signAction(aria, CONTRACTS.registry, mizuhikiRegistryAbi, Action.createRoom(room, m, d));
  const copy = await signAction(mallory, CONTRACTS.registry, mizuhikiRegistryAbi, Action.createRoom(room, m, d));
  await refusedOnChain(
    "mallory cannot take a room id that starts with aria's address",
    "BadId",
    mallory,
    registry("createRoom", [mallory.evm, room, m, d, copy.deadline, copy.signature]),
  );
  await lands("aria creates a room", aria, registry("createRoom", [aria.evm, room, m, d, s.deadline, s.signature]));
  const rot = Action.rotateRoom(room, 2n, keccak256(toBytes("m2")), d, bytes32Text("removed"));
  const forged = await signAs(mallory, aria.evm, CONTRACTS.registry, mizuhikiRegistryAbi, rot);
  await refusedOnChain(
    "mallory rotates aria's room with her own key",
    "BadSignature",
    mallory,
    registry("rotateRoom", [
      aria.evm,
      room,
      2n,
      keccak256(toBytes("m2")),
      d,
      bytes32Text("removed"),
      forged.deadline,
      forged.signature,
    ]),
  );
  const own = await signAction(mallory, CONTRACTS.registry, mizuhikiRegistryAbi, rot);
  await refused(
    "mallory rotates aria's room as herself",
    "NotRoomAdmin",
    mallory,
    registry("rotateRoom", [
      mallory.evm,
      room,
      2n,
      keccak256(toBytes("m2")),
      d,
      bytes32Text("removed"),
      own.deadline,
      own.signature,
    ]),
  );
  const nobody = getAddress(toHex(randomBytes(20)));
  const t = await signAction(aria, CONTRACTS.registry, mizuhikiRegistryAbi, Action.transferRoom(room, nobody));
  await refused(
    "handing the room to an address with no post-quantum key",
    "NoPqKey",
    aria,
    registry("transferRoom", [aria.evm, room, nobody, t.deadline, t.signature]),
  );
}

// ---- capsules ---------------------------------------------------------------------------------
{
  const id = newCapsuleId(aria.evm);
  const plan = keccak256(toBytes("mzk:live:plan"));
  const args = (who: Address, cid: Hex) => [who, cid, 1, [bob.evm], 1, 0n, 3600n, 0n, 86400n, plan] as const;
  const create = (cid: Hex) =>
    Action.capsuleCreate({
      id: cid,
      mode: 1,
      guardians: [bob.evm],
      threshold: 1,
      releaseAt: 0n,
      waitSeconds: 3600n,
      quietSeconds: 0n,
      accessSeconds: 86400n,
      planHash: plan,
    });
  const stolenId = newCapsuleId(mallory.evm);
  const s0 = await signAction(aria, CONTRACTS.vault, capsuleVaultAbi, create(stolenId));
  await refused(
    "aria cannot create a capsule under an id that starts with someone else's address",
    "BadId",
    aria,
    vault("create", [...args(aria.evm, stolenId), s0.deadline, s0.signature]),
  );
  const m0 = await signAction(mallory, CONTRACTS.vault, capsuleVaultAbi, create(id));
  await refusedOnChain(
    "mallory cannot take aria's capsule id with her own signature",
    "BadId",
    mallory,
    vault("create", [...args(mallory.evm, id), m0.deadline, m0.signature]),
  );
  const s1 = await signAction(aria, CONTRACTS.vault, capsuleVaultAbi, create(id));
  await lands(
    "aria creates a capsule that opens an hour after a guardian asks",
    mallory,
    vault("create", [...args(aria.evm, id), s1.deadline, s1.signature]),
  );
  const forged = await signAs(mallory, aria.evm, CONTRACTS.vault, capsuleVaultAbi, Action.releaseNow(id));
  await refusedOnChain(
    "mallory releases aria's capsule with her own key",
    "BadSignature",
    mallory,
    vault("releaseNow", [aria.evm, id, forged.deadline, forged.signature]),
  );
  const r = await signAction(bob, CONTRACTS.vault, capsuleVaultAbi, Action.request(id));
  await lands("bob, the guardian, asks for the release", bob, vault("request", [bob.evm, id, r.deadline, r.signature]));
  await refused("finalising before the hour is up", "NotYet", mallory, vault("finalize", [id]));
  const m1 = await signAction(mallory, CONTRACTS.vault, capsuleVaultAbi, Action.request(id));
  await refused(
    "mallory, not a guardian, asks for a release",
    "NotGuardian",
    mallory,
    vault("request", [mallory.evm, id, m1.deadline, m1.signature]),
  );
  const forCheckIn = await signAction(aria, CONTRACTS.registry, mizuhikiRegistryAbi, Action.checkIn());
  await refused(
    "aria's signature made for the registry, sent to the vault",
    "BadSignature",
    aria,
    vault("checkIn", [aria.evm, forCheckIn.deadline, forCheckIn.signature]),
  );
  const rj = await signAction(aria, CONTRACTS.vault, capsuleVaultAbi, Action.reject(id));
  await lands("aria turns the request down", mallory, vault("reject", [aria.evm, id, rj.deadline, rj.signature]));
  const c = await signAction(aria, CONTRACTS.vault, capsuleVaultAbi, Action.cancel(id));
  await lands("aria cancels the capsule", aria, vault("cancel", [aria.evm, id, c.deadline, c.signature]));
  const again = await signAction(aria, CONTRACTS.vault, capsuleVaultAbi, Action.releaseNow(id));
  await refused(
    "nothing opens a cancelled capsule, not even its owner",
    "WrongState",
    aria,
    vault("releaseNow", [aria.evm, id, again.deadline, again.signature]),
  );
}

// ---- finalize at the gas floor, with the real precompiles (security review, round 3) -----------------------
{
  const id = newCapsuleId(aria.evm);
  const plan = keccak256(toBytes("mzk:live:plan:at-time"));
  const opens = (await snapshot()).time + 90n;
  const a = Action.capsuleCreate({
    id,
    mode: 0,
    guardians: [bob.evm],
    threshold: 1,
    releaseAt: opens,
    waitSeconds: 0n,
    quietSeconds: 0n,
    accessSeconds: 86400n,
    planHash: plan,
  });
  const s = await signAction(aria, CONTRACTS.vault, capsuleVaultAbi, a);
  await lands(
    "aria creates a capsule that opens at a time ninety seconds away",
    aria,
    vault("create", [aria.evm, id, 0, [bob.evm], 1, opens, 0n, 0n, 86400n, plan, s.deadline, s.signature]),
  );
  for (;;) {
    const { timestamp } = await pub.getBlock({ blockTag: "latest" });
    if (timestamp > opens) break;
    await new Promise((r) => setTimeout(r, 3000));
  }
  // Below the floor: refused before the precompiles are asked, so nobody can fake an outage by starving the probe.
  await refusedOnChain(
    "finalise with too little gas left for the key check",
    "NeedsGas",
    mallory,
    vault("finalize", [id]),
    140_000n,
  );
  const outage = await pub.readContract({
    address: CONTRACTS.vault,
    abi: capsuleVaultAbi,
    functionName: "pqcOutageAt",
  });
  record({ name: "a starved finalise recorded no outage", ok: outage === 0n, outcome: `pqcOutageAt ${outage}` });
  // Just above it, the real precompiles answer within what is left, and the capsule opens.
  const hash = await walletFor(mallory).writeContract({ ...vault("finalize", [id]), gas: 165_000n });
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  const [c] = await pub.readContract({
    address: CONTRACTS.vault,
    abi: capsuleVaultAbi,
    functionName: "capsule",
    args: [id],
  });
  record({
    name: "finalise with just enough gas releases it: the probe is not starved at the floor",
    ok: r.status === "success" && c.status === 3,
    outcome: `${r.status}, gas used ${r.gasUsed}, status ${c.status}`,
    txHash: hash,
    block: r.blockNumber.toString(),
  });
}

// ---- proof anchors ------------------------------------------------------------------------------
{
  const doc = keccak256(toBytes(`mzk:live:doc:${Date.now()}`));
  const kind = bytes32Text("document");
  const forged = await signAs(mallory, aria.evm, CONTRACTS.anchorBook, anchorBookAbi, Action.anchor(doc, kind));
  await refused(
    "mallory anchors a document in aria's name",
    "BadSignature",
    mallory,
    book("anchor", [aria.evm, doc, kind, forged.deadline, forged.signature]),
  );
  const a = await signAction(aria, CONTRACTS.anchorBook, anchorBookAbi, Action.anchor(doc, kind));
  await lands("aria anchors a document", mallory, book("anchor", [aria.evm, doc, kind, a.deadline, a.signature]));
  const a2 = await signAction(aria, CONTRACTS.anchorBook, anchorBookAbi, Action.anchor(doc, kind));
  await refused(
    "aria anchors the same document twice",
    "AlreadyAnchored",
    aria,
    book("anchor", [aria.evm, doc, kind, a2.deadline, a2.signature]),
  );
}

// ---- shared helpers for the escrow and recovery sections -------------------------------------------------------------
const WEI_PER_UQOR = 10n ** 12n;
const chainTime = async () => (await snapshot()).time;
/** Wait until the chain's latest block is past `t` (chain time, not this machine's clock). */
async function untilAfter(t: bigint, why: string): Promise<void> {
  console.log(`  waiting for chain time ${t} (${why})`);
  for (;;) {
    const { timestamp } = await pub.getBlock({ blockTag: "latest" });
    if (timestamp > t) return;
    await new Promise((r) => setTimeout(r, 3000));
  }
}
const balanceWei = (a: Address) => pub.getBalance({ address: a });
const escrowEntry = (id: Hex) =>
  pub.readContract({ address: CONTRACTS.shopEscrow, abi: shopEscrowAbi, functionName: "entry", args: [id] });
const ESCROW_STATUS = ["none", "held", "delivered", "refunded", "released"] as const;
const statusOf = (n: number): string => ESCROW_STATUS[n] ?? `status ${n}`;
/** A plain bank send of QOR on the native lane, signed by `from` with both keys, as a wallet such as QoreX makes it. */
async function bankSend(from: Persona, to: Address, uqor: bigint, memo: string) {
  return sendTx(from, [msgSend(from.address, qorOf(to), DENOMS.QOR.denom, uqor)], memo);
}
const randomRef = () => escrowOrderRef(hexOf(randomBytes(11)));
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

// ---- shop escrow: a QOR payment held until delivery ---------------------------------------------------------------
// bob buys from aria; carol is the delivery helper the order names; the product carries a guaranteed refund, six
// minutes long so the run can wait it out. bob pays in one EVM call through EscrowDepositAddresses.depositFor, which
// moves the coins into the escrow and records the entry together, so nobody can claim them in between.
{
  const secret = toHex(randomBytes(32));
  const t: EscrowTerms = {
    orderRef: randomRef(),
    seller: aria.evm,
    deliverer: carol.evm,
    token: ZERO_ADDRESS,
    amount: 50_000n,
    deliverBy: (await chainTime()) + 86_400n,
    refundSeconds: 360n,
    refundTo: bob.evm,
    buyerSecretHash: secretHashOf(secret),
    salt: toHex(randomBytes(32)),
  };
  const id = escrowIdOf(t);
  const value = t.amount * WEI_PER_UQOR;
  const onChainId = await pub.readContract({
    address: CONTRACTS.shopEscrow,
    abi: shopEscrowAbi,
    functionName: "idOf",
    args: [t],
  });
  record({
    name: "the escrow names bob's order by the hash of all its terms, as the app computes it",
    ok: onChainId === id,
    outcome: `id ${id}`,
  });
  const unheld = await pub.readContract({
    address: CONTRACTS.shopEscrow,
    abi: shopEscrowAbi,
    functionName: "unheld",
    args: [ZERO_ADDRESS],
  });
  await refused(
    "a deposit claimed with no coins sent for it",
    "NotArrived",
    mallory,
    shop("deposit", [{ ...t, amount: unheld + 50_000n, salt: toHex(randomBytes(32)) }]),
  );
  await lands(
    "bob pays 0.05 QOR into the escrow for aria's product, delivered by carol, refundable for six minutes",
    bob,
    depositAddresses("depositFor", [t], value),
  );
  {
    const e = await escrowEntry(id);
    record({
      name: "the escrow holds bob's 0.05 QOR for aria, refundable only to bob",
      ok:
        statusOf(e.status) === "held" &&
        e.held === t.amount &&
        same(e.seller, aria.evm) &&
        same(e.refundTo, bob.evm) &&
        e.refundUntil > 0n,
      outcome: `${statusOf(e.status)}, ${e.held} uqor, refund until ${e.refundUntil}`,
    });
  }
  await refusedOnChain(
    "the same order paid into the escrow a second time",
    "EntryExists",
    bob,
    depositAddresses("depositFor", [t], value),
  );
  await refusedOnChain(
    "mallory claims bob's guaranteed refund with a guessed secret",
    "WrongSecret",
    mallory,
    shop("claimRefund", [id, toHex(randomBytes(32))]),
  );
  await refused("paying aria before anything is delivered", "WrongState", mallory, shop("release", [id]));
  await refused(
    "sending bob's money back as undelivered before the promised day",
    "NotYet",
    mallory,
    shop("refundUndelivered", [id]),
  );
  const delivery = keccak256(toBytes("mzk:live:delivery"));
  const own = await signAs(
    mallory,
    mallory.evm,
    CONTRACTS.shopEscrow,
    shopEscrowAbi,
    Action.escrowDeliver(id, delivery),
  );
  await refusedOnChain(
    "mallory, neither seller nor named helper, records the delivery with her own key",
    "NotSellerOrDeliverer",
    mallory,
    shop("deliver", [id, mallory.evm, delivery, own.deadline, own.signature]),
  );
  const forgedDelivery = await signAs(
    mallory,
    carol.evm,
    CONTRACTS.shopEscrow,
    shopEscrowAbi,
    Action.escrowDeliver(id, delivery),
  );
  await refusedOnChain(
    "mallory signs carol's delivery record with her own key",
    "BadSignature",
    mallory,
    shop("deliver", [id, carol.evm, delivery, forgedDelivery.deadline, forgedDelivery.signature]),
  );
  const ownRefund = await signAs(
    mallory,
    mallory.evm,
    CONTRACTS.shopEscrow,
    shopEscrowAbi,
    Action.escrowRefund(id, 10_000n),
  );
  await refused(
    "mallory gives back part of bob's payment as if she were the seller",
    "NotSeller",
    mallory,
    shop("refund", [id, mallory.evm, 10_000n, ownRefund.deadline, ownRefund.signature]),
  );
  const forgedRefund = await signAs(
    mallory,
    aria.evm,
    CONTRACTS.shopEscrow,
    shopEscrowAbi,
    Action.escrowRefund(id, 10_000n),
  );
  await refusedOnChain(
    "mallory signs aria's seller refund with her own key",
    "BadSignature",
    mallory,
    shop("refund", [id, aria.evm, 10_000n, forgedRefund.deadline, forgedRefund.signature]),
  );
  const bobBefore = await balanceWei(bob.evm);
  const partial = await signAction(
    aria,
    CONTRACTS.shopEscrow,
    shopEscrowAbi as never,
    Action.escrowRefund(id, 10_000n),
  );
  await lands(
    "aria gives bob back 0.01 QOR of it, relayed by mallory",
    mallory,
    shop("refund", [id, aria.evm, 10_000n, partial.deadline, partial.signature]),
  );
  {
    const back = (await balanceWei(bob.evm)) - bobBefore;
    record({
      name: "the seller's refund went to bob, the order's refund address, and nowhere else",
      ok: back === 10_000n * WEI_PER_UQOR,
      outcome: `bob +${back / WEI_PER_UQOR} uqor`,
    });
  }
  const d = await signAction(carol, CONTRACTS.shopEscrow, shopEscrowAbi as never, Action.escrowDeliver(id, delivery));
  await lands(
    "carol, the helper the order names, records the delivery, relayed by bob",
    bob,
    shop("deliver", [id, carol.evm, delivery, d.deadline, d.signature]),
  );
  const again = await signAction(
    aria,
    CONTRACTS.shopEscrow,
    shopEscrowAbi as never,
    Action.escrowDeliver(id, delivery),
  );
  await refused(
    "a second delivery record, by the seller",
    "WrongState",
    aria,
    shop("deliver", [id, aria.evm, delivery, again.deadline, again.signature]),
  );
  await refusedOnChain(
    "paying aria while bob's guaranteed refund window is still open",
    "NotYet",
    mallory,
    shop("release", [id]),
  );
  const { refundUntil } = await escrowEntry(id);
  await untilAfter(refundUntil, "the guaranteed refund window");
  await refused(
    "bob's real secret, after the guaranteed refund window",
    "WindowClosed",
    bob,
    shop("claimRefund", [id, secret]),
  );
  const ariaBefore = await balanceWei(aria.evm);
  await lands(
    "anyone pays aria once delivered and the window is over: mallory sends it",
    mallory,
    shop("release", [id]),
  );
  {
    const e = await escrowEntry(id);
    const paid = (await balanceWei(aria.evm)) - ariaBefore;
    record({
      name: "aria received exactly what was left, and the entry is closed",
      ok: statusOf(e.status) === "released" && e.held === 0n && paid === 40_000n * WEI_PER_UQOR,
      outcome: `${statusOf(e.status)}, aria +${paid / WEI_PER_UQOR} uqor, refunded ${e.refunded} uqor`,
    });
  }
  await refused("bob's refund claimed after aria was paid", "WrongState", bob, shop("claimRefund", [id, secret]));
}

// ---- one-time deposit addresses: a plain bank send, opened by anyone ------------------------------------------------
{
  const t: EscrowTerms = {
    orderRef: randomRef(),
    seller: aria.evm,
    deliverer: ZERO_ADDRESS,
    token: ZERO_ADDRESS,
    amount: 30_000n,
    deliverBy: (await chainTime()) + 240n,
    refundSeconds: 0n,
    refundTo: bob.evm,
    buyerSecretHash: `0x${"00".repeat(32)}`,
    salt: toHex(randomBytes(32)),
  };
  const id = escrowIdOf(t);
  const at = escrowDepositAddress(t);
  const atOnChain = await pub.readContract({
    address: CONTRACTS.escrowAddresses,
    abi: escrowDepositAddressesAbi,
    functionName: "addressOf",
    args: [t],
  });
  record({
    name: "the one-time deposit address computed in the app is the one the contract fixes for these terms",
    ok: same(atOnChain, at),
    outcome: at,
  });
  const paid = await bankSend(bob, at, t.amount, "mzk:test:deposit-address");
  record({
    name: "bob pays 0.03 QOR to the order's deposit address with a plain bank send",
    ok: (await balanceWei(at)) === t.amount * WEI_PER_UQOR,
    outcome: `landed, native transaction ${paid.txHash}`,
  });
  // A stranger who learns the terms cannot point the money elsewhere: changed terms fix another address.
  const redirected: EscrowTerms = { ...t, seller: mallory.evm, refundTo: mallory.evm };
  const elsewhere = escrowDepositAddress(redirected);
  const opened = await pub.simulateContract({
    address: CONTRACTS.escrowAddresses,
    abi: escrowDepositAddressesAbi,
    functionName: "open",
    args: [redirected],
    account: mallory.evm,
  });
  record({
    name: "mallory changes the seller and refund address in bob's terms to her own",
    ok:
      !same(elsewhere, at) &&
      same(opened.result, elsewhere) &&
      (await balanceWei(elsewhere)) === 0n &&
      (await balanceWei(at)) === t.amount * WEI_PER_UQOR,
    outcome: `refused: the changed terms fix another address, ${elsewhere}, which holds nothing`,
  });
  await lands(
    "mallory opens bob's address: anyone may, the coins can only go into bob's order",
    mallory,
    depositAddresses("open", [t]),
  );
  {
    const e = await escrowEntry(id);
    record({
      name: "the escrow holds bob's order and nothing is left at the address",
      ok:
        statusOf(e.status) === "held" &&
        e.held === t.amount &&
        same(e.refundTo, bob.evm) &&
        (await balanceWei(at)) === 0n,
      outcome: `${statusOf(e.status)}, ${e.held} uqor, address balance ${await balanceWei(at)}`,
    });
  }
  await refusedOnChain(
    "sending bob's order back as undelivered before its promised time",
    "NotYet",
    mallory,
    shop("refundUndelivered", [id]),
  );
  // A second payment to an opened address goes back to the buyer, without the buyer's key.
  const stray = await bankSend(bob, at, 5_000n, "mzk:test:deposit-address-again");
  const bobBeforeSweep = await balanceWei(bob.evm);
  await lands(
    "a second payment to the opened address, opened again by mallory",
    mallory,
    depositAddresses("open", [t]),
  );
  {
    const back = (await balanceWei(bob.evm)) - bobBeforeSweep;
    record({
      name: "that second payment went back to bob, not into the order or to the opener",
      ok: back === 5_000n * WEI_PER_UQOR && (await balanceWei(at)) === 0n && (await escrowEntry(id)).held === t.amount,
      outcome: `bob +${back / WEI_PER_UQOR} uqor (sent in ${stray.txHash})`,
    });
  }
  await refusedOnChain(
    "a deposit sent with one uqor less than the terms say",
    "WrongValue",
    mallory,
    depositAddresses("depositFor", [{ ...t, salt: toHex(randomBytes(32)) }], (t.amount - 1n) * WEI_PER_UQOR),
  );
  await refused(
    "a deposit-address deposit in fUSD",
    "NotQor",
    mallory,
    depositAddresses("depositFor", [{ ...t, token: CONTRACTS.stableToken, salt: toHex(randomBytes(32)) }], 0n),
  );

  // Terms the escrow refuses (the delivery time already passed): whatever was paid goes back, and no entry is made.
  const late: EscrowTerms = {
    ...t,
    orderRef: randomRef(),
    amount: 20_000n,
    deliverBy: (await chainTime()) - 60n,
    salt: toHex(randomBytes(32)),
  };
  await refused(
    "a deposit whose promised delivery time has already passed",
    "BadTerms",
    mallory,
    depositAddresses("depositFor", [late], late.amount * WEI_PER_UQOR),
  );
  const lateAt = escrowDepositAddress(late);
  const latePaid = await bankSend(bob, lateAt, late.amount, "mzk:test:deposit-address-late");
  const bobBeforeLate = await balanceWei(bob.evm);
  await lands(
    "mallory opens an address bob paid for terms the escrow refuses",
    mallory,
    depositAddresses("open", [late]),
  );
  {
    const back = (await balanceWei(bob.evm)) - bobBeforeLate;
    const e = await escrowEntry(escrowIdOf(late));
    record({
      name: "the escrow made no entry, and every uqor went back to bob",
      ok: statusOf(e.status) === "none" && back === late.amount * WEI_PER_UQOR && (await balanceWei(lateAt)) === 0n,
      outcome: `entry ${statusOf(e.status)}, bob +${back / WEI_PER_UQOR} uqor (paid in ${latePaid.txHash}), address balance ${await balanceWei(lateAt)}`,
    });
  }

  // Not delivered by the promised time: the seller can no longer record it, and anyone sends it all back to bob.
  await untilAfter(t.deliverBy, "the order's promised delivery time");
  const lateDelivery = await signAction(
    aria,
    CONTRACTS.shopEscrow,
    shopEscrowAbi as never,
    Action.escrowDeliver(id, keccak256(toBytes("mzk:live:late"))),
  );
  await refusedOnChain(
    "aria records the delivery after the promised time",
    "TooLate",
    mallory,
    shop("deliver", [id, aria.evm, keccak256(toBytes("mzk:live:late")), lateDelivery.deadline, lateDelivery.signature]),
  );
  const bobBeforeRefund = await balanceWei(bob.evm);
  await lands("not delivered in time: mallory sends it all back to bob", mallory, shop("refundUndelivered", [id]));
  {
    const back = (await balanceWei(bob.evm)) - bobBeforeRefund;
    const e = await escrowEntry(id);
    record({
      name: "bob got the whole 0.03 QOR back and the entry is closed",
      ok: statusOf(e.status) === "refunded" && back === t.amount * WEI_PER_UQOR,
      outcome: `${statusOf(e.status)}, bob +${back / WEI_PER_UQOR} uqor`,
    });
  }
}

// ---- recovery: contacts, an attempt, approvals, the 48-hour wait and the owner's veto ------------------------------
{
  const keyHash = keccak256(toBytes(`mzk:live:recovery-device:${hexOf(randomBytes(8))}`));
  const id = recoveryAttemptId(aria.evm, keyHash);
  const contacts = [bob.evm, carol.evm];
  const setContacts = Action.recoverySetContacts(1, contacts, 2);
  await refused(
    "an attempt for aria before she has named any contacts",
    "NoContacts",
    mallory,
    recovery("open", [aria.evm, keyHash]),
  );
  const forged = await signAs(mallory, aria.evm, CONTRACTS.recoveryVault, recoveryVaultAbi, setContacts);
  await refusedOnChain(
    "mallory names aria's recovery contacts with her own key",
    "BadSignature",
    mallory,
    recovery("setContacts", [aria.evm, 1, contacts, 2, forged.deadline, forged.signature]),
  );
  const expired = await signAs(aria, aria.evm, CONTRACTS.recoveryVault, recoveryVaultAbi, setContacts, {
    deadline: (await chainTime()) - 1n,
  });
  await refusedOnChain(
    "aria's own contact list, signed with a deadline that has passed",
    "Expired",
    mallory,
    recovery("setContacts", [aria.evm, 1, contacts, 2, expired.deadline, expired.signature]),
  );
  const self = await signAction(
    aria,
    CONTRACTS.recoveryVault,
    recoveryVaultAbi as never,
    Action.recoverySetContacts(1, [aria.evm, bob.evm], 2),
  );
  await refused(
    "aria naming herself as one of her own contacts",
    "BadSetup",
    aria,
    recovery("setContacts", [aria.evm, 1, [aria.evm, bob.evm], 2, self.deadline, self.signature]),
  );
  const good = await signAction(aria, CONTRACTS.recoveryVault, recoveryVaultAbi as never, setContacts);
  await lands(
    "aria names bob and carol, both needed, relayed by mallory",
    mallory,
    recovery("setContacts", [aria.evm, 1, contacts, 2, good.deadline, good.signature]),
  );
  await refused(
    "that contact list replayed",
    "BadSetup",
    mallory,
    recovery("setContacts", [aria.evm, 1, contacts, 2, good.deadline, good.signature]),
  );
  await lands(
    "a new device opens a recovery attempt for aria, bound to its one-time key (needs no key: bob sends it)",
    bob,
    recovery("open", [aria.evm, keyHash]),
  );
  await refused("the same attempt opened again", "AttemptExists", mallory, recovery("open", [aria.evm, keyHash]));
  const malloryOwn = await signAction(
    mallory,
    CONTRACTS.recoveryVault,
    recoveryVaultAbi as never,
    Action.recoveryApprove(id, keyHash),
  );
  await refusedOnChain(
    "mallory, not a contact, approves the attempt with her own key",
    "NotContact",
    mallory,
    recovery("approve", [id, mallory.evm, malloryOwn.deadline, malloryOwn.signature]),
  );
  const forgedApproval = await signAs(
    mallory,
    bob.evm,
    CONTRACTS.recoveryVault,
    recoveryVaultAbi,
    Action.recoveryApprove(id, keyHash),
  );
  await refusedOnChain(
    "mallory signs bob's approval with her own key",
    "BadSignature",
    mallory,
    recovery("approve", [id, bob.evm, forgedApproval.deadline, forgedApproval.signature]),
  );
  const b = await signAction(
    bob,
    CONTRACTS.recoveryVault,
    recoveryVaultAbi as never,
    Action.recoveryApprove(id, keyHash),
  );
  await lands(
    "bob approves after comparing the six words",
    bob,
    recovery("approve", [id, bob.evm, b.deadline, b.signature]),
  );
  const b2 = await signAction(
    bob,
    CONTRACTS.recoveryVault,
    recoveryVaultAbi as never,
    Action.recoveryApprove(id, keyHash),
  );
  await refused(
    "bob approving the same attempt twice",
    "AlreadyApproved",
    bob,
    recovery("approve", [id, bob.evm, b2.deadline, b2.signature]),
  );
  await refused("recording the release with one of two approvals", "WrongState", mallory, recovery("finalize", [id]));
  const c = await signAction(
    carol,
    CONTRACTS.recoveryVault,
    recoveryVaultAbi as never,
    Action.recoveryApprove(id, keyHash),
  );
  await lands(
    "carol approves, the second of two: the 48-hour wait starts (relayed by bob)",
    bob,
    recovery("approve", [id, carol.evm, c.deadline, c.signature]),
  );
  {
    const a = await readAttempt(id);
    record({
      name: "the attempt waits 48 hours from the last approval, read on both nodes",
      ok: a.status === "waiting" && a.approvals === 2 && a.releasesAt === a.waitFrom + 48n * 3600n,
      outcome: `${a.status}, ${a.approvals} approvals, releases at ${a.releasesAt}`,
    });
  }
  await refusedOnChain(
    "recording the release before the 48 hours are up",
    "NotYet",
    mallory,
    recovery("finalize", [id]),
  );
  const ownVeto = await signAction(
    mallory,
    CONTRACTS.recoveryVault,
    recoveryVaultAbi as never,
    Action.recoveryVeto(id),
  );
  await refused(
    "mallory vetoes aria's attempt as herself",
    "NotOwner",
    mallory,
    recovery("veto", [id, mallory.evm, ownVeto.deadline, ownVeto.signature]),
  );
  const forgedVeto = await signAs(
    mallory,
    aria.evm,
    CONTRACTS.recoveryVault,
    recoveryVaultAbi,
    Action.recoveryVeto(id),
  );
  await refusedOnChain(
    "mallory signs aria's veto with her own key",
    "BadSignature",
    mallory,
    recovery("veto", [id, aria.evm, forgedVeto.deadline, forgedVeto.signature]),
  );
  const v = await signAction(aria, CONTRACTS.recoveryVault, recoveryVaultAbi as never, Action.recoveryVeto(id));
  await lands(
    "aria stops the attempt with one signed veto, relayed by mallory",
    mallory,
    recovery("veto", [id, aria.evm, v.deadline, v.signature]),
  );
  record({
    name: "the attempt is vetoed, read on both nodes",
    ok: (await readAttempt(id)).status === "vetoed",
    outcome: (await readAttempt(id)).status,
  });
  await refused("recording the release of a vetoed attempt", "WrongState", mallory, recovery("finalize", [id]));
  await refused(
    "aria's veto replayed",
    "WrongState",
    mallory,
    recovery("veto", [id, aria.evm, v.deadline, v.signature]),
  );
}

for (const p of [aria, mallory, bob]) await closeWindow(p).catch(() => undefined);
const failed = rows.filter((x) => !x.ok);
const report = {
  title: "Mizuhiki's contracts on QoreChain testnet, attacked with real keys",
  ranAt: startedAt.toISOString(),
  network: NETWORK.chainId,
  evmChainId: NETWORK.evmChainId,
  contracts: {
    registry: CONTRACTS.registry,
    vault: CONTRACTS.vault,
    anchorBook: CONTRACTS.anchorBook,
    shopEscrow: CONTRACTS.shopEscrow,
    escrowAddresses: CONTRACTS.escrowAddresses,
    recoveryVault: CONTRACTS.recoveryVault,
  },
  runtimeCodeHash: CONTRACTS.runtimeCodeHash,
  accounts: { aria: aria.address, bob: bob.address, mallory: mallory.address, carol: carol.address },
  passed: rows.length - failed.length,
  total: rows.length,
  attacks: rows.filter((r) => r.outcome.startsWith("refused") || r.outcome.startsWith("reverted")).length,
  onChainRefusals: rows.filter((r) => r.outcome.startsWith("reverted on chain")).length,
  rows,
};
const out = new URL("../../../apps/web/public/evidence/", import.meta.url);
mkdirSync(out, { recursive: true });
writeFileSync(new URL("contracts-live.json", out), `${JSON.stringify(report, null, 2)}\n`);
console.log(
  `\n${report.passed}/${report.total} passed; ${report.attacks} attacks refused, ${report.onChainRefusals} of them as real transactions`,
);
if (failed.length) for (const f of failed) console.log("FAILED:", f.name, f.outcome);
process.exit(failed.length ? 1 : 0);
