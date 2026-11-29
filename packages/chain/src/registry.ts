/**
 * MizuhikiRegistry actions as the app performs them: each one signs the
 * action with the owner's ML-DSA-87 key, then hands it to `submitCall`, which
 * sends it through Mizuhiki's relay (or, in scripts, from the owner's window).
 */
import { encodeAbiParameters, getAddress, keccak256, toHex, type Address, type Hex } from "viem";
import { Action, nameHash, publicClient, signAction } from "./evm";
import { addressOf, mapSlot, snapshot, type ReadOpts, type Snapshot } from "./nodes";
import { mizuhikiRegistryAbi } from "./abi";
import { CONTRACTS } from "./deployment";
import { ChainError } from "./errors";
import { submitCall, type Owner } from "./submit";
import { parseAddress } from "@qorechain/qoresign";

const reg = { address: CONTRACTS.registry, abi: mizuhikiRegistryAbi } as const;

export function commitmentFor(name: string, owner: Address, secret: Hex): Hex {
  return keccak256(
    encodeAbiParameters([{ type: "string" }, { type: "address" }, { type: "bytes32" }], [name, owner, secret]),
  );
}

export const cardHashHex = (hexNoPrefix: string): Hex => `0x${hexNoPrefix}`;

/** Commit, wait for a newer block, then register name + card in one signed action. */
export async function registerName(
  owner: Owner,
  name: string,
  cardHash: Hex,
  onStage?: (s: "commit" | "wait" | "register", tx?: Hex) => void,
): Promise<{ commitTx: Hex; registerTx: Hex }> {
  const [existing] = await publicClient().readContract({ ...reg, functionName: "resolve", args: [name] });
  if (!/^0x0{40}$/i.test(existing)) {
    if (existing.toLowerCase() === owner.evm.toLowerCase())
      throw new ChainError("REFUSED", `@${name} is already yours.`);
    throw new ChainError("CONTRACT_REVERT", "That name was just taken. Nothing was charged.", { detail: "NameTaken" });
  }
  const secretBytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(secretBytes);
  const secret = toHex(secretBytes);
  onStage?.("commit");
  const c = await submitCall(owner, {
    ...reg,
    functionName: "commit",
    args: [commitmentFor(name, owner.evm, secret)],
  });
  onStage?.("wait", c.txHash);
  const pub = publicClient();
  for (let i = 0; i < 40; i++) {
    if ((await pub.getBlockNumber()) > c.blockNumber) break;
    await new Promise((r) => setTimeout(r, 800));
  }
  onStage?.("register");
  const sig = await signAction(
    owner,
    CONTRACTS.registry,
    mizuhikiRegistryAbi,
    Action.register(nameHash(name), cardHash),
  );
  const r = await submitCall(owner, {
    ...reg,
    functionName: "register",
    args: [owner.evm, name, cardHash, secret, sig],
  });
  return { commitTx: c.txHash, registerTx: r.txHash };
}

export async function setCardOnChain(owner: Owner, cardHash: Hex): Promise<Hex> {
  const sig = await signAction(owner, CONTRACTS.registry, mizuhikiRegistryAbi, Action.setCard(cardHash));
  return (await submitCall(owner, { ...reg, functionName: "setCard", args: [owner.evm, cardHash, sig] })).txHash;
}

/** MizuhikiRegistry storage slots (`forge inspect MizuhikiRegistry storageLayout`; pinned by test/layout.test.ts). */
export const REGISTRY_SLOTS = { ownerOfName: 1n, cardHashOf: 3n, rooms: 6n, roleOf: 7n } as const;

/**
 * Who holds a name and their card hash, as `resolve(name)` returns them, read from the registry's storage on both
 * QoreChain nodes at one block (ARCHITECTURE 8k).
 */
export async function resolveOnChainAt(
  snap: Snapshot,
  name: string,
): Promise<{ owner: Address | undefined; cardHash: Hex }> {
  const word = await snap.storage(CONTRACTS.registry, mapSlot("bytes32", nameHash(name), REGISTRY_SLOTS.ownerOfName));
  const owner = addressOf(word);
  const cardHash = await snap.storage(CONTRACTS.registry, mapSlot("address", owner, REGISTRY_SLOTS.cardHashOf));
  return { owner: /^0x0{40}$/i.test(owner) ? undefined : getAddress(owner), cardHash };
}

export async function resolveOnChain(name: string): Promise<{ owner: Address | undefined; cardHash: Hex }> {
  return resolveOnChainAt(await snapshot(), name);
}

