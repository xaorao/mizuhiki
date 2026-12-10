/**
 * The live watcher: checks the deployed product the way a visitor and an owner meet it, on a schedule, and says so
 * when it breaks. Run once per invocation; a scheduler (launchd on this Mac, a GitHub Actions cron) repeats it.
 *
 *   pnpm watch:live                          one run, by the plan (`auto`): the cheap checks, plus the sealed
 *                                            send-and-open path when it is due
 *   pnpm watch:live --mode full              everything, now
 *   pnpm watch:live --mode quick             the cheap checks only (they send nothing)
 *   pnpm watch:live --dry-run                run and print; keep no state, write no log, raise no alert
 *   pnpm watch:live --no-open                a machine without the watch persona's key (CI): seal, send and read the
 *                                            stored bytes back, but do not open them or look in the owner's inbox
 *
 * Checks (watch-logic.ts lists them): the site's /deployment.json names this repository's contracts and an https API;
 * the site's pages load; the API answers /health and lets the site's origin read it; both QoreChain nodes answer, agree
 * at one block and the chain is producing blocks; each contract's code on both nodes equals the recorded hash; then the
 * real front door, with the same library the command line uses (the checks the app makes, then the seal): a message
 * sealed to the watch persona's page, the bytes the API stored for it (their hash is the one sealed), the message
 * opened with the persona's key from those bytes, and the owner's inbox listing it.
 *
 * Alerts: a macOS notification and a line in the log file; a hook for anything else. Settings, all optional:
 *   MZK_SITE            the site (default https://mizuhiki-app.vercel.app)
 *   MZK_WATCH_NAME      the watch persona's @name (default mzk-livewatch); MZK_WATCH_PERSONA its label in var/personas.json
 *   MZK_WATCH_DIR       where state.json and watch.log live (default ~/Library/Logs/mizuhiki-watch)
 *   MZK_WATCH_HOOK      an executable run when an alert is raised: it gets the notice as JSON on its standard input and in
 *                       MZK_WATCH_LEVEL, MZK_WATCH_TITLE and MZK_WATCH_BODY. Not set by default: nothing is sent anywhere.
 * Exits 1 when any check that ran failed. Testnet only.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { keccak256 } from "viem";
import { signSiwq } from "@qorechain/qoresign";
import { Purpose, checkSignInMessage, fromUtf8, openItem } from "@mizuhiki/core";
import { CONTRACTS, NETWORK, NODES, takeSnapshot, type Snapshot } from "@mizuhiki/chain";
import { SendError, httpApi, sendTo } from "@mizuhiki/send";
import { storedPersona } from "./personas";
import {
  CHECKS,
  FULL_ONLY,
  appleScriptString,
  decide,
  notice,
  parseState,
  planRun,
  verdict,
  type CheckId,
  type CheckResult,
  type Mode,
  type Notice,
} from "./watch-logic";

const DEFAULT_SITE = "https://mizuhiki-app.vercel.app";
/** The chain's clock may lag its nodes' heads by a few blocks; a block older than this means it has stopped. */
const MAX_BLOCK_AGE_S = 300;
const HTTP_MS = 20_000;
const MAX_LOG_BYTES = 5 * 1024 * 1024;

interface Run {
  site: string;
  name: string;
  personaLabel: string;
  /** Set by the deployment check: the API the live site names. */
  api: string | null;
  /** Set by the chain check: both nodes at one block, which the contracts check reads from. */
  snap: Snapshot | null;
  /** Set by the send check. */
  sent: { hash: string; text: string } | null;
  /** Set by the stored check. */
  bytes: Uint8Array | null;
  open: boolean;
}

type Check = (run: Run) => Promise<string>;
class Skip extends Error {}

const sha256Hex = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const lc = (s: string) => s.toLowerCase();

async function http(url: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, { headers, signal: AbortSignal.timeout(HTTP_MS), redirect: "manual" });
}

async function json<T>(url: string, init: { headers?: Record<string, string>; method?: string; body?: unknown } = {}) {
  const res = await fetch(url, {
    method: init.method ?? "GET",
    headers: { ...(init.body ? { "content-type": "application/json" } : {}), ...init.headers },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
    signal: AbortSignal.timeout(HTTP_MS),
  });
  const text = await res.text();
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    // not JSON: the status says enough
  }
  if (!res.ok) throw new Error(`${url} answered ${String(res.status)}`);
  return body as T;
}

