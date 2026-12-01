/**
 * The live watcher's decisions (tests/testnet/src/watch-logic.ts): when a failure becomes an alert, when it is
 * repeated, when a recovery is announced, which checks a run makes, and how a notice is worded and escaped.
 */
import { describe, expect, it } from "vitest";
import {
  CHECKS,
  DEFAULT_POLICY,
  EMPTY_STATE,
  FULL_ONLY,
  appleScriptString,
  decide,
  notice,
  parseState,
  planRun,
  verdict,
  type CheckId,
  type CheckResult,
  type WatchState,
} from "../../src/watch-logic";

const T0 = new Date("2026-12-01T10:00:00.000Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const pass = (id: CheckId, detail = "fine"): CheckResult => ({ id, ok: true, ms: 5, detail });
const fail = (id: CheckId, detail = "broken"): CheckResult => ({ id, ok: false, ms: 5, detail });
const skip = (id: CheckId): CheckResult => ({ id, ok: true, skipped: true, ms: 0, detail: "not here" });
/** Runs decide over a list of (minutes since T0, results), returning the alerts of each run and the last state. */
function play(runs: [number, CheckResult[]][]): { alerts: string[][]; state: WatchState } {
  let state = EMPTY_STATE;
  const alerts: string[][] = [];
  for (const [m, results] of runs) {
    const d = decide(state, results, at(m));
    state = d.state;
    alerts.push(d.alerts.map((a) => `${a.kind}:${a.id}`));
  }
  return { alerts, state };
}

describe("the checks", () => {
  it("lists each check once, and the sealed path is a subset", () => {
    expect(new Set(CHECKS).size).toBe(CHECKS.length);
    for (const id of FULL_ONLY) expect(CHECKS).toContain(id);
    expect(FULL_ONLY).toEqual(["send", "stored", "open", "inbox"]);
  });
});

describe("planRun: which checks this run makes", () => {
  const done = (m: number, extra: Partial<WatchState> = {}): WatchState => ({
    ...EMPTY_STATE,
    lastFullAt: at(m).toISOString(),
    ...extra,
  });
  it("takes an explicit mode as it is", () => {
    expect(planRun("quick", EMPTY_STATE, T0)).toBe("quick");
    expect(planRun("full", done(0), at(1))).toBe("full");
  });
  it("auto: the sealed path has never run, so it runs", () => {
    expect(planRun("auto", EMPTY_STATE, T0)).toBe("full");
  });
  it("auto: quick while the last full run is recent, full once the interval has passed", () => {
    expect(planRun("auto", done(0), at(10))).toBe("quick");
    expect(planRun("auto", done(0), at(59))).toBe("quick");
    expect(planRun("auto", done(0), at(60))).toBe("full");
    expect(planRun("auto", done(0), at(600))).toBe("full");
  });
  it("auto: a failing sealed-path check brings the full run forward, so it is confirmed or cleared at once", () => {
    const failing = (id: CheckId): WatchState["checks"] => ({
      [id]: { failing: 1, since: T0.toISOString(), alertedAt: null, lastOkAt: null, lastDetail: "x" },
    });
    expect(planRun("auto", done(0, { checks: failing("send") }), at(10))).toBe("full");
    expect(planRun("auto", done(0, { checks: failing("inbox") }), at(10))).toBe("full");
    // A cheap check failing does not send a message to look into it.
    expect(planRun("auto", done(0, { checks: failing("chain") }), at(10))).toBe("quick");
  });
  it("auto: an unreadable last-full time counts as never", () => {
    expect(planRun("auto", { ...EMPTY_STATE, lastFullAt: "yesterday-ish" }, T0)).toBe("full");
  });
});

describe("decide: failures, alerts, reminders and recoveries", () => {
  it("raises nothing while everything passes, and records the full run only when the sealed path ran", () => {
    const quick = decide(EMPTY_STATE, [pass("deployment"), pass("api")], T0);
    expect(quick.alerts).toEqual([]);
    expect(quick.state.lastFullAt).toBeNull();
    expect(quick.state.lastRunAt).toBe(T0.toISOString());
    const full = decide(quick.state, [pass("api"), pass("send")], at(10));
    expect(full.state.lastFullAt).toBe(at(10).toISOString());
  });

  it("does not alert on one failure, alerts once on the second in a row, and then stays quiet", () => {
    const { alerts, state } = play([
      [0, [fail("api")]],
      [10, [fail("api")]],
      [20, [fail("api")]],
      [30, [fail("api")]],
    ]);
    expect(alerts).toEqual([[], ["down:api"], [], []]);
    expect(state.checks.api).toMatchObject({ failing: 4, since: T0.toISOString(), alertedAt: at(10).toISOString() });
  });

  it("a pass between two failures starts the count again", () => {
    const { alerts } = play([
      [0, [fail("chain")]],
      [10, [pass("chain")]],
      [20, [fail("chain")]],
      [30, [pass("chain")]],
    ]);
    expect(alerts).toEqual([[], [], [], []]);
  });

  it("reminds only after the repeat interval, then waits another one", () => {
    const six = DEFAULT_POLICY.repeatMs / 60_000;
    const { alerts } = play([
      [0, [fail("api")]],
      [10, [fail("api")]],
      [10 + six - 1, [fail("api")]],
      [10 + six, [fail("api")]],
      [10 + six + 5, [fail("api")]],
      [10 + 2 * six, [fail("api")]],
    ]);
    expect(alerts).toEqual([[], ["down:api"], [], ["still-down:api"], [], ["still-down:api"]]);
  });

  it("announces a recovery once, only for a failure that was alerted, and a later failure counts from nothing", () => {
    const { alerts, state } = play([
      [0, [fail("api")]],
      [10, [fail("api")]],
      [20, [pass("api")]],
      [30, [pass("api")]],
      [40, [fail("api")]],
      [50, [pass("api")]],
    ]);
    expect(alerts).toEqual([[], ["down:api"], ["recovered:api"], [], [], []]);
    expect(state.checks.api).toMatchObject({ failing: 0, since: null, alertedAt: null });
  });

  it("a failure that was never alerted recovers without a word", () => {
    expect(
      play([
        [0, [fail("site")]],
        [10, [pass("site")]],
      ]).alerts,
    ).toEqual([[], []]);
  });

  it("alerts each check on its own", () => {
    const { alerts } = play([
      [0, [fail("api"), pass("chain")]],
      [10, [fail("api"), fail("chain")]],
      [20, [pass("api"), fail("chain")]],
    ]);
    expect(alerts).toEqual([[], ["down:api"], ["recovered:api", "down:chain"]]);
  });

  it("a skipped check is neither a failure nor a recovery, and does not record a full run", () => {
    const failed = play([
      [0, [fail("send")]],
      [10, [fail("send")]],
    ]).state;
    const d = decide(failed, [skip("send"), skip("stored")], at(20));
    expect(d.alerts).toEqual([]);
    expect(d.state.checks.send).toEqual(failed.checks.send);
    expect(d.state.lastFullAt).toBe(failed.lastFullAt);
    // Skipped checks do not erase a failure that was already alerted: it is still open.
    expect(decide(d.state, [pass("send")], at(30)).alerts.map((a) => a.kind)).toEqual(["recovered"]);
  });

  it("honours another policy", () => {
    const strict = { ...DEFAULT_POLICY, failAfter: 1 };
    expect(decide(EMPTY_STATE, [fail("api")], T0, strict).alerts.map((a) => a.kind)).toEqual(["down"]);
    const lax = { ...DEFAULT_POLICY, failAfter: 3 };
    let s = decide(EMPTY_STATE, [fail("api")], T0, lax).state;
    s = decide(s, [fail("api")], at(10), lax).state;
    expect(decide(s, [fail("api")], at(20), lax).alerts.map((a) => a.kind)).toEqual(["down"]);
  });

  it("keeps what the failing check said last, and when it last passed", () => {
    const { state } = play([
      [0, [pass("api", "ok then")]],
      [10, [fail("api", "first")]],
      [20, [fail("api", "second")]],
    ]);
    expect(state.checks.api).toMatchObject({ lastOkAt: T0.toISOString(), lastDetail: "second" });
  });

  it("does not change the state it is given", () => {
    const before = JSON.stringify(EMPTY_STATE);
    decide(EMPTY_STATE, [fail("api")], T0);
    expect(JSON.stringify(EMPTY_STATE)).toBe(before);
  });
});

describe("verdict", () => {
  it("passes when everything that ran passed, whatever was skipped", () => {
    const v = verdict([pass("api"), skip("open")]);
    expect(v.ok).toBe(true);
    expect(v.skipped.map((r) => r.id)).toEqual(["open"]);
  });
  it("fails on any failure and names it", () => {
    const v = verdict([pass("api"), fail("chain"), fail("send")]);
    expect(v.ok).toBe(false);
    expect(v.failed.map((r) => r.id)).toEqual(["chain", "send"]);
  });
  it("does not pass a run in which nothing could be checked", () => {
    expect(verdict([skip("open"), skip("inbox")]).ok).toBe(false);
    expect(verdict([]).ok).toBe(false);
  });
});

describe("notice: one message per run", () => {
  const site = "https://mizuhiki-app.vercel.app";
  const down = (id: CheckId, since: Date | null = T0) => ({
    kind: "down" as const,
    id,
    detail: `${id} broke`,
    since: since ? since.toISOString() : null,
  });
  it("is null when there is nothing to say", () => {
    expect(notice([], site, T0)).toBeNull();
  });
  it("names every failing check in one title, with what each said and for how long", () => {
    const n = notice([down("api"), down("send")], site, at(25));
    expect(n?.level).toBe("down");
    expect(n?.title).toBe("Mizuhiki live is down: api, send");
    expect(n?.body).toBe("api: api broke (since 25 min ago)\nsend: send broke (since 25 min ago)");
  });
  it("says 'still down' when every alert is a reminder", () => {
    const n = notice([{ ...down("api"), kind: "still-down" }], site, at(400));
    expect(n?.title).toBe("Mizuhiki live is still down: api");
    expect(n?.body).toBe("api: api broke (since 6.7 h ago)");
  });
  it("puts failures before recoveries, and reports a recovery on its own", () => {
    const rec = { kind: "recovered" as const, id: "chain" as const, detail: "back", since: T0.toISOString() };
    expect(notice([rec, down("api")], site, at(5))?.title).toBe("Mizuhiki live is down: api");
    const n = notice([rec], site, at(90));
    expect(n).toEqual({
      level: "recovered",
      title: "Mizuhiki live is back: chain",
      body: "chain: back (was down 1.5 h)\nmizuhiki-app.vercel.app",
    });
  });
  it("copes with a missing start and a site that is not an address", () => {
    expect(notice([down("api", null)], site, T0)?.body).toBe("api: api broke");
    const rec = { kind: "recovered" as const, id: "api" as const, detail: "ok", since: null };
    expect(notice([rec], "not a url", T0)?.body).toBe("api: ok\nnot a url");
  });
});

describe("appleScriptString", () => {
  it("wraps in quotes and escapes the two characters AppleScript reads inside them", () => {
    expect(appleScriptString('say "hi" \\ bye')).toBe('"say \\"hi\\" \\\\ bye"');
  });
  it("turns line breaks into separators, so a notification is one line", () => {
    expect(appleScriptString("a\nb\r\nc")).toBe('"a · b · c"');
  });
  it("keeps text from a failing server inside the literal: it cannot close the string and run anything", () => {
    const hostile = '" & (do shell script "touch /tmp/x") & "';
    const out = appleScriptString(hostile);
    // Every double quote inside is preceded by a backslash, so the whole thing is one string literal.
    expect(out.slice(1, -1).replace(/\\"/g, "")).not.toContain('"');
    expect(out.startsWith('"') && out.endsWith('"')).toBe(true);
  });
});

describe("parseState", () => {
  it("starts afresh from nothing, junk, or a state of another version", () => {
    expect(parseState(null)).toEqual(EMPTY_STATE);
    expect(parseState("")).toEqual(EMPTY_STATE);
    expect(parseState("{not json")).toEqual(EMPTY_STATE);
    expect(parseState("null")).toEqual(EMPTY_STATE);
    expect(parseState('{"v":2,"checks":{}}')).toEqual(EMPTY_STATE);
    expect(parseState('{"v":1,"checks":null}')).toEqual(EMPTY_STATE);
  });
  it("reads back what decide wrote", () => {
    const { state } = play([
      [0, [fail("api"), pass("chain")]],
      [10, [fail("api"), pass("send")]],
    ]);
    expect(parseState(JSON.stringify(state))).toEqual(state);
  });
  it("drops checks it does not know, and entries that make no sense", () => {
    const s = parseState(
      JSON.stringify({
        v: 1,
        checks: { api: { failing: 2 }, nonsense: { failing: 1 }, chain: { failing: -3 }, site: "x" },
        lastFullAt: 7,
      }),
    );
    expect(Object.keys(s.checks)).toEqual(["api"]);
    expect(s.checks.api).toEqual({ failing: 2, since: null, alertedAt: null, lastOkAt: null, lastDetail: "" });
    expect(s.lastFullAt).toBeNull();
  });
});
