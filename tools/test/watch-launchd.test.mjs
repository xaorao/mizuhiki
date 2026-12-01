import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INTERVAL_SECONDS, LABEL, renderPlist, stableNode } from "../watch/launchd.mjs";

const args = {
  node: "/opt/node/bin/node",
  tsx: "/repo/node_modules/tsx/dist/cli.mjs",
  workdir: "/repo/tests/testnet",
  logDir: "/home/u/Library/Logs/mizuhiki-watch",
};

describe("the launchd job for the live watcher", () => {
  const plist = renderPlist(args);

  it("runs the watcher in auto mode, from the testnet package, with absolute paths", () => {
    expect(plist).toContain(`<string>${LABEL}</string>`);
    const argv = [
      ...plist
        .split("<key>ProgramArguments</key>")[1]
        .split("</array>")[0]
        .matchAll(/<string>(.*?)<\/string>/g),
    ];
    expect(argv.map((m) => m[1])).toEqual([args.node, args.tsx, "src/watch.ts", "--mode", "auto"]);
    expect(plist).toContain(`<key>WorkingDirectory</key>\n  <string>${args.workdir}</string>`);
    expect(plist).toContain("<key>RunAtLoad</key>\n  <true/>");
  });

  it("repeats on the interval and logs beside the watcher's own log", () => {
    expect(plist).toContain(`<key>StartInterval</key>\n  <integer>${String(INTERVAL_SECONDS)}</integer>`);
    expect(INTERVAL_SECONDS).toBe(600);
    expect(plist).toContain(`${args.logDir}/launchd.out.log`);
    expect(plist).toContain(`${args.logDir}/launchd.err.log`);
  });

  it("holds no secret and no variable of the user's: only a PATH holding node's folder", () => {
    expect(plist).toContain("<string>/opt/node/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>");
    expect(plist).not.toMatch(/PHRASE|MNEMONIC|SECRET|PASSWORD|HOOK/i);
  });

  it("escapes what XML reads as markup in a path", () => {
    const odd = renderPlist({ ...args, workdir: "/Volumes/A & B <x>/tests/testnet" });
    expect(odd).toContain("<string>/Volumes/A &amp; B &lt;x&gt;/tests/testnet</string>");
  });

  it.skipIf(process.platform !== "darwin")("is a property list macOS accepts, even with an awkward path", () => {
    for (const p of [plist, renderPlist({ ...args, workdir: "/Volumes/A & B <x>/tests/testnet" })]) {
      const r = spawnSync("plutil", ["-lint", "-"], { input: p, encoding: "utf8" });
      expect(r.status, r.stdout + r.stderr).toBe(0);
    }
  });
});

describe("stableNode", () => {
  const dir = mkdtempSync(join(tmpdir(), "mzk-node-"));
  const real = join(dir, "Cellar-1.2.3-node");
  const other = join(dir, "other-node");
  writeFileSync(real, "");
  writeFileSync(other, "");
  const link = join(dir, "node-link");
  symlinkSync(real, link);

  it("uses a stable link when it is the same binary", () => {
    expect(stableNode(real, [join(dir, "missing"), link])).toBe(link);
  });
  it("keeps the real path when no link points at it, or the link is another binary", () => {
    expect(stableNode(real, [join(dir, "missing")])).toBe(real);
    expect(stableNode(other, [link])).toBe(other);
  });
});
