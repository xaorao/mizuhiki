/**
 * Cross-language test vectors for the contracts (contracts/test/Vectors.t.sol replays them).
 *
 * A scripted sequence of every signed action the product makes, built with the app's own code: the action hashes and
 * digests from src/evm.ts (Action, localDigest), the call data from the generated ABIs, real ML-DSA-87 signatures
 * from QoreSign (the functions the app signs with), and the name rule from @mizuhiki/core. The Solidity side runs the
 * same bytes against the contracts and checks that each one computes exactly this digest and accepts the call, so the
 * two languages cannot drift apart silently. test/vectors.test.ts checks the committed file is what this builds.
 */
import { encodeFunctionData, getAddress, keccak256, toBytes, toHex, type Abi, type Address, type Hex } from "viem";
import { pqKeyFromSeed, pqSign } from "@qorechain/qoresign";
import { NAME_RE } from "@mizuhiki/core";
import { anchorBookAbi, capsuleVaultAbi, mizuhikiRegistryAbi } from "../../src/abi";
import { Action, bytes32Text, localDigest, nameHash, SIGNED_ACTION_SECONDS, signedBytes } from "../../src/evm";
import { commitmentFor } from "../../src/registry";

export const CHAIN_ID = 9800n;
export const ADDRESSES = {
  registry: getAddress("0x00000000000000000000000000000000000a1001"),
  vault: getAddress("0x00000000000000000000000000000000000a1002"),
  anchorBook: getAddress("0x00000000000000000000000000000000000a1003"),
} as const;
type Contract = keyof typeof ADDRESSES;
const ABI: Record<Contract, Abi> = { registry: mizuhikiRegistryAbi, vault: capsuleVaultAbi, anchorBook: anchorBookAbi };
const encode = (contract: Contract, functionName: string, args: readonly unknown[]): Hex =>
  encodeFunctionData({ abi: ABI[contract], functionName, args });
/** 2026-11-30 00:00 UTC. */
const T0 = 1_796_083_200n;

interface Account {
  label: string;
  evm: Address;
  seed: Uint8Array;
  publicKey: Hex;
  secretKey: Uint8Array;
}
const account = (label: string, evm: string): Account => {
  const seed = toBytes(keccak256(toBytes(`mzk:vectors:${label}`)));
  const k = pqKeyFromSeed(seed);
  return { label, evm: getAddress(evm), seed, publicKey: toHex(k.publicKey), secretKey: k.secretKey };
};

export interface Step {
  /** What it is, for a failing test's message. */
  what: string;
  contract: Contract;
  /** Block time at which it is sent. */
  time: string;
  data: Hex;
  /** The account whose signature it carries, and the digest it signed; absent for the two unsigned calls. */
  signer?: Address;
  deadline?: string;
  actionHash?: Hex;
  digest?: Hex;
}

export interface Vectors {
  note: string;
  chainId: string;
  domain: string;
  signedActionSeconds: string;
  contracts: typeof ADDRESSES;
  accounts: { label: string; evm: Address; publicKey: Hex }[];
  steps: Step[];
  names: { name: string; valid: boolean }[];
}

