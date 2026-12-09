import { homedir } from "node:os";
import { join } from "node:path";

/** The recovery specs' parties: the owner and two contacts, by name, and every browser's device passphrase. */
export const OWNER = "mzk-e2e-recown";
export const C1 = "mzk-e2e-reck1";
export const C2 = "mzk-e2e-reck2";
export const PASS = "lantern river maple tea";

/**
 * Where recovery.spec.ts leaves the new device of a real recovery waiting on RecoveryVault, for
 * recovery.after-wait.spec.ts to finish once the contract's 48 hours have passed. Outside the repository: it holds a
 * browser's one-time key.
 */
export const AFTER_WAIT_STATE =
  process.env.RECOVERY_AFTER_WAIT_STATE ??
  join(homedir(), "qorechain", "qa-evidence", "recovery-after-wait", "state.json");
