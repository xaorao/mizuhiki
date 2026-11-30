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
type Call = { address: Address; abi: Abi; functionName: string; args: readonly unknown[] };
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
);
const aria = await setUp("aria");
const bob = await setUp("bob");
const mallory = await setUp("mallory");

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

const targets = [CONTRACTS.registry, CONTRACTS.vault, CONTRACTS.anchorBook];
for (const p of [aria, mallory, bob])
  console.log(
    `  ${p.label} window:`,
    (await openWindow(p, { minutes: 40, maxTxs: 20, maxValueUqor: 3_000_000_000n, targets })).result.txHash,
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

for (const p of [aria, mallory, bob]) await closeWindow(p).catch(() => undefined);
const failed = rows.filter((x) => !x.ok);
const report = {
  title: "Mizuhiki's contracts on QoreChain testnet, attacked with real keys",
  ranAt: startedAt.toISOString(),
  network: NETWORK.chainId,
  evmChainId: NETWORK.evmChainId,
  contracts: { registry: CONTRACTS.registry, vault: CONTRACTS.vault, anchorBook: CONTRACTS.anchorBook },
  runtimeCodeHash: CONTRACTS.runtimeCodeHash,
  accounts: { aria: aria.address, bob: bob.address, mallory: mallory.address },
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