const checks: Record<CheckId, Check> = {
  async deployment(run) {
    const d = await json<{
      api?: unknown;
      network?: unknown;
      evmChainId?: unknown;
      contracts?: Record<string, string>;
      runtimeCodeHash?: Record<string, string>;
    }>(`${run.site}/deployment.json`);
    if (typeof d.api !== "string" || !d.api.startsWith("https://")) throw new Error("it names no https API");
    if (d.network !== NETWORK.chainId || d.evmChainId !== NETWORK.evmChainId)
      throw new Error(`it names network ${String(d.network)}, this build is ${NETWORK.chainId}`);
    for (const k of ["registry", "vault", "anchorBook", "shopEscrow", "recoveryVault", "escrowAddresses"] as const) {
      if (lc(d.contracts?.[k] ?? "") !== lc(CONTRACTS[k])) throw new Error(`it names another ${k} contract`);
      if (lc(d.runtimeCodeHash?.[k] ?? "") !== lc(CONTRACTS.runtimeCodeHash[k]))
        throw new Error(`it expects other code for the ${k}`);
    }
    run.api = d.api.replace(/\/+$/, "");
    return `names ${new URL(run.api).host}, and this repository's six contracts and code hashes`;
  },

  async site(run) {
    const pages: [string, RegExp][] = [
      ["/", /Mizuhiki/],
      ["/onchain", /Proof on QoreChain/],
      [`/@${run.name}`, new RegExp(`<title>[^<]*\\(@${run.name.replace(/\./g, "\\.")}\\) · Mizuhiki`)],
    ];
    const seen: string[] = [];
    for (const [path, want] of pages) {
      const r = await http(`${run.site}${path}`, { accept: "text/html" });
      if (r.status !== 200) throw new Error(`${path} answered ${String(r.status)}`);
      const body = await r.text();
      if (!want.test(body)) throw new Error(`${path} loaded without what it should say`);
      seen.push(path);
    }
    return `${seen.join(", ")} load`;
  },

  async api(run) {
    if (!run.api) throw new Skip("the deployment check did not name an API");
    const h = await json<{ ok?: boolean }>(`${run.api}/health`);
    if (h.ok !== true) throw new Error("/health did not say ok");
    return "/health ok";
  },

  async cors(run) {
    if (!run.api) throw new Skip("the deployment check did not name an API");
    const origin = new URL(run.site).origin;
    const r = await http(`${run.api}/pages/${run.name}`, { origin });
    if (r.status !== 200) throw new Error(`/pages/${run.name} answered ${String(r.status)}`);
    const allow = r.headers.get("access-control-allow-origin");
    if (allow !== origin && allow !== "*")
      throw new Error(`the API does not let ${origin} read it (${allow ?? "no header"})`);
    return `the API lets ${origin} read it`;
  },

  async chain(run) {
    const snap = await takeSnapshot(NODES, "never");
    run.snap = snap;
    const age = Math.round(Date.now() / 1000 - Number(snap.time));
    if (age > MAX_BLOCK_AGE_S) throw new Error(`the latest block (${snap.height.toString()}) is ${String(age)} s old`);
    return `both nodes agree at block ${snap.height.toLocaleString("en-US")}, ${String(Math.max(0, age))} s old`;
  },

  async contracts(run) {
    const snap = run.snap;
    if (!snap) throw new Skip("the chain check did not get both nodes at one block");
    for (const k of ["registry", "vault", "anchorBook", "shopEscrow", "recoveryVault", "escrowAddresses"] as const) {
      const code = await snap.code(CONTRACTS[k]);
      if (code === "0x") throw new Error(`no ${k} contract at ${CONTRACTS[k]}`);
      if (lc(keccak256(code)) !== lc(CONTRACTS.runtimeCodeHash[k]))
        throw new Error(`the ${k} code is not the recorded build`);
    }
    return "registry, vault and anchor book: code on both nodes equals the recorded hash";
  },

  async send(run) {
    if (!run.api) throw new Skip("the deployment check did not name an API");
    const text = `Live watch ${new Date().toISOString()}. Automated check; nothing to do.`;
    const r = await sendTo(httpApi(run.api, { timeoutMs: 90_000 }), `@${run.name}`, { text });
    run.sent = { hash: r.hash, text };
    return `sealed to @${run.name} (${String(r.readers)} reader${r.readers === 1 ? "" : "s"}), keys read on ${String(r.keysChecked.nodes)} nodes at block ${r.keysChecked.block.toLocaleString("en-US")}, id ${r.hash.slice(0, 8)}`;
  },

  async stored(run) {
    if (!run.sent || !run.api) throw new Skip("nothing was sent");
    const res = await fetch(`${run.api}/blobs/${run.sent.hash}`, { signal: AbortSignal.timeout(HTTP_MS) });
    if (!res.ok) throw new Error(`the API answered ${String(res.status)} for the sealed copy`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (sha256Hex(bytes) !== run.sent.hash) throw new Error("the stored bytes are not the envelope that was sealed");
    if (Buffer.from(bytes).includes(Buffer.from(run.sent.text.slice(0, 16))))
      throw new Error("the stored bytes hold readable text");
    run.bytes = bytes;
    return `${String(bytes.length)} bytes, SHA-256 equals the sealed id, no readable text`;
  },

  open(run) {
    if (!run.sent || !run.bytes) throw new Skip("no stored bytes to open");
    if (!run.open) throw new Skip("--no-open: not opened");
    const p = storedPersona(run.personaLabel);
    if (!p) throw new Skip(`no key for persona "${run.personaLabel}" on this machine (var/personas.json)`);
    const opened = JSON.parse(fromUtf8(openItem({ purpose: Purpose.message, envelope: run.bytes, keys: p.seal }))) as {
      text?: string;
    };
    if (opened.text !== run.sent.text) throw new Error("it opened, but to other text than was sent");
    return Promise.resolve("opened with the persona's key from the stored bytes; the text is what was sent");
  },

  async inbox(run) {
    if (!run.sent || !run.api) throw new Skip("nothing was sent");
    if (!run.open) throw new Skip("--no-open: the owner's inbox is not read");
    const p = storedPersona(run.personaLabel);
    if (!p) throw new Skip(`no key for persona "${run.personaLabel}" on this machine (var/personas.json)`);
    const c = await json<{ message: string; nonce: string }>(`${run.api}/auth/challenge`, {
      method: "POST",
      body: { address: p.address },
    });
    // The persona signs only a sign-in for the site being watched, its own address and this challenge.
    checkSignInMessage(c.message, { host: new URL(run.site).host, address: p.address, nonce: c.nonce });
    const { token } = await json<{ token: string }>(`${run.api}/auth/verify`, {
      method: "POST",
      body: { nonce: c.nonce, signature: signSiwq({ message: c.message, classicalKey: p.classical, pqKey: p.pq }) },
    });
    const auth = { authorization: `Bearer ${token}` };
    const list = await json<{ rows: { id: string; kind: string }[] }>(`${run.api}/owner/inbox?limit=50`, {
      headers: auth,
    });
    const row = list.rows.find((r) => r.id === run.sent?.hash);
    if (!row) throw new Error("the owner's inbox does not list the message that was just sent");
    // Keep the watch inbox from filling with its own items.
    await json(`${run.api}/owner/inbox/${run.sent.hash}`, {
      method: "PATCH",
      headers: auth,
      body: { read: true, archived: true },
    });
    return `the owner's inbox lists it (${row.kind}); archived`;
  },
};

/** What undici's bare "fetch failed" leaves out: the reason underneath, such as ENOTFOUND or ECONNREFUSED. */
function causeOf(e: Error): string {
  const c = e.cause as { code?: unknown; message?: unknown } | undefined;
  const why = typeof c?.code === "string" ? c.code : typeof c?.message === "string" ? c.message : "";
  return why ? ` (${why})` : "";
}

async function runOne(id: CheckId, run: Run): Promise<CheckResult> {
  const t = Date.now();
  try {
    const detail = await checks[id](run);
    return { id, ok: true, ms: Date.now() - t, detail };
  } catch (e) {
    const ms = Date.now() - t;
    if (e instanceof Skip) return { id, ok: true, skipped: true, ms, detail: e.message };
    const detail =
      e instanceof SendError
        ? `${e.kind}: ${e.message}`
        : e instanceof Error
          ? `${e.name === "TimeoutError" ? "timed out: " : ""}${e.message}${causeOf(e)}`
          : String(e);
    return { id, ok: false, ms, detail: detail.replace(/\s+/g, " ").slice(0, 400) };
  }
}

/** Every check of the plan, in order; with `retry`, the failed ones again after a wait, and the later result stands. */
async function runChecks(run: Run, plan: "quick" | "full", retry: number, waitMs: number): Promise<CheckResult[]> {
  const ids = CHECKS.filter((id) => plan === "full" || !FULL_ONLY.includes(id));
  let results: CheckResult[] = [];
  for (const id of ids) results.push(await runOne(id, run));
  for (let n = 0; n < retry && results.some((r) => !r.ok); n++) {
    await new Promise((r) => setTimeout(r, waitMs));
    // A failed step is retried together with everything after it, since the later ones depend on it.
    const first = results.findIndex((r) => !r.ok);
    const again: CheckResult[] = [];
    for (const id of ids.slice(first)) again.push(await runOne(id, run));
    results = [...results.slice(0, first), ...again];
  }
  return results;
}

function stateDir(): string {
  const dir =
    process.env.MZK_WATCH_DIR ??
    (platform() === "darwin"
      ? join(homedir(), "Library", "Logs", "mizuhiki-watch")
      : join(homedir(), ".local", "state", "mizuhiki-watch"));
  mkdirSync(dir, { recursive: true });
  return dir;
}

function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.${String(process.pid)}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, path);
}