export function buildVectors(): Vectors {
  const alice = account("alice", "0x00000000000000000000000000000000a11ce000");
  const bob = account("bob", "0x00000000000000000000000000000000000b0b00");
  const carol = account("carol", "0x0000000000000000000000000000000000ca7010");
  const dave = account("dave", "0x00000000000000000000000000000000000da7e0");
  const nonces = new Map<string, bigint>();
  const steps: Step[] = [];
  let time = T0;

  const unsigned = (what: string, contract: Contract, functionName: string, args: readonly unknown[]) =>
    steps.push({
      what,
      contract,
      time: time.toString(),
      data: encode(contract, functionName, args),
    });

  /** A signed step: the signature goes last, after the deadline, as in every contract function. */
  const signed = (
    what: string,
    contract: Contract,
    signer: Account,
    functionName: string,
    args: readonly unknown[],
    actionHash: Hex,
  ) => {
    const key = `${contract}:${signer.evm}`;
    const nonce = nonces.get(key) ?? 0n;
    nonces.set(key, nonce + 1n);
    const deadline = time + SIGNED_ACTION_SECONDS;
    const digest = localDigest(ADDRESSES[contract], signer.evm, nonce, deadline, actionHash, CHAIN_ID);
    const signature = toHex(pqSign(signer.secretKey, signedBytes(digest)));
    steps.push({
      what,
      contract,
      time: time.toString(),
      data: encode(contract, functionName, [...args, deadline, signature]),
      signer: signer.evm,
      deadline: deadline.toString(),
      actionHash,
      digest,
    });
  };

  const secret = keccak256(toBytes("mzk:vectors:secret"));
  const card = keccak256(toBytes("mzk:vectors:card"));
  const card2 = keccak256(toBytes("mzk:vectors:card2"));

  // Capsule and room ids start with the owner's address (BadId otherwise), then 12 bytes of their own.
  const bound = (owner: Account, tag: string): Hex =>
    `${owner.evm.toLowerCase()}${keccak256(toBytes(tag)).slice(-24)}` as Hex;
  const room = bound(alice, "mzk:vectors:room"); // room ids start with the creator's address too
  const cap = bound(alice, "mzk:vectors:capsule");
  const cap2 = bound(alice, "mzk:vectors:capsule2");
  const cap3 = bound(alice, "mzk:vectors:capsule3");
  const plan = keccak256(toBytes("mzk:vectors:plan"));
  const plan2 = keccak256(toBytes("mzk:vectors:plan2"));
  const doc = keccak256(toBytes("mzk:vectors:document"));

  // ---- names ----
  unsigned("commit aria", "registry", "commit", [commitmentFor("aria", alice.evm, secret)]);
  unsigned("commit aria.studio", "registry", "commit", [commitmentFor("aria.studio", alice.evm, secret)]);
  time += 3600n; // well past the minimum reservation age
  signed(
    "register aria",
    "registry",
    alice,
    "register",
    [alice.evm, "aria", card, secret],
    Action.register(nameHash("aria"), card),
  );
  signed("setCard", "registry", alice, "setCard", [alice.evm, card2], Action.setCard(card2));
  signed(
    "claimName aria.studio as primary",
    "registry",
    alice,
    "claimName",
    [alice.evm, "aria.studio", true, secret],
    Action.claimName(nameHash("aria.studio"), true),
  );
  signed(
    "setPrimaryName aria",
    "registry",
    alice,
    "setPrimaryName",
    [alice.evm, "aria"],
    Action.setPrimaryName(nameHash("aria")),
  );
  signed(
    "releaseName aria.studio",
    "registry",
    alice,
    "releaseName",
    [alice.evm, "aria.studio"],
    Action.releaseName(nameHash("aria.studio")),
  );
  const kind = bytes32Text("form");
  const id = bytes32Text("f1");
  signed(
    "publish",
    "registry",
    alice,
    "publish",
    [alice.evm, kind, id, doc, true],
    Action.publish(kind, id, doc, true),
  );

  // ---- rooms ----
  const m1 = keccak256(toBytes("m1"));
  const d1 = keccak256(toBytes("d1"));
  const m2 = keccak256(toBytes("m2"));
  const d2 = keccak256(toBytes("d2"));
  const reason = bytes32Text("removed");
  signed("createRoom", "registry", alice, "createRoom", [alice.evm, room, m1, d1], Action.createRoom(room, m1, d1));
  signed(
    "setRole bob admin",
    "registry",
    alice,
    "setRole",
    [alice.evm, room, bob.evm, 2],
    Action.setRole(room, bob.evm, 2),
  );
  signed(
    "rotateRoom by bob",
    "registry",
    bob,
    "rotateRoom",
    [bob.evm, room, 2n, m2, d2, reason],
    Action.rotateRoom(room, 2n, m2, d2, reason),
  );
  signed(
    "transferRoom to bob",
    "registry",
    alice,
    "transferRoom",
    [alice.evm, room, bob.evm],
    Action.transferRoom(room, bob.evm),
  );
  signed("closeRoom by bob", "registry", bob, "closeRoom", [bob.evm, room], Action.closeRoom(room));

  // ---- capsules ----
  const create = (what: string, c: Hex, mode: 0 | 1 | 2, g: Address[], t: number, at: bigint, w: bigint, q: bigint) =>
    signed(
      what,
      "vault",
      alice,
      "create",
      [alice.evm, c, mode, g, t, at, w, q, 30n * 86400n, plan],
      Action.capsuleCreate({
        id: c,
        mode,
        guardians: g,
        threshold: t,
        releaseAt: at,
        waitSeconds: w,
        quietSeconds: q,
        accessSeconds: 30n * 86400n,
        planHash: plan,
      }),
    );
  create("create after-wait", cap, 1, [bob.evm, carol.evm], 1, 0n, 3600n, 0n);
  signed(
    "setGuardians",
    "vault",
    alice,
    "setGuardians",
    [alice.evm, cap, [carol.evm, dave.evm], 2, plan2],
    Action.setGuardians(cap, [carol.evm, dave.evm], 2, plan2),
  );
  signed("checkIn", "vault", alice, "checkIn", [alice.evm], Action.checkIn());
  signed("request by carol", "vault", carol, "request", [carol.evm, cap], Action.request(cap));
  signed("reject", "vault", alice, "reject", [alice.evm, cap], Action.reject(cap));
  signed("request by dave", "vault", dave, "request", [dave.evm, cap], Action.request(cap));
  signed("releaseNow", "vault", alice, "releaseNow", [alice.evm, cap], Action.releaseNow(cap));
  create("create if-quiet", cap2, 2, [bob.evm], 1, 0n, 0n, 86400n);
  signed("cancel", "vault", alice, "cancel", [alice.evm, cap2], Action.cancel(cap2));
  create("create at-time", cap3, 0, [dave.evm], 1, time + 100n, 0n, 0n);
  time += 200n;
  unsigned("finalize at-time", "vault", "finalize", [cap3]);

  // ---- anchors ----
  const k = bytes32Text("document");
  signed("anchor by alice", "anchorBook", alice, "anchor", [alice.evm, doc, k], Action.anchor(doc, k));
  signed("anchor by bob", "anchorBook", bob, "anchor", [bob.evm, doc, k], Action.anchor(doc, k));

  // ---- the name rule, as the app states it ----
  const names = [
    "aria",
    "abc",
    "ab",
    "a",
    "",
    "north.studio",
    "a_b-c",
    "0x1",
    "9lives",
    "aria-",
    "-aria",
    ".aria",
    "aria.",
    "_ar",
    "ar_",
    "a..b",
    "a--b",
    "Aria",
    "ARIA",
    "ar ia",
    "ari@",
    "arïa",
    "ариа",
    "abcdefghijabcdefghijabcdefghij",
    "abcdefghijabcdefghijabcdefghija",
    "a/b",
    "a+b",
    "a,b",
    "kapoor.family",
    "leaf.kettle",
    "x_y",
    "zz9",
  ].map((name) => ({ name, valid: NAME_RE.test(name) }));

  return {
    note: "Generated by packages/chain/test/vectors/write.ts from the app's own code. Do not edit.",
    chainId: CHAIN_ID.toString(),
    domain: keccak256(toBytes("MIZUHIKI_PQ_AUTH_V2")),
    signedActionSeconds: SIGNED_ACTION_SECONDS.toString(),
    contracts: ADDRESSES,
    accounts: [alice, bob, carol, dave].map((a) => ({ label: a.label, evm: a.evm, publicKey: a.publicKey })),
    steps,
    names,
  };
}

export const VECTORS_PATH = new URL("../../../../contracts/test/vectors/actions.json", import.meta.url);
