/**
 * 5.13 Spare key and recovery on testnet: the owner, two recovery contacts,
 * a new device, a stranger's device and an offline reader, each in its own
 * browser context.
 * Source of truth: the sheet read back with pdftotext; the pieces fetched from
 * the API and opened outside the browser with each contact's key, then
 * combined into the owner's phrase; request states from the API and the
 * database; the restored device's account checked against the owner's address.
 * RecoveryVault (ARCHITECTURE 8s, W7.5) on testnet: the contacts recorded when the pieces are sealed, the stranger's
 * attempt vetoed by the owner, the new device's attempt approved by both contacts and held for its 48 hours, all read
 * from the contract. Nothing moves the contract's clock, so the release and the restore after it are a second spec,
 * recovery.after-wait.spec.ts, run once the 48 hours have passed: this one saves the new device's browser for it.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { evmAddressOf, readAttempt, recoverySetupMatches } from "@mizuhiki/chain";
import type { Browser, BrowserContext, Page } from "@playwright/test";
import { Purpose, combinePhrase, deriveAccount, newPhrase, openItem } from "@mizuhiki/core";
import { test, expect } from "./fixtures";
import { PSQL } from "./pg";
import { API, apiToken, ensureOwner, restoreInBrowser } from "./owner";
import { AFTER_WAIT_STATE, C1, C2, OWNER, PASS } from "./recovery.shared";

const DEV_DB = process.env.DATABASE_URL ?? "postgres://mizuhiki:mizuhiki-local-dev@127.0.0.1:5432/mizuhiki";
const sqlRun = (q: string) => execFileSync(PSQL, [DEV_DB, "-At", "-c", q], { encoding: "utf8" }).trim();

async function call<T>(path: string, init: { method?: string; body?: unknown; token?: string } = {}): Promise<T> {
  const r = await fetch(`${API}${path}`, {
    method: init.method ?? "GET",
    headers: {
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
    },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
  });
  if (!r.ok) throw new Error(`${path} ${r.status} ${await r.text()}`);
  return (await r.json()) as T;
}
const bytes = async (h: string) => new Uint8Array(await (await fetch(`${API}/blobs/${h}`)).arrayBuffer());

async function party(
  browser: Browser,
  problems: string[],
  tag: string,
  viewport = { width: 1440, height: 900 },
): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({ viewport, acceptDownloads: true });
  const page = await ctx.newPage();
  page.on("console", (m) => {
    if (m.type() === "error") problems.push(`[${tag}] console.error: ${m.text()}`);
  });
  page.on("pageerror", (e) => problems.push(`[${tag}] pageerror: ${e.message}`));
  page.on("requestfailed", (r) => {
    const f = r.failure()?.errorText ?? "";
    if (!f.includes("ERR_ABORTED")) problems.push(`[${tag}] requestfailed: ${r.url()} ${f}`);
  });
  return { ctx, page };
}
const nav = (page: Page, label: string) =>
  page.getByRole("link", { name: label }).filter({ visible: true }).first().click();
const wordsIn = async (page: Page, list: string) => {
  const l = page.getByRole("list", { name: list });
  await expect(l.getByRole("listitem")).toHaveCount(6, { timeout: 30_000 });
  return (await l.getByRole("listitem").allInnerTexts()).join(" ");
};

interface Mine {
  settings: { version: number; threshold: number };
  contacts: { contact: string; status: string; piece: string | null; pieceVersion: number | null }[];
  requests: { id: string; status: string; test: boolean; attemptId: string | null; approvals: number | null }[];
}

/**
 * A contact's browser answers the open request from the given owner, after comparing words: a test run's piece goes at
 * once; a real recovery is approved on QoreChain, and the piece waits for the contract's release.
 */