function appendLog(dir: string, line: unknown): void {
  const path = join(dir, "watch.log");
  if (existsSync(path) && statSync(path).size > MAX_LOG_BYTES) renameSync(path, `${path}.1`);
  appendFileSync(path, `${JSON.stringify(line)}\n`, { mode: 0o600 });
}

function runCommand(file: string, args: string[], input?: string, env?: Record<string, string>): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { timeout: 20_000, env: { ...process.env, ...env } }, (err) =>
      err ? reject(new Error(err.message, { cause: err })) : resolve(),
    );
    if (input !== undefined) child.stdin?.end(input);
  });
}

/** Tell the maintainer: a macOS notification here, the hook if one is set. A failure to tell is logged, never thrown. */
async function alert(n: Notice, opts: { notify: boolean }, dir: string): Promise<void> {
  if (opts.notify && platform() === "darwin") {
    const sound = n.level === "down" ? ' sound name "Basso"' : "";
    await runCommand("osascript", [
      "-e",
      `display notification ${appleScriptString(n.body)} with title ${appleScriptString(n.title)}${sound}`,
    ]).catch((e: unknown) => appendLog(dir, { at: new Date().toISOString(), notifyFailed: String(e) }));
  }
  const hook = process.env.MZK_WATCH_HOOK;
  if (hook)
    await runCommand(hook, [], JSON.stringify(n), {
      MZK_WATCH_LEVEL: n.level,
      MZK_WATCH_TITLE: n.title,
      MZK_WATCH_BODY: n.body,
    }).catch((e: unknown) => appendLog(dir, { at: new Date().toISOString(), hookFailed: String(e) }));
}

