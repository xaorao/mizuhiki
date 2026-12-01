// Runs QoreScan against the contracts, the deployed accounts and the live endpoints and writes the snapshot that
// `pnpm cbom:build` merges. Needs the network and a qorescan binary (QORESCAN, or on PATH), so it is a maintainer's
// command, run when the contracts, the endpoints or the QoreChain network change; CI never runs it.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SNAPSHOT_PATH, listRepoFiles } from "./build.mjs";
import { scan } from "./inventory.mjs";

export async function runScan(root, bin = process.env.QORESCAN ?? "qorescan") {
  const deployment = await (await fetch(scan.deploymentUrl)).json();
  const apiHost = new URL(deployment.api).host;
  // The host comes from a file on the network: only a plain host name (and port) is passed on to the scanner.
  if (!/^[a-z0-9.-]{1,253}(?::\d{1,5})?$/i.test(apiHost)) throw new Error(`refusing to scan the API host ${apiHost}`);
  const tls = [...scan.tls, apiHost.includes(":") ? apiHost : `${apiHost}:443`];

  // QoreScan reports paths relative to the directory it is given, so the contract sources are copied to a scratch
  // directory with their repository paths and that directory is scanned: the evidence then reads contracts/src/X.sol.
  const stage = mkdtempSync(join(tmpdir(), "cbom-scan-"));
  try {
    for (const dir of scan.solidity) {
      for (const f of listRepoFiles(root).filter((x) => x.startsWith(`${dir}/`) && x.endsWith(".sol"))) {
        mkdirSync(join(stage, f, ".."), { recursive: true });
        cpSync(join(root, f), join(stage, f));
      }
    }
    const args = [
      "scan",
      "--network",
      scan.network,
      "--name",
      scan.name,
      "--solidity",
      stage,
      "--out",
      join(root, SNAPSHOT_PATH),
    ];
    for (const a of scan.addresses) args.push("--address", a);
    for (const t of tls) args.push("--tls", t);
    execFileSync(bin, args, { stdio: "inherit" });
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  return { tls };
}
