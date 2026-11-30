/**
 * What this deployment of the site talks to, for anyone checking it from outside (`pnpm verify`): the Mizuhiki API
 * its pages call, the QoreChain network, and the contracts and code hashes the site's own chain reads use. Built from
 * the same constants the pages are built from, so a site pointed at other contracts says so here.
 */
import { CONTRACTS, NETWORK, NODES } from "@mizuhiki/chain";

export const dynamic = "force-static";

export function GET(): Response {
  return Response.json(
    {
      api: (process.env.NEXT_PUBLIC_API_URL ?? "http://127.0.0.1:4000").replace(/\/+$/, ""),
      network: NETWORK.chainId,
      evmChainId: NETWORK.evmChainId,
      nodes: NODES.map((n) => ({ name: n.name, rpc: n.rpc })),
      contracts: { registry: CONTRACTS.registry, vault: CONTRACTS.vault, anchorBook: CONTRACTS.anchorBook },
      runtimeCodeHash: CONTRACTS.runtimeCodeHash,
    },
    { headers: { "access-control-allow-origin": "*" } },
  );
}
