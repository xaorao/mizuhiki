import type { Address, Hex } from "viem";
import d from "./deployment.testnet.json" with { type: "json" };

/**
 * Our contracts on QoreChain testnet, from the deployment record (written by tests/testnet/src/deploy-v2.ts, which
 * checks each contract's code on both nodes against this repository's build before recording it).
 *
 * The current release carries a deadline in every signed action. The first release (v1) is kept for reading only:
 * proof anchors made in its AnchorBook, and notes written there up to `v1.until`, still count (notes.ts, proof.ts).
 * Its names, rooms and capsules were test data and were made again on the current contracts.
 */
export const CONTRACTS = {
  version: d.version,
  registry: d.registry as Address,
  vault: d.vault as Address,
  anchorBook: d.anchorBook as Address,
  /** Holds a buyer's payment until delivery (ARCHITECTURE 8s, W7.4). */
  shopEscrow: d.shopEscrow as Address,
  /** One-time deposit addresses for ShopEscrow (ARCHITECTURE 8s, W8.1). */
  escrowAddresses: d.escrowAddresses as Address,
  /** The spare key's wait and veto (ARCHITECTURE 8s, W7.5). */
  recoveryVault: d.recoveryVault as Address,
  /** The ERC-20 the escrow holds besides QOR (fUSD). */
  stableToken: d.stableToken as Address,
  /** The block the escrow and recovery vault were deployed in. */
  w7Block: BigInt(d.deployedAt.w7Block),
  shopEscrowTx: d.deployedAt.shopEscrowTx as Hex,
  escrowAddressesTx: d.deployedAt.escrowAddressesTx as Hex,
  recoveryVaultTx: d.deployedAt.recoveryVaultTx as Hex,
  deployBlock: BigInt(d.deployedAt.block),
  registryTx: d.deployedAt.registryTx as Hex,
  vaultTx: d.deployedAt.vaultTx as Hex,
  anchorBookTx: d.deployedAt.anchorBookTx as Hex,
  /** keccak256 of each contract's runtime code, checked on both nodes when it was deployed. */
  runtimeCodeHash: {
    registry: d.runtimeCodeHash.registry as Hex,
    vault: d.runtimeCodeHash.vault as Hex,
    anchorBook: d.runtimeCodeHash.anchorBook as Hex,
    shopEscrow: d.runtimeCodeHash.shopEscrow as Hex,
    escrowAddresses: d.runtimeCodeHash.escrowAddresses as Hex,
    recoveryVault: d.runtimeCodeHash.recoveryVault as Hex,
  },
  v1: {
    registry: d.v1.registry as Address,
    vault: d.v1.vault as Address,
    anchorBook: d.v1.anchorBook as Address,
    /** The last block before the current release: v1 notes written after it do not count. */
    until: BigInt(d.v1.until),
    deployBlock: BigInt(d.v1.deployedAt.block),
    registryTx: d.v1.deployedAt.registryTx as Hex,
    vaultTx: d.v1.deployedAt.vaultTx as Hex,
    anchorBookTx: d.v1.deployedAt.anchorBookTx as Hex,
  },
  /** The registry from before AnchorBook existed (one anchor per fingerprint); its proof anchors stay readable. */
  firstRegistry: d.firstRegistry.address as Address,
  firstRegistryTx: d.firstRegistry.tx as Hex,
} as const;

/** Every contract that ever held proof anchors with the registry's layout (`_anchors[contentHash]`, slot 5). */
export const REGISTRY_ANCHOR_CONTRACTS: readonly Address[] = [CONTRACTS.firstRegistry, CONTRACTS.v1.registry];
