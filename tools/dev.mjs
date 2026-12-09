// Runs the whole product locally (pnpm dev; pnpm dev --backend for the API, indexer and helper only) against QoreChain testnet: database migrations,
// then the API, the indexer and the web app, with prefixed output.
import { spawn, execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const env = {
  ...process.env,
  DATABASE_URL: process.env.DATABASE_URL ?? "postgres://mizuhiki:mizuhiki-local-dev@127.0.0.1:5432/mizuhiki",
  NEXT_PUBLIC_API_URL: process.env.NEXT_PUBLIC_API_URL ?? "http://127.0.0.1:4000",
  // On a laptop every request comes from one loopback address, so the per-network starter-grant limit (5 a day,
  // THREAT_MODEL A9) would stop local sign-ups after five; the daily cap and every other check still apply.
  STARTER_PER_IP_DAY: process.env.STARTER_PER_IP_DAY ?? "100000",
  // The same for the relay's per-network limit (ARCHITECTURE 8j); per account and overall still apply.
  RELAY_PER_IP_DAY: process.env.RELAY_PER_IP_DAY ?? "100000",
};
// Postgres client tools: PG_BIN if set, else Homebrew's postgresql@17, else whatever is on PATH.
const HOMEBREW_PG = "/opt/homebrew/opt/postgresql@17/bin";
const pgBin = process.env.PG_BIN ?? (existsSync(HOMEBREW_PG) ? HOMEBREW_PG : "");
try {
  execSync(`${pgBin ? join(pgBin, "pg_isready") : "pg_isready"} -q`, { stdio: "ignore" });
} catch {
  console.error(
    "Postgres 17 is not answering on 127.0.0.1:5432. Start it (macOS: brew services start postgresql@17), or set PG_BIN to its bin folder.",
  );
  process.exit(1);
}
execSync("pnpm --filter @mizuhiki/db migrate", { stdio: "inherit", env });
// --backend serves a hosted site: each service runs as itself (no file watcher) and is started again if it stops, so
// one crash (a full disk, a lost database connection) cannot leave the API up while payments go unindexed.
const backend = process.argv.includes("--backend");
const run = backend ? "start" : "dev";
const procs = [
  ["api", "pnpm", ["--filter", "@mizuhiki/api", run], "\x1b[35m"],
  ["indexer", "pnpm", ["--filter", "@mizuhiki/indexer", run], "\x1b[36m"],
  // --backend leaves the web app out, for a machine that only serves a hosted site's API.
  ...(process.argv.includes("--backend") ? [] : [["web", "pnpm", ["--filter", "@mizuhiki/web", "dev"], "\x1b[33m"]]),
  // The opt-in Instant delivery helper, once provisioned (pnpm --filter @mizuhiki/delivery-agent provision).
  ...(existsSync(new URL("../services/delivery-agent/.env.local", import.meta.url))
    ? [["helper", "pnpm", ["--filter", "@mizuhiki/delivery-agent", "start"], "\x1b[32m"]]
    : []),
];
const children = new Map();
let stopping = false;
function start([name, cmd, args, color], restarts = 0) {
  // On Windows pnpm is a .cmd script, which only starts through a shell.
  const c = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "pipe"], shell: process.platform === "win32" });
  const began = Date.now();
  const out = (d) =>
    d
      .toString()
      .split("\n")
      .filter(Boolean)
      .forEach((l) => console.log(`${color}${name.padEnd(8)}\x1b[0m ${l}`));
  c.stdout.on("data", out);
  c.stderr.on("data", out);
  c.on("exit", (code) => {
    console.log(`${color}${name}\x1b[0m exited with ${code}`);
    if (stopping || !backend) return;
    // A service that ran a while starts over at once; one that keeps failing waits longer each time, up to a minute.
    const next = Date.now() - began > 60_000 ? 0 : restarts + 1;
    const wait = Math.min(60_000, 1000 * 2 ** next);
    console.log(`${color}${name}\x1b[0m starting again in ${wait / 1000}s`);
    setTimeout(() => !stopping && start([name, cmd, args, color], next), wait);
  });
  children.set(name, c);
}
procs.forEach((p) => start(p));
const stop = () => {
  stopping = true;
  children.forEach((c) => c.kill("SIGTERM"));
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
