/**
 * The newest version of each signed people set (capsule guardians, recovery contacts; core peoplesets.ts) this device
 * has seen. A set older than that is refused: Mizuhiki's server cannot roll back to a list from before someone was
 * removed. Kept per account in this browser's storage; a device that never saw the newer set cannot tell, which
 * ARCHITECTURE 8k states.
 */
const key = (owner: string, scope: string) => `mzk:people-set:${owner}:${scope}`;

export function seenVersion(owner: string, scope: string): number {
  try {
    const v = Number(localStorage.getItem(key(owner, scope)) ?? "0");
    return Number.isSafeInteger(v) && v > 0 ? v : 0;
  } catch {
    return 0; // storage refused (private window): nothing remembered
  }
}

export function noteVersion(owner: string, scope: string, version: number): void {
  try {
    if (version > seenVersion(owner, scope)) localStorage.setItem(key(owner, scope), String(version));
  } catch {
    // Storage refused: nothing to remember.
  }
}