async function help(page: Page, expectWords: string, how: "send" | "approve" = "send", shot?: string) {
  await page.reload();
  await page.getByLabel("Device passphrase").fill(PASS);
  await page.getByRole("button", { name: "Unlock" }).click();
  await page.getByRole("tab", { name: /People you help/ }).click();
  await page.getByRole("button", { name: `Help @${OWNER}` }).click();
  const sheet = page.getByRole("dialog", { name: `Help @${OWNER}` });
  expect(await wordsIn(page, "Words on their new device")).toBe(expectWords);
  if (how === "send") {
    await sheet.getByRole("button", { name: "They match, send my piece" }).click();
    await expect(page.getByText(`Your piece is sealed to @${OWNER}'s new device.`)).toBeVisible({ timeout: 60_000 });
    return;
  }
  await expect(sheet.getByText(/Your approval is recorded on QoreChain/)).toBeVisible();
  await sheet.getByRole("button", { name: "They match, approve" }).click();
  await expect(page.getByText(/Your approval is on QoreChain/)).toBeVisible({ timeout: 120_000 });
  // The request now shows the approval, and no button to approve again.
  await expect(page.getByText("You approved · piece goes after the wait")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("button", { name: `Help @${OWNER}` })).toHaveCount(0);
  if (shot) await page.screenshot({ path: shot, fullPage: true });
}