/** Same rule as MizuhikiRegistry.isValidName (and core NAME_RE). */
const VALID_NAME = /^[a-z0-9](?:[a-z0-9._-]{1,28})[a-z0-9]$/;

/**
 * Whether `address` (qor1 or 0x) owns `name` on QoreChain now: `ownerOfName[keccak256(name)]`, read on both nodes at
 * one block (ARCHITECTURE 8k). Every @name shown next to an address is checked here first, so our server's labels are
 * suggestions only: a name that does not check is never shown.
 */
export async function holdsName(name: string, address: string, opts: ReadOpts = {}): Promise<boolean> {
  if (!VALID_NAME.test(name)) return false;
  const evm = address.startsWith("0x") ? address : parseAddress(address).hex;
  const snap = await snapshot(opts);
  const word = await snap.storage(CONTRACTS.registry, mapSlot("bytes32", nameHash(name), REGISTRY_SLOTS.ownerOfName));
  return addressOf(word).toLowerCase() === evm.toLowerCase();
}

/**
 * Who owns a name, read from MizuhikiRegistry on QoreChain (bech32), or null if nobody does. Anything that turns a
 * name into an account (a visitor page, an @name typed by the owner) checks it here instead of trusting our API,
 * so a server that swapped the account would be caught (THREAT_MODEL A1).
 */
export async function ownerOfName(name: string): Promise<string | null> {
  const { owner } = await resolveOnChain(name);
  return owner ? parseAddress(owner).bech32 : null;
}

/** Throws unless QoreChain says `name` belongs to `address`. */
export async function assertOwnsName(name: string, address: string): Promise<void> {
  const owner = await ownerOfName(name);
  if (!owner) throw new ChainError("REFUSED", `Nobody holds @${name} on QoreChain. Nothing was sent.`);
  if (owner !== parseAddress(address).bech32)
    throw new ChainError(
      "REFUSED",
      `QoreChain says @${name} belongs to a different account than the one shown. Nothing was sent.`,
    );
}

export async function primaryNameOf(owner: Address): Promise<Hex> {
  return publicClient().readContract({ ...reg, functionName: "primaryName", args: [owner] });
}

/**
 * Claim another name for an account that already has one (commit, wait a block, claim), as in sign-up but
 * without changing the card. `makePrimary` makes it the account's main name at once.
 */
export async function claimNameOnChain(
  owner: Owner,
  name: string,
  makePrimary: boolean,
  onStage?: (s: "commit" | "wait" | "claim", tx?: Hex) => void,
): Promise<{ commitTx: Hex; claimTx: Hex }> {
  const [existing] = await publicClient().readContract({ ...reg, functionName: "resolve", args: [name] });
  if (!/^0x0{40}$/i.test(existing)) {
    if (existing.toLowerCase() === owner.evm.toLowerCase())
      throw new ChainError("REFUSED", `@${name} is already yours.`);
    throw new ChainError("CONTRACT_REVERT", "That name is taken. Nothing was charged.", { detail: "NameTaken" });
  }
  const secretBytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(secretBytes);
  const secret = toHex(secretBytes);
  onStage?.("commit");
  const c = await submitCall(owner, {
    ...reg,
    functionName: "commit",
    args: [commitmentFor(name, owner.evm, secret)],
  });
  onStage?.("wait", c.txHash);
  const pub = publicClient();
  for (let i = 0; i < 40; i++) {
    if ((await pub.getBlockNumber()) > c.blockNumber) break;
    await new Promise((r) => setTimeout(r, 800));
  }
  onStage?.("claim");
  const sig = await signAction(
    owner,
    CONTRACTS.registry,
    mizuhikiRegistryAbi,
    Action.claimName(nameHash(name), makePrimary),
  );
  const r = await submitCall(owner, {
    ...reg,
    functionName: "claimName",
    args: [owner.evm, name, makePrimary, secret, sig],
  });
  return { commitTx: c.txHash, claimTx: r.txHash };
}

export async function setPrimaryNameOnChain(owner: Owner, name: string): Promise<Hex> {
  const sig = await signAction(owner, CONTRACTS.registry, mizuhikiRegistryAbi, Action.setPrimaryName(nameHash(name)));
  return (await submitCall(owner, { ...reg, functionName: "setPrimaryName", args: [owner.evm, name, sig] })).txHash;
}

export async function releaseNameOnChain(owner: Owner, name: string): Promise<Hex> {
  const sig = await signAction(owner, CONTRACTS.registry, mizuhikiRegistryAbi, Action.releaseName(nameHash(name)));
  return (await submitCall(owner, { ...reg, functionName: "releaseName", args: [owner.evm, name, sig] })).txHash;
}
