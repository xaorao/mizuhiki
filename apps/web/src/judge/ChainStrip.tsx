"use client";
/**
 * What this page talks to, read from QoreChain now: the network, the block both nodes agree on, and our six contracts
 * with explorer links. The block is the one every check on the page is read at, so a judge sees the chain move.
 */
import { useCallback } from "react";
import { Button, Icon, Skeleton } from "@mizuhiki/ui";
import { CONTRACTS, NETWORK, explorerAddress, snapshot } from "@mizuhiki/chain";
import { useRead } from "./hooks";
import { Tags, Unreachable } from "./parts";
import s from "./judge.module.css";

const short = (a: string) => `${a.slice(0, 8)}…${a.slice(-6)}`;

async function readBlock(): Promise<{ height: bigint; nodes: 1 | 2; ageSeconds: number }> {
  const snap = await snapshot();
  return {
    height: snap.height,
    nodes: snap.check.nodes,
    ageSeconds: Math.max(0, Math.round(Date.now() / 1000 - Number(snap.time))),
  };
}

export function ChainStrip({ attempt, retry }: { attempt: number; retry: () => void }) {
  const read = useCallback(readBlock, []);
  const st = useRead(read, attempt);
  const contracts = [
    ["Registry", CONTRACTS.registry],
    ["Vault", CONTRACTS.vault],
    ["AnchorBook", CONTRACTS.anchorBook],
    ["ShopEscrow", CONTRACTS.shopEscrow],
    ["RecoveryVault", CONTRACTS.recoveryVault],
    ["Deposit addresses", CONTRACTS.escrowAddresses],
  ] as const;
  return (
    <aside className={s.strip} aria-label="What this page talks to" data-testid="chain-strip">
      <h2 className={s.stripHead}>The chain it talks to</h2>
      <Tags where={["chain"]} />
      <dl className={s.facts}>
        <div>
          <dt>Network</dt>
          <dd>
            {NETWORK.chainId}, EVM {NETWORK.evmChainId}
          </dd>
        </div>
        <div>
          <dt>Latest block</dt>
          <dd data-testid="chain-block">
            {st.s === "loading" ? (
              <Skeleton lines={1} height={16} />
            ) : st.s === "ok" ? (
              <>
                {st.v.height.toLocaleString("en-US")}, {st.v.ageSeconds} s ago
                <span className={s.small}> {st.v.nodes === 2 ? "both nodes agree" : "one node answered"}</span>
              </>
            ) : (
              "not read just now"
            )}
          </dd>
        </div>
        {contracts.map(([name, address]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd>
              <a className={s.link} href={explorerAddress(address)} target="_blank" rel="noreferrer">
                <code>{short(address)}</code> <Icon name="share" size={12} />
              </a>
            </dd>
          </div>
        ))}
      </dl>
      {st.s === "offline" ? (
        <Unreachable what="QoreChain" onRetry={retry} />
      ) : (
        <Button size="sm" variant="line" icon="refresh" onClick={retry}>
          Read again
        </Button>
      )}
      <p className={s.small}>
        The six contracts are compared with this repository&apos;s build on <a href="/onchain">/onchain</a>.
      </p>
    </aside>
  );
}
