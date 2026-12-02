/**
 * What the public invoice page keeps up to date while it is open (the payer's page and anyone else who holds the
 * link). The sealed invoice itself, its sender and its signature were checked when the page opened and never change;
 * what changes is whether it was cancelled and which payments QoreChain has confirmed for it.
 */
export interface Followed {
  id: string;
  owner: string;
  ownerName: string | null;
  envelope: string;
  state: "sent" | "cancelled";
  sentAt: string | null;
  payments: { txHash: string; from: string; denom: string; amount: string; at: string }[];
}

/**
 * The record to show after a fresh read, or null when the page should keep what it has: the read is about another
 * invoice or another sender (so it is not trusted to update this one), or nothing changed.
 */
export function followInvoice<T extends Followed>(current: T, fresh: T): T | null {
  if (fresh.id !== current.id || fresh.owner !== current.owner || fresh.envelope !== current.envelope) return null;
  const same =
    fresh.state === current.state &&
    fresh.sentAt === current.sentAt &&
    fresh.ownerName === current.ownerName &&
    fresh.payments.length === current.payments.length &&
    fresh.payments.every((p, i) => {
      const was = current.payments[i];
      return was !== undefined && p.txHash === was.txHash && p.amount === was.amount;
    });
  if (same) return null;
  return { ...current, state: fresh.state, sentAt: fresh.sentAt, ownerName: fresh.ownerName, payments: fresh.payments };
}
