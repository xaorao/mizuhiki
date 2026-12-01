/**
 * The decisions of the live watcher (`watch.ts`), kept free of network, disk and clock so each can be tested on its
 * own: which checks a run does, when a failure becomes an alert, when it is repeated, when a recovery is announced,
 * and how an alert is worded. A single failure never alerts (a node, the tunnel or a slow block can each miss once);
 * two in a row do, and one alert goes out per check until it recovers, with a reminder every few hours.
 */

/** Every check the watcher makes, in the order it makes them. */
export const CHECKS = [
  "deployment",
  "site",
  "api",
  "cors",
  "chain",
  "contracts",
  "send",
  "stored",
  "open",
  "inbox",
] as const;
export type CheckId = (typeof CHECKS)[number];

/** The checks that put a real sealed message through the front door. They cost the shared inbox one item, so they run less often. */
export const FULL_ONLY: readonly CheckId[] = ["send", "stored", "open", "inbox"];

/** What one check found. `skipped`: it could not be made here (no persona key on this machine, a check it depends on failed). */
export interface CheckResult {
  id: CheckId;
  ok: boolean;
  skipped?: boolean;
  ms: number;
  detail: string;
}

export interface CheckState {
  /** Runs in a row in which this check failed. */
  failing: number;
  /** When the current failure began (the first failed run), or null. */
  since: string | null;
  /** When an alert was last sent for the current failure, or null when none was. */
  alertedAt: string | null;
  lastOkAt: string | null;
  lastDetail: string;
}

export interface WatchState {
  v: 1;
  checks: Partial<Record<CheckId, CheckState>>;
  /** When the sealed send-and-open path last ran to the end. */
  lastFullAt: string | null;
  lastRunAt: string | null;
}

export const EMPTY_STATE: WatchState = { v: 1, checks: {}, lastFullAt: null, lastRunAt: null };

export interface Policy {
  /** Failed runs in a row before the first alert. */
  failAfter: number;
  /** While a check stays down, how long between reminders. */
  repeatMs: number;
  /** How long between runs of the sealed send-and-open path. */
  fullEveryMs: number;
}

export const DEFAULT_POLICY: Policy = {
  failAfter: 2,
  repeatMs: 6 * 3_600_000,
  fullEveryMs: 60 * 60_000,
};

export type Mode = "quick" | "full" | "auto";

/**
 * `auto` (what the scheduled job uses): the full path when it has not run for `fullEveryMs`, or while any of its checks
 * is failing, so a problem is confirmed or cleared within one interval instead of waiting out the hour.
 */
export function planRun(mode: Mode, state: WatchState, now: Date, policy: Policy = DEFAULT_POLICY): "quick" | "full" {
  if (mode !== "auto") return mode;
  const last = state.lastFullAt ? Date.parse(state.lastFullAt) : Number.NaN;
  if (!Number.isFinite(last) || now.getTime() - last >= policy.fullEveryMs) return "full";
  return FULL_ONLY.some((id) => (state.checks[id]?.failing ?? 0) > 0) ? "full" : "quick";
}

export type AlertKind = "down" | "still-down" | "recovered";
export interface Alert {
  kind: AlertKind;
  id: CheckId;
  detail: string;
  /** When the failure began (for "recovered": when it began, so the message can say how long it lasted). */
  since: string | null;
}

/**
 * Fold one run's results into the state and say which alerts that earns. A skipped check changes nothing: not having
 * been able to look is neither a pass nor a failure.
 */
export function decide(
  prev: WatchState,
  results: readonly CheckResult[],
  now: Date,
  policy: Policy = DEFAULT_POLICY,
): { state: WatchState; alerts: Alert[] } {
  const at = now.toISOString();
  const checks: WatchState["checks"] = { ...prev.checks };
  const alerts: Alert[] = [];
  let ranFull = false;
  for (const r of results) {
    if (FULL_ONLY.includes(r.id) && !r.skipped) ranFull = true;
    if (r.skipped) continue;
    const before = checks[r.id] ?? { failing: 0, since: null, alertedAt: null, lastOkAt: null, lastDetail: "" };
    if (r.ok) {
      if (before.alertedAt) alerts.push({ kind: "recovered", id: r.id, detail: r.detail, since: before.since });
      checks[r.id] = { failing: 0, since: null, alertedAt: null, lastOkAt: at, lastDetail: r.detail };
      continue;
    }
    const failing = before.failing + 1;
    const since = before.since ?? at;
    let alertedAt = before.alertedAt;
    if (failing >= policy.failAfter) {
      if (!alertedAt) {
        alerts.push({ kind: "down", id: r.id, detail: r.detail, since });
        alertedAt = at;
      } else if (now.getTime() - Date.parse(alertedAt) >= policy.repeatMs) {
        alerts.push({ kind: "still-down", id: r.id, detail: r.detail, since });
        alertedAt = at;
      }
    }
    checks[r.id] = { failing, since, alertedAt, lastOkAt: before.lastOkAt, lastDetail: r.detail };
  }
  return {
    state: { v: 1, checks, lastFullAt: ranFull ? at : prev.lastFullAt, lastRunAt: at },
    alerts,
  };
}

