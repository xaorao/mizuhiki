/**
 * The rest of recovery.spec.ts's real recovery, once RecoveryVault's 48 hours have passed (ARCHITECTURE 8s, W7.5):
 * the keeper records the release on chain, each contact's app hands its piece over on its own the next time it opens,
 * and the new device saved by recovery.spec.ts rebuilds the phrase and restores the owner's account.
 * Source of truth: the attempt read from the contract on both nodes, the request and answers in the database, and the
 * restored device signing in as the owner. Skipped until a waiting device has been saved and its release time passed.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { readAttempt } from "@mizuhiki/chain";
import { test, expect } from "./fixtures";
import { PSQL } from "./pg";
import { ensureOwner, restoreInBrowser } from "./owner";
import { AFTER_WAIT_STATE, C1, C2, OWNER, PASS } from "./recovery.shared";

const DEV_DB = process.env.DATABASE_URL ?? "postgres://mizuhiki:mizuhiki-local-dev@127.0.0.1:5432/mizuhiki";
const sqlRun = (q: string) => execFileSync(PSQL, [DEV_DB, "-At", "-c", q], { encoding: "utf8" }).trim();

interface Saved {
  attemptId: `0x${string}`;
  reqId: string;
  owner: string;
  releasesAt: number;
}

test("spare key after the contract's wait: released on chain, pieces handed over by the contacts' apps, account restored", async ({
  browser,
  problems,
}, info) => {
  test.skip(info.project.name !== "desktop", "multi-party flow runs once, on desktop");
  test.skip(!existsSync(AFTER_WAIT_STATE), "no recovery is waiting: run recovery.spec.ts first");
  const saved = JSON.parse(readFileSync(AFTER_WAIT_STATE, "utf8")) as Saved;
  test.skip(
    Date.now() / 1000 < saved.releasesAt,
    `RecoveryVault releases it at ${new Date(saved.releasesAt * 1000).toISOString()}`,
  );
  test.setTimeout(900_000);

  // The keeper records the release (it runs every few minutes); wait for the contract, never a clock.
  await expect
    .poll(async () => (await readAttempt(saved.attemptId)).status, { timeout: 600_000, intervals: [15_000] })
    .toBe("released");

  const ctx = await browser.newContext({ storageState: `${AFTER_WAIT_STATE}.browser.json` });
  const n = await ctx.newPage();
  n.on("console", (m) => {
    if (m.type() === "error") problems.push(`[new-device] console.error: ${m.text()}`);
  });
  n.on("pageerror", (e) => problems.push(`[new-device] pageerror: ${e.message}`));
  await n.goto("/recover");
  await expect(n.getByRole("heading", { name: `Recovering @${OWNER}` })).toBeVisible({ timeout: 30_000 });
  await expect(n.getByText("Released on QoreChain")).toBeVisible({ timeout: 30_000 });
  await n.screenshot({ path: info.outputPath("01-released.png"), fullPage: true });

  // Each contact just opens the app: their device sees the release on both nodes and hands its piece over.
  for (const [label, name] of [
    ["e2e-rec-c1", C1],
    ["e2e-rec-c2", C2],
  ] as const) {
    const c = await ensureOwner(label, name);
    const cctx = await browser.newContext();
    const page = await cctx.newPage();
    page.on("pageerror", (e) => problems.push(`[${name}] pageerror: ${e.message}`));
    await restoreInBrowser(page, c.phrase, PASS);
    await page.getByRole("link", { name: "Spare key" }).filter({ visible: true }).first().click();
    await expect(page.getByText(/A recovery you approved was released/)).toBeVisible({ timeout: 120_000 });
    await cctx.close();
  }
  expect(sqlRun(`select count(*) from recovery_answers where request_id = '${saved.reqId}'`)).toBe("2");

  await n.reload();
  await expect(n.getByText("Ready", { exact: true })).toBeVisible({ timeout: 60_000 });
  await n.getByLabel("New passphrase for this device").fill(PASS);
  await n.getByRole("button", { name: "Restore my account here" }).click();
  await n.waitForURL("**/app/spare-key", { timeout: 60_000 });
  expect(sqlRun(`select status from recovery_requests where id = '${saved.reqId}'`)).toBe("done");
  // The restored device signs in as the owner: its own session reads the owner's spare key.
  await expect(n.getByRole("heading", { name: "Your spare key is ready" })).toBeVisible({ timeout: 30_000 });
  await n.screenshot({ path: info.outputPath("02-restored.png"), fullPage: true });
  await ctx.close();
  rmSync(AFTER_WAIT_STATE);
  rmSync(`${AFTER_WAIT_STATE}.browser.json`);
});