test("spare key: sheet with re-auth, contacts with safety words, pieces, test run, real recovery on a new device after the wait, a stranger's recovery cancelled, offline reader", async ({
  browser,
  problems,
}, info) => {
  test.skip(info.project.name !== "desktop", "multi-party flow runs once, on desktop");
  test.setTimeout(1_200_000);
  const owner = await ensureOwner("e2e-rec-owner", OWNER);
  const c1 = await ensureOwner("e2e-rec-c1", C1);
  const c2 = await ensureOwner("e2e-rec-c2", C2);
  const ownerToken = await apiToken(owner);
  // Start clean: no contacts, no open requests, no offline reader.
  const before = await call<Mine>("/owner/recovery", { token: ownerToken });
  // Removing someone is the owner's signed decision (a contact set); the harness resets the rows directly instead,
  // and each run's browser starts with no remembered set.
  if (before.contacts.some((c) => c.status !== "removed"))
    sqlRun(
      `update recovery_contacts set status = 'removed', piece = null, piece_version = null where owner = '${owner.address}'`,
    );
  sqlRun(`update recovery_settings set contact_set = null where owner = '${owner.address}'`);
  for (const r of before.requests)
    if (["open", "waiting", "ready"].includes(r.status))
      await call(`/owner/recovery/requests/${r.id}/cancel`, { method: "POST", body: {}, token: ownerToken });
  await call("/owner/recovery/offline", { method: "PUT", body: { key: null }, token: ownerToken });
  sqlRun(`update recovery_settings set sheet_saved_at = null, tested_at = null where owner = '${owner.address}'`);
  // The stranger's and the new device's browsers each open an attempt through the relay with no session, which counts
  // against this network's small daily allowance of such calls; earlier runs from this machine must not use it up.
  // The harness clears only those counters, as it resets the rows above.
  sqlRun(`delete from relay_log where account like 'anon:%' and created_at > now() - interval '1 day'`);

  // ---- owner: the page, the sheet behind a passphrase check
  const { page: o } = await party(browser, problems, "owner");
  await restoreInBrowser(o, owner.phrase);
  await nav(o, "Spare key");
  await o.waitForURL("**/app/spare-key");
  await expect(o.getByRole("heading", { name: "0 of 3 done" })).toBeVisible({ timeout: 30_000 });
  await o.screenshot({ path: info.outputPath("01-empty.png"), fullPage: true });
  await o.getByRole("button", { name: "Download the sheet" }).click();
  const confirm = o.getByRole("dialog", { name: "Confirm it is you" });
  await confirm.getByLabel("Device passphrase").fill("not my passphrase");
  await confirm.getByRole("button", { name: "Make the sheet" }).click();
  await expect(confirm.getByText("That passphrase is not right. Nothing was shown.")).toBeVisible({ timeout: 30_000 });
  await confirm.getByLabel("Device passphrase").fill(PASS);
  const dl = o.waitForEvent("download");
  await confirm.getByRole("button", { name: "Make the sheet" }).click();
  const file = await (await dl).path();
  const text = execFileSync("pdftotext", [file, "-"], { encoding: "utf8" });
  expect(text).toContain(`For @${OWNER}`);
  for (const w of owner.phrase.split(" ").slice(0, 3)) expect(text).toContain(w);
  await expect(o.getByRole("heading", { name: "1 of 3 done" })).toBeVisible({ timeout: 30_000 });

  // ---- owner adds two contacts (wrong input first)
  await o.getByRole("button", { name: "Add a contact" }).click();
  let add = o.getByRole("dialog", { name: "Add a recovery contact" });
  await add.getByLabel("Their @name or address").fill(`@${OWNER}`);
  await add.getByRole("button", { name: "Send invite" }).click();
  await expect(add.getByText(/A recovery contact is someone else/)).toBeVisible({ timeout: 30_000 });
  await add.getByLabel("Their @name or address").fill(`@${C1}`);
  await add.getByLabel("A note for them (optional)").fill("If I ever lose my phone, I may call you.");
  await add.getByRole("button", { name: "Send invite" }).click();
  await expect(o.getByText(`Invited @${C1}.`, { exact: false })).toBeVisible({ timeout: 60_000 });
  await o.getByRole("button", { name: "Add a contact" }).click();
  add = o.getByRole("dialog", { name: "Add a recovery contact" });
  await add.getByLabel("Their @name or address").fill(`@${C2}`);
  await add.getByRole("button", { name: "Send invite" }).click();
  await expect(o.getByText(`Invited @${C2}.`, { exact: false })).toBeVisible({ timeout: 60_000 });

  // ---- contacts accept and read their safety words
  const contactPages: Page[] = [];
  const contactWords: string[] = [];
  for (const [c, name] of [
    [c1, C1],
    [c2, C2],
  ] as const) {
    const { page } = await party(browser, problems, name);
    await restoreInBrowser(page, c.phrase);
    await nav(page, "Spare key");
    await page.getByRole("tab", { name: /People you help/ }).click();
    await expect(
      page
        .getByText("If I ever lose my phone, I may call you.")
        .or(page.getByText("Asks you to hold a piece of their spare key.")),
    ).toBeVisible({ timeout: 30_000 });
    await page.getByRole("button", { name: "Accept" }).click();
    contactWords.push(await wordsIn(page, "Your safety words"));
    contactPages.push(page);
  }
  await contactPages[0]?.screenshot({ path: info.outputPath("02-contact-accepted.png"), fullPage: true });

  // ---- owner compares words and confirms each, then seals the pieces
  for (const [i, name] of [C1, C2].entries()) {
    await expect(o.getByRole("button", { name: "Check words" }).first()).toBeVisible({ timeout: 60_000 });
    const row = o.getByRole("listitem").filter({ hasText: `@${name}` });
    await row.getByRole("button", { name: "Check words" }).click();
    expect(await wordsIn(o, "Safety words")).toBe(contactWords[i]);
    await o
      .getByRole("dialog", { name: `Check it is really @${name}` })
      .getByRole("button", { name: "They match, confirm" })
      .click();
    await expect(o.getByText(`@${name} is confirmed.`)).toBeVisible({ timeout: 30_000 });
  }
  await expect(o.getByText("2 contacts are ready.")).toBeVisible();
  await o.screenshot({ path: info.outputPath("03-ready-to-seal.png"), fullPage: true });
  // First, Mizuhiki's server lies about a contact: the invite it returns is not the one the owner signed. The owner's
  // device checks every contact's signed invite and acceptance before sealing a piece of the phrase, and refuses.
  const mineUrl = /\/owner\/recovery$/;
  await o.route(mineUrl, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const res = await route.fetch();
    const body = (await res.json()) as { contacts: { contact: string; invite: { body: { contact: string } } }[] };
    const first = body.contacts.find((c) => c.contact === c1.address);
    if (first) first.invite.body.contact = deriveAccount(newPhrase(24)).address.bech32;
    await route.fulfill({ response: res, json: body });
  });
  const unlockAgain = async () => {
    await o.reload();
    await o.getByLabel("Device passphrase").fill("lantern river maple tea");
    await o.getByRole("button", { name: "Unlock" }).click();
    await expect(o.getByText("2 contacts are ready.")).toBeVisible({ timeout: 60_000 });
  };
  await unlockAgain();
  await o.getByRole("button", { name: "Seal the pieces" }).click();
  await expect(
    o.getByText(/The contact list from Mizuhiki's server does not match what you and your contacts signed/),
  ).toBeVisible({ timeout: 120_000 });
  await o.screenshot({ path: info.outputPath("03b-contacts-refused.png"), fullPage: true });
  const untouched = await call<Mine>("/owner/recovery", { token: ownerToken });
  expect(untouched.contacts.some((c) => c.piece)).toBe(false); // no piece was sealed or stored
  await o.unroute(mineUrl);
  await unlockAgain();
  await o.getByRole("button", { name: "Seal the pieces" }).click();
  await expect(o.getByText("Pieces sealed. Any 2 of 2 contacts can help you.")).toBeVisible({ timeout: 120_000 });
  await expect(o.getByRole("heading", { name: "2 of 3 done" })).toBeVisible();
  // Source of truth: one piece each, opened only with that contact's key; together they are the phrase.
  const mine = await call<Mine>("/owner/recovery", { token: ownerToken });
  const held = mine.contacts.filter((c) => c.piece && c.pieceVersion === mine.settings.version);
  expect(held.map((c) => c.contact).sort()).toEqual([c1.address, c2.address].sort());
  const parts = [];
  for (const c of [c1, c2]) {
    const h = held.find((x) => x.contact === c.address)?.piece ?? "";
    parts.push(
      openItem({
        purpose: Purpose.recoveryShare(String(mine.settings.version)),
        envelope: await bytes(h),
        keys: c.seal,
        context: c.address,
      }),
    );
  }
  expect(await combinePhrase(parts, 2)).toBe(owner.phrase);
  // The same two contacts and threshold are on RecoveryVault (read on both nodes), under the same version.
  expect(
    await recoverySetupMatches(
      evmAddressOf(owner.address),
      [c1, c2].map((c) => evmAddressOf(c.address)),
      2,
    ),
  ).toEqual({ matches: true, version: mine.settings.version });

  // ---- test run: both contacts answer, no wait, passed
  await o.getByRole("button", { name: "Start a test" }).click();
  const testWords = await wordsIn(o, "Test words");
  for (const page of contactPages) await help(page, testWords);
  await expect(o.getByText("Recovery works. Your contacts' pieces rebuild your phrase.")).toBeVisible({
    timeout: 60_000,
  });
  await expect(o.getByRole("heading", { name: "Your spare key is ready" })).toBeVisible({ timeout: 30_000 });
  await o.screenshot({ path: info.outputPath("04-ready.png"), fullPage: true });
  // A passed test stays passed (it is not re-checked after the server marks it done).
  await o.waitForTimeout(6_000);
  await expect(o.getByText("Passed", { exact: true })).toBeVisible();

  // ---- a stranger starts a recovery; the owner sees the alarm everywhere and cancels it
  const { page: x } = await party(browser, problems, "stranger");
  await x.goto("/recover");
  await x.getByLabel("Your @name or address").fill(`@${OWNER}`);
  await x.getByRole("button", { name: "Start recovery" }).click();
  await expect(x.getByRole("heading", { name: `Recovering @${OWNER}` })).toBeVisible({ timeout: 30_000 });
  await nav(o, "Inbox");
  await o.waitForURL("**/app/inbox");
  await expect(
    o.getByRole("alert").filter({ hasText: "Someone is recovering your account on another device." }),
  ).toBeVisible({ timeout: 60_000 });
  await o.screenshot({ path: info.outputPath("05-alarm-bar.png") });
  // The stranger's browser opened an attempt on RecoveryVault through the relay, with no account and no session.
  const strangers = (await call<Mine>("/owner/recovery", { token: ownerToken })).requests.filter(
    (r) => !r.test && r.status === "open",
  );
  expect(strangers).toHaveLength(1);
  const strangerAttempt = strangers[0]?.attemptId as `0x${string}`;
  expect(strangerAttempt).toMatch(/^0x[0-9a-f]{64}$/);
  expect((await readAttempt(strangerAttempt)).status).toBe("open");
  await o.getByRole("link", { name: "Review and cancel" }).click();
  await o.getByRole("button", { name: "It wasn’t me, cancel it" }).click();
  await expect(o.getByText("Cancelled. Nothing is released to that device.")).toBeVisible({ timeout: 120_000 });
  // Source of truth: the owner's veto is on the contract, so no approvals can ever release it.
  expect((await readAttempt(strangerAttempt)).status).toBe("vetoed");
  await x.reload();
  await expect(x.getByText("This recovery was cancelled")).toBeVisible({ timeout: 30_000 });

  // ---- the owner on a new device: request, both contacts answer, 48-hour wait, then restore
  const { page: n } = await party(browser, problems, "new-device");
  await n.goto("/recover");
  await n.getByLabel("Your @name or address").fill("@nobody-here-zz9");
  await n.getByRole("button", { name: "Start recovery" }).click();
  await expect(n.getByText(/has no recovery contacts set up/)).toBeVisible({ timeout: 30_000 });
  // That refusal is a deliberate 404; the browser logs it as a failed load.
  problems.splice(
    0,
    problems.length,
    ...problems.filter((pr) => !(pr.startsWith("[new-device]") && pr.includes("404"))),
  );
  await n.getByLabel("Your @name or address").fill(`@${OWNER}`);
  await n.getByRole("button", { name: "Start recovery" }).click();
  const newWords = await wordsIn(n, "Words for your contacts");
  await n.screenshot({ path: info.outputPath("06-new-device.png"), fullPage: true });
  for (const [i, page] of contactPages.entries())
    await help(page, newWords, "approve", info.outputPath(`06b-contact-${i + 1}-approved.png`));
  const mid = (await call<Mine>("/owner/recovery", { token: ownerToken })).requests.find(
    (r) => !r.test && r.status === "waiting",
  );
  const attemptId = mid?.attemptId as `0x${string}`;
  const onChain = await readAttempt(attemptId);
  expect(onChain).toMatchObject({
    status: "waiting",
    approvals: 2,
    version: (await call<Mine>("/owner/recovery", { token: ownerToken })).settings.version,
  });
  expect(onChain.releasesAt - onChain.waitFrom).toBe(48n * 3600n);
  await n.reload();
  await expect(n.getByText("Waiting 48 hours")).toBeVisible({ timeout: 30_000 });
  await expect(n.getByText(/to go$/)).toBeVisible();
  await expect(n.getByText(/the contract, not Mizuhiki, keeps this wait/)).toBeVisible();
  await n.screenshot({ path: info.outputPath("07-waiting.png"), fullPage: true });
  // Nothing is released before the contract's release: the request holds no pieces, whatever the server is asked.
  const reqId = sqlRun(
    `select id from recovery_requests where owner = '${owner.address}' and attempt_id = '${attemptId.toLowerCase()}'`,
  );
  expect(reqId).toMatch(/^rq_/);
  expect(sqlRun(`select count(*) from recovery_answers where request_id = '${reqId}'`)).toBe("0");
  // The new device's browser (its one-time key lives only there) is kept for the release, 48 hours on.
  mkdirSync(dirname(AFTER_WAIT_STATE), { recursive: true });
  await n.context().storageState({ path: `${AFTER_WAIT_STATE}.browser.json`, indexedDB: true });
  writeFileSync(
    AFTER_WAIT_STATE,
    JSON.stringify({ attemptId, reqId, owner: owner.address, releasesAt: Number(onChain.releasesAt) }, null, 2),
  );

  // ---- offline reader: make it, save the sheet, a visitor's message is sealed to it, read it elsewhere
  await o.goto("/app/spare-key");
  await o.getByLabel("Device passphrase").fill(PASS);
  await o.getByRole("button", { name: "Unlock" }).click();
  await o.getByRole("button", { name: "Make an offline reader" }).click();
  await expect(o.getByRole("list", { name: "Offline reader words" }).getByRole("listitem")).toHaveCount(24, {
    timeout: 60_000,
  });
  const offlineWords = (
    await o.getByRole("list", { name: "Offline reader words" }).getByRole("listitem").allInnerTexts()
  ).join(" ");
  expect(offlineWords.split(" ")).toHaveLength(24);
  const dl2 = o.waitForEvent("download");
  await o.getByRole("button", { name: "Save the offline reader sheet" }).click();
  const offlineText = execFileSync("pdftotext", [await (await dl2).path(), "-"], { encoding: "utf8" });
  expect(offlineText).toContain("Offline reader sheet");
  expect(offlineText).toContain(offlineWords.split(" ")[0] ?? "");
  await expect(o.getByText("Offline reader sheet saved.")).toBeVisible({ timeout: 30_000 });
  const msg = `Lease renewal signed ${Date.now()}`;
  const { page: v } = await party(browser, problems, "visitor");
  await v.goto(`/@${OWNER}/message`);
  const sheet = v.getByRole("dialog", { name: /something private/ });
  await sheet.getByLabel("Message").fill(msg);
  await sheet.getByRole("button", { name: "Next" }).click();
  await sheet.getByRole("button", { name: "Seal and send" }).click();
  await expect(v.getByRole("dialog", { name: /^Sealed for/ })).toBeVisible({ timeout: 120_000 });
  const { page: r } = await party(browser, problems, "offline-reader");
  await r.goto("/recover/offline");
  await r.getByLabel("Their @name or address").fill(`@${OWNER}`);
  await r.getByLabel("Offline reader key (24 words)").fill(owner.phrase);
  await r.getByRole("button", { name: "Open what it can read" }).click();
  await expect(r.getByText(/do not open this account's offline reader/)).toBeVisible({ timeout: 30_000 });
  problems.splice(
    0,
    problems.length,
    ...problems.filter((pr) => !(pr.startsWith("[offline-reader]") && pr.includes("403"))),
  );
  await r.getByLabel("Offline reader key (24 words)").fill(offlineWords);
  await r.getByRole("button", { name: "Open what it can read" }).click();
  await r.getByRole("button", { name: new RegExp(msg) }).click();
  await expect(r.getByRole("dialog", { name: "Message" }).getByText(msg)).toBeVisible();
  await r.screenshot({ path: info.outputPath("09-offline-reader.png"), fullPage: true });
});

test("spare key on a phone: page, contacts and the recovery screens fit", async ({ page }, info) => {
  test.skip(info.project.name !== "phone", "phone layout");
  test.setTimeout(240_000);
  const owner = await ensureOwner("e2e-rec-owner", OWNER);
  await restoreInBrowser(page, owner.phrase);
  await page.goto("/app/spare-key");
  await page.getByLabel("Device passphrase").fill(PASS);
  await page.getByRole("button", { name: "Unlock" }).click();
  await expect(page.getByRole("heading", { name: "Spare key", level: 1 })).toBeVisible();
  const fits = async () =>
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
    ).toBeLessThanOrEqual(0);
  await fits();
  await page.screenshot({ path: info.outputPath("phone-spare-key.png"), fullPage: true });
  await page.getByRole("tab", { name: /People you help/ }).click();
  await fits();
  for (const path of ["/recover", "/recover/offline"]) {
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await fits();
    await page.screenshot({ path: info.outputPath(`phone${path.replace(/\//g, "-")}.png`), fullPage: true });
  }
});