/** Did the run pass? Skipped checks do not count against it; a run in which nothing could be checked does not pass. */
export function verdict(results: readonly CheckResult[]): {
  ok: boolean;
  failed: CheckResult[];
  skipped: CheckResult[];
} {
  const failed = results.filter((r) => !r.skipped && !r.ok);
  const skipped = results.filter((r) => r.skipped);
  const ran = results.length - skipped.length;
  return { ok: failed.length === 0 && ran > 0, failed, skipped };
}

export interface Notice {
  level: "down" | "recovered";
  title: string;
  body: string;
}

const TITLES: Record<AlertKind, string> = {
  down: "is down",
  "still-down": "is still down",
  recovered: "is back",
};

function span(from: string | null, to: Date): string {
  if (!from) return "";
  const min = Math.max(0, Math.round((to.getTime() - Date.parse(from)) / 60_000));
  if (min < 90) return `${String(min)} min`;
  return `${String(Math.round(min / 6) / 10)} h`;
}

/**
 * One notice for a run, however many checks changed: the failures first, the recoveries only when nothing is failing.
 * Null when there is nothing to say.
 */
export function notice(alerts: readonly Alert[], site: string, now: Date): Notice | null {
  const bad = alerts.filter((a) => a.kind !== "recovered");
  const good = alerts.filter((a) => a.kind === "recovered");
  const host = (() => {
    try {
      return new URL(site).host;
    } catch {
      return site;
    }
  })();
  if (bad.length > 0) {
    const words = bad.some((a) => a.kind === "down") ? TITLES.down : TITLES["still-down"];
    return {
      level: "down",
      title: `Mizuhiki live ${words}: ${bad.map((a) => a.id).join(", ")}`,
      body: bad.map((a) => `${a.id}: ${a.detail}${a.since ? ` (since ${span(a.since, now)} ago)` : ""}`).join("\n"),
    };
  }
  if (good.length > 0)
    return {
      level: "recovered",
      title: `Mizuhiki live ${TITLES.recovered}: ${good.map((a) => a.id).join(", ")}`,
      body:
        good.map((a) => `${a.id}: ${a.detail}${a.since ? ` (was down ${span(a.since, now)})` : ""}`).join("\n") +
        `\n${host}`,
    };
  return null;
}

/** A string as an AppleScript literal: only the backslash and the double quote need escaping; newlines become spaces. */
export function appleScriptString(s: string): string {
  return `"${s
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/[\r\n]+/g, " · ")}"`;
}

/** Reads a state file, whatever is in it: anything that is not a state of this version starts the watcher afresh. */
export function parseState(text: string | null): WatchState {
  if (!text) return EMPTY_STATE;
  try {
    const j = JSON.parse(text) as Record<string, unknown> | null;
    const raw = j?.checks;
    if (!j || j.v !== 1 || typeof raw !== "object" || raw === null) return EMPTY_STATE;
    const saved = raw as Record<string, Partial<Record<keyof CheckState, unknown>> | null | undefined>;
    const checks: WatchState["checks"] = {};
    for (const id of CHECKS) {
      const c = saved[id];
      if (c && typeof c.failing === "number" && c.failing >= 0)
        checks[id] = {
          failing: c.failing,
          since: typeof c.since === "string" ? c.since : null,
          alertedAt: typeof c.alertedAt === "string" ? c.alertedAt : null,
          lastOkAt: typeof c.lastOkAt === "string" ? c.lastOkAt : null,
          lastDetail: typeof c.lastDetail === "string" ? c.lastDetail : "",
        };
    }
    return {
      v: 1,
      checks,
      lastFullAt: typeof j.lastFullAt === "string" ? j.lastFullAt : null,
      lastRunAt: typeof j.lastRunAt === "string" ? j.lastRunAt : null,
    };
  } catch {
    return EMPTY_STATE;
  }
}
