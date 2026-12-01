// The live watcher as a launchd job on this Mac (tests/testnet/src/watch.ts): every ten minutes it checks the live
// site, the API and the chain, and about once an hour seals a message to the watch persona's page and opens it.
//
//   pnpm watch:launchd              write ~/Library/LaunchAgents/local.mizuhiki.watch.plist and load it
//   pnpm watch:launchd print        print the job and change nothing
//   pnpm watch:launchd uninstall    unload it and remove the file
//
// Nothing here runs by itself: loading the job is the one step that is yours. The job runs as you, with no secret in
// the plist (the watch persona's key stays in var/personas.json, which only this machine has).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const LABEL = "local.mizuhiki.watch";
export const INTERVAL_SECONDS = 600;

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const str = (s) => `<string>${esc(s)}</string>`;

/** The job's property list. Every path is absolute: launchd gives a job almost no environment. */
export function renderPlist({ node, tsx, workdir, logDir, interval = INTERVAL_SECONDS }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${str(LABEL)}
  <key>ProgramArguments</key>
  <array>
    ${str(node)}
    ${str(tsx)}
    ${str("src/watch.ts")}
    ${str("--mode")}
    ${str("auto")}
  </array>
  <key>WorkingDirectory</key>
  ${str(workdir)}
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    ${str(`${dirname(node)}:/usr/bin:/bin:/usr/sbin:/sbin`)}
  </dict>
  <key>StartInterval</key>
  <integer>${String(interval)}</integer>
  <key>RunAtLoad</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  ${str(join(logDir, "launchd.out.log"))}
  <key>StandardErrorPath</key>
  ${str(join(logDir, "launchd.err.log"))}
</dict>
</plist>
`;
}

/**
 * A path to this node that survives an upgrade: Homebrew's versioned folder (…/Cellar/node/25.5.0/bin/node) is
 * deleted when node is upgraded, and its stable link (…/bin/node) is not. Used only when it is the same binary.
 */
export function stableNode(execPath, links = ["/opt/homebrew/bin/node", "/usr/local/bin/node"]) {
  for (const link of links) {
    try {
      if (realpathSync(link) === realpathSync(execPath)) return link;
    } catch {
      // no such link
    }
  }
  return execPath;
}

function main() {
  const [cmd = "install"] = process.argv.slice(2);
  if (!["install", "print", "uninstall"].includes(cmd)) {
    console.error(`unknown command "${cmd}": use install, print or uninstall`);
    process.exit(2);
  }
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const logDir = join(homedir(), "Library", "Logs", "mizuhiki-watch");
  const plistPath = join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
  const domain = `gui/${String(process.getuid?.() ?? 501)}`;

  if (cmd === "uninstall") {
    try {
      execFileSync("launchctl", ["bootout", `${domain}/${LABEL}`], { stdio: "ignore" });
    } catch {
      // not loaded
    }
    rmSync(plistPath, { force: true });
    console.log(`unloaded ${LABEL} and removed ${plistPath}. Logs stay in ${logDir}.`);
    return;
  }

  const tsx = join(root, "node_modules", "tsx", "dist", "cli.mjs");
  const workdir = join(root, "tests", "testnet");
  if (!existsSync(tsx)) {
    console.error(`${tsx} is missing: run pnpm install in the repository first.`);
    process.exit(1);
  }
  const plist = renderPlist({ node: stableNode(process.execPath), tsx, workdir, logDir });
  if (cmd === "print") {
    process.stdout.write(plist);
    return;
  }
  mkdirSync(logDir, { recursive: true });
  mkdirSync(dirname(plistPath), { recursive: true });
  writeFileSync(plistPath, plist, { mode: 0o644 });
  try {
    execFileSync("launchctl", ["bootout", `${domain}/${LABEL}`], { stdio: "ignore" });
  } catch {
    // not loaded yet
  }
  execFileSync("launchctl", ["bootstrap", domain, plistPath], { stdio: "inherit" });
  console.log(`loaded ${LABEL}: a run now, then every ${String(INTERVAL_SECONDS / 60)} minutes.`);
  console.log(`  log     ${join(logDir, "watch.log")} (one JSON line per run)`);
  console.log(`  state   ${join(logDir, "state.json")}`);
  console.log(`  stop    pnpm watch:launchd uninstall`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