async function main(): Promise<number> {
  const { values: v } = parseArgs({
    options: {
      mode: { type: "string", default: "auto" },
      site: { type: "string" },
      name: { type: "string" },
      persona: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      "no-open": { type: "boolean", default: false },
      "no-notify": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      retry: { type: "string", default: "0" },
      "retry-wait": { type: "string", default: "45" },
    },
  });
  if (!["auto", "quick", "full"].includes(v.mode)) throw new Error(`--mode is auto, quick or full, not "${v.mode}"`);
  const run: Run = {
    site: (v.site ?? process.env.MZK_SITE ?? DEFAULT_SITE).replace(/\/+$/, ""),
    name: lc(v.name ?? process.env.MZK_WATCH_NAME ?? "mzk-livewatch"),
    personaLabel: v.persona ?? process.env.MZK_WATCH_PERSONA ?? "live-watch",
    api: null,
    snap: null,
    sent: null,
    bytes: null,
    open: !v["no-open"],
  };
  const dry = v["dry-run"];
  const dir = dry ? null : stateDir();
  const stateFile = dir ? join(dir, "state.json") : null;
  const prev = parseState(stateFile && existsSync(stateFile) ? readFileSync(stateFile, "utf8") : null);
  const now = new Date();
  const plan = planRun(v.mode as Mode, prev, now);

  const results = await runChecks(run, plan, Number(v.retry), Number(v["retry-wait"]) * 1000);
  const { state, alerts } = decide(prev, results, new Date());
  const out = verdict(results);

  if (v.json)
    console.log(JSON.stringify({ at: now.toISOString(), site: run.site, plan, ok: out.ok, results, alerts }, null, 2));
  else {
    console.log(
      `mizuhiki watch: ${run.site}, ${plan} run${dry ? " (dry run: nothing is saved and no alert is raised)" : ""}`,
    );
    for (const r of results)
      console.log(
        `  ${r.skipped ? "SKIP" : r.ok ? "PASS" : "FAIL"}  ${r.id.padEnd(10)} ${String(r.ms).padStart(6)} ms  ${r.detail}`,
      );
    console.log(
      out.ok
        ? "all checks that ran passed"
        : `FAILED: ${out.failed.map((f) => f.id).join(", ") || "nothing could be checked"}`,
    );
    for (const a of alerts) console.log(`  alert (${a.kind}): ${a.id}`);
  }

  if (!dry && dir && stateFile) {
    writeAtomic(stateFile, JSON.stringify(state, null, 2));
    appendLog(dir, { at: now.toISOString(), site: run.site, plan, ok: out.ok, results, alerts });
    const n = notice(alerts, run.site, new Date());
    if (n) await alert(n, { notify: !v["no-notify"] }, dir);
  }
  return out.ok ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error(`mizuhiki watch could not run: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(2);
  },
);
