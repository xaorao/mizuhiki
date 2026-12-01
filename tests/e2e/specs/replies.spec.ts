/**
 * W2.1 replies to anonymous senders (ARCHITECTURE 8n), with two separate browser contexts: a visitor with no account and
 * the page's owner. The visitor writes, gets a private status link, and later reads the owner's sealed reply there; the
 * owner answers from the inbox. Source of truth: the API's status, the database (it holds only a hash of the id) and
 * every request the visitor's browser made (none carries the link's key).
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { BrowserContext } from "@playwright/test";
import { Purpose, fromUtf8, openItem, replyKeys, parseStatusFragment } from "@mizuhiki/core";
import { test, expect } from "./fixtures";
import { PSQL } from "./pg";
import { API, ensureOwner, gotoUnlocked, restoreInBrowser } from "./owner";

const OWNER = "mzk-e2e-editor";
const DB = process.env.DATABASE_URL ?? "postgres://mizuhiki:mizuhiki-local-dev@127.0.0.1:5432/mizuhiki";

const sql = (q: string): string => execFileSync(PSQL, [DB, "-At", "-c", q]).toString().trim();

/** Console, page-error and failed-request listeners for a context made by hand (the fixture only covers the default one). */
function watch(ctx: BrowserContext, problems: string[], forgive?: RegExp): void {
  ctx.on("page", (p) => {
    p.on("console", (m) => {
      if (m.type() !== "error") return;
      if (forgive && /^Failed to load resource/.test(m.text()) && forgive.test(m.location().url)) return;
      problems.push(`console.error: ${m.text()}`);
    });
    p.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
    p.on("requestfailed", (r) => {
      const f = r.failure()?.errorText ?? "";
      if (!f.includes("ERR_ABORTED") && !(forgive && forgive.test(r.url())))
        problems.push(`requestfailed: ${r.url()} ${f}`);
    });
  });
}

/** Every request a context makes: url, body and headers, to prove what did and did not leave the browser. */
function record(ctx: BrowserContext): { url: string; post: string | null; headers: string }[] {
  const seen: { url: string; post: string | null; headers: string }[] = [];
  ctx.on("request", (r) => seen.push({ url: r.url(), post: r.postData(), headers: JSON.stringify(r.headers()) }));
  return seen;
}

async function statusOf(id: string): Promise<Record<string, unknown> & { status: number }> {
  const r = await fetch(`${API}/status/${id}`);
  return { status: r.status, ...((await r.json()) as Record<string, unknown>) };
}

/**
 * The names table is the indexer's mirror of the registry, and this stack runs without the indexer: seed the owner's
 * row the way the API's own integration tests do. The browser still asks QoreChain (both nodes) whether the account
 * holds the name before showing it.
 */
function seedName(name: string, address: string, evm: string): void {
  sql(
    `insert into names (name, name_hash, address, evm, "primary", claimed_tx, claimed_block) values ('${name}', 'test:${name}', '${address}', '${evm}', true, 'x', 1) on conflict do nothing`,
  );
}

const idOf = (link: string): string => new URL(link).pathname.split("/").pop() ?? "";

test.describe("replies to an anonymous sender", () => {
  test("write, private link, reply from the inbox, read it on the link", async ({ browser }, info) => {
    test.setTimeout(540_000);
    const owner = await ensureOwner("e2e-editor", OWNER);
    seedName(OWNER, owner.address, owner.evm);
    const problems: string[] = [];
    const text = `Is the Kyoto studio free in March? ${Date.now()} ${info.project.name}`;
    const replyText = `Yes, the 12th to the 16th. I will hold it for you. ${Date.now()}`;
    const phone = info.project.name === "phone";

    // ---- the visitor: no account, their own browser context
    const vctx = await browser.newContext({
      ...(phone ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } : {}),
      acceptDownloads: true,
      permissions: ["clipboard-read", "clipboard-write"],
    });
    watch(vctx, problems);
    const sent = record(vctx);
    const v = await vctx.newPage();
    await v.goto(`/@${OWNER}/message`);
    const sheet = v.getByRole("dialog", { name: "Send Kinari something private" });
    await sheet.getByLabel("Message").fill(text);
    await sheet.getByRole("button", { name: "Next" }).click();
    await expect(sheet.getByText("How should Kinari see you?")).toBeVisible();
    // Anonymous is the default, and with it comes the choice of a private reply link, on.
    await expect(sheet.getByRole("radio", { name: /Anonymous/ })).toHaveAttribute("aria-checked", "true");
    const toggle = sheet.getByRole("switch", { name: /Let Kinari reply to me/ });
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    await v.screenshot({ path: info.outputPath("visitor-who.png") });
    await sheet.getByRole("button", { name: "Seal and send" }).click();
    const done = v.getByRole("dialog", { name: "Sealed for Kinari" });
    await expect(done.getByText("Stored for Kinari, sealed.")).toBeVisible({ timeout: 120_000 });
    const card = done.getByRole("region", { name: "Your private status link" });
    await expect(card).toBeVisible();
    const link = (await card.getByTestId("status-link").innerText()).trim();
    const frag = parseStatusFragment(new URL(link).hash);
    expect(frag?.owner).toBe(owner.address);
    const seedB64 = new URL(link).hash.match(/k=([A-Za-z0-9_-]{43})/)?.[1] ?? "";
    const id = idOf(link);
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    await card.scrollIntoViewIfNeeded();
    await v.screenshot({ path: info.outputPath("visitor-receipt.png") });

    // Closing before the link is copied or saved says what would be lost, once.
    await done.getByRole("button", { name: "Done" }).click();
    await expect(card.getByRole("alert")).toContainText("You have not copied or saved this link yet");
    // The warning is brought into view: Done sits below the card, and a warning out of sight is not a warning.
    await expect(card.getByRole("alert")).toBeInViewport();
    await v.screenshot({ path: info.outputPath("visitor-receipt-warning.png") });
    // Copy puts exactly the link on the clipboard; Save downloads it in a text file.
    await card.getByRole("button", { name: "Copy link" }).click();
    expect(await v.evaluate(() => navigator.clipboard.readText())).toBe(link);
    const [dl] = await Promise.all([v.waitForEvent("download"), card.getByRole("button", { name: "Save" }).click()]);
    expect(dl.suggestedFilename()).toBe("mizuhiki-status-link.txt");
    const saved = await readFile(await dl.path(), "utf8");
    expect(saved).toContain(link);
    expect(saved).toContain("Anyone who has it can read the reply");

    // Source of truth: the server has a status for this id, keyed by its hash; it holds neither the id nor the key.
    const delivered = await statusOf(id);
    expect(delivered.status).toBe(200);
    expect(delivered.owner).toBe(owner.address);
    expect(
      sql(`select count(*) from reply_status where id_hash = '${createHash("sha256").update(id).digest("hex")}'`),
    ).toBe("1");
    expect(sql(`select count(*) from reply_status where id_hash = '${id}'`)).toBe("0");

    // ---- the visitor opens the link in a new tab: delivered, nothing else yet
    const st = await vctx.newPage();
    await st.goto(link);
    await expect(st.getByRole("heading", { name: /Your message to/ })).toBeVisible({ timeout: 60_000 });
    await expect(st.getByText("Delivered", { exact: true })).toBeVisible();
    await expect(st.getByText("Opened: not shown")).toBeVisible();
    await expect(st.getByText("No reply yet")).toBeVisible();
    await st.screenshot({ path: info.outputPath("status-before.png"), fullPage: true });
    await v.close();

    // ---- the owner, in another context, finds the message and answers it
    const octx = await browser.newContext(
      phone ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } : {},
    );
    watch(octx, problems);
    const o = await octx.newPage();
    await restoreInBrowser(o, owner.phrase);
    if (phone)
      await o.getByRole("navigation", { name: "Owner sections" }).last().getByRole("link", { name: "Inbox" }).click();
    else await o.getByRole("link", { name: /Inbox/ }).first().click();
    await o.waitForURL("**/app/inbox");
    const list = o.getByRole("region", { name: "Inbox list" });
    const detail = o.getByRole("region", { name: "Opened item" });
    // Newest first; other specs also drop here, so open sealed rows until this one's text shows.
    await expect(async () => {
      const shown = list.getByRole("button", { name: new RegExp(text.slice(0, 24)) });
      if ((await shown.count()) === 0)
        await list
          .getByRole("button", { name: /Anonymous.*Sealed · tap to open/ })
          .first()
          .click();
      else await shown.first().click();
      await expect(detail.getByText(text)).toBeVisible({ timeout: 10_000 });
    }).toPass({ timeout: 120_000 });
    await expect(detail.getByText(/They left a private link, so you can still answer/)).toBeVisible();
    await o.screenshot({ path: info.outputPath("owner-open.png") });
    await expect(detail.getByText(/there is no way to reply/)).toHaveCount(0);
    await detail.getByRole("button", { name: "Reply sealed" }).click();
    const rs = o.getByRole("dialog", { name: "Reply to the sender" });
    await expect(rs.getByText(/Your reply is sealed to a key only they hold/)).toBeVisible();
    await o.screenshot({ path: info.outputPath("owner-reply.png") });
    // An empty reply is refused before anything is sealed.
    await rs.getByRole("button", { name: "Seal and reply" }).click();
    await expect(rs.getByText(/Write your reply first/)).toBeVisible();
    await rs.getByLabel("Your reply").fill(replyText);
    await rs.getByRole("button", { name: "Seal and reply" }).click();
    const sentDialog = o.getByRole("dialog", { name: "Sealed and sent" });
    await expect(sentDialog).toBeVisible({ timeout: 120_000 });
    await expect(sentDialog.getByText("Sealed for the sender and you.")).toBeVisible();
    await sentDialog.getByRole("button", { name: "Done" }).click();
    await expect(detail.getByText(replyText)).toBeVisible({ timeout: 30_000 });
    await expect(detail.getByText(/You replied/)).toBeVisible();
    await o.screenshot({ path: info.outputPath("owner-replied.png") });

    // Source of truth: one reply on the status, sealed; the link's key opens it, the owner's own key opens their copy.
    const after = (await statusOf(id)) as unknown as { replies: { hash: string }[] };
    expect(after.replies).toHaveLength(1);
    const bytes = new Uint8Array(await (await fetch(`${API}/blobs/${after.replies[0]?.hash ?? ""}`)).arrayBuffer());
    expect(Buffer.from(bytes).includes(Buffer.from(replyText))).toBe(false);
    const seed = frag?.seed ?? new Uint8Array();
    const plain = JSON.parse(
      fromUtf8(openItem({ purpose: Purpose.reply(id), envelope: bytes, keys: replyKeys(seed) })),
    ) as {
      text: string;
      from: string;
    };
    expect(plain).toMatchObject({ text: replyText, from: owner.address });
    expect(JSON.parse(fromUtf8(openItem({ purpose: Purpose.reply(id), envelope: bytes, keys: owner.seal }))).text).toBe(
      replyText,
    );
    // While the owner keeps "opened" private nothing is recorded, so turning it on later reveals nothing from before.
    expect(
      sql(
        `select (opened_at is not null) from reply_status where id_hash = '${createHash("sha256").update(id).digest("hex")}'`,
      ),
    ).toBe("f");
    expect((await statusOf(id)).openedShared).toBe(false);
    expect("opened" in (await statusOf(id))).toBe(false);

    // ---- the visitor's status page, still open, picks the reply up on its own and verifies the owner
    await expect(st.getByText(replyText)).toBeVisible({ timeout: 90_000 });
    await expect(st.getByText("Verified", { exact: true })).toBeVisible({ timeout: 90_000 });
    await expect(st.getByText("Replied", { exact: true })).toBeVisible();
    // The page's owner is named only once QoreChain says the account holds that name.
    await expect(st.getByRole("heading", { name: `Your message to @${OWNER}` })).toBeVisible({ timeout: 60_000 });
    await expect(st.getByText("Opened: not shown")).toBeVisible();
    await st.screenshot({ path: info.outputPath("status-replied.png"), fullPage: true });

    // ---- the owner allows "opened" in Settings; the visitor then sees it
    await gotoUnlocked(o, "/app/settings");
    const sw = o.getByRole("switch", { name: /Show when I open their message/ });
    await expect(sw).toHaveAttribute("aria-checked", "false");
    await sw.click();
    await expect(sw).toHaveAttribute("aria-checked", "true");
    await expect(o.getByText("Senders will see when you open their message.")).toBeVisible();
    await o.screenshot({ path: info.outputPath("owner-settings.png") });
    try {
      // Turning it on reveals nothing from before: the message was opened while it was off.
      expect(await statusOf(id)).toMatchObject({ openedShared: true, opened: false });
      // Opening the message again, now that it is allowed, is recorded (even though it was read already). It is opened
      // by its link, which works the same on a phone, where the list is hidden while an item is open.
      const itemHash = sql(
        `select envelope from reply_status where id_hash = '${createHash("sha256").update(id).digest("hex")}'`,
      );
      await o.goto(`/app/inbox?item=${itemHash}`);
      await expect(o.getByRole("heading", { name: "Welcome back" })).toBeVisible();
      await o.getByLabel("Device passphrase").fill("lantern river maple tea");
      await o.getByRole("button", { name: "Unlock" }).click();
      await expect(detail.getByText(text)).toBeVisible({ timeout: 60_000 });
      await expect.poll(async () => (await statusOf(id)).opened).toBe(true);
      await gotoUnlocked(o, "/app/settings");
      expect(await statusOf(id)).toMatchObject({ openedShared: true, opened: true });
      await st.reload();
      await expect(st.getByText("Opened", { exact: true })).toBeVisible({ timeout: 60_000 });
      await expect(st.getByText(/opened it/)).toBeVisible();
      await expect(st.getByRole("heading", { name: `Your message to @${OWNER}` })).toBeVisible({ timeout: 60_000 });
      await st.screenshot({ path: info.outputPath("status-opened.png"), fullPage: true });
    } finally {
      // Back to the default, for every other test on this account.
      await sw.click();
      await expect(sw).toHaveAttribute("aria-checked", "false");
      // The switch moves at once and the save follows: wait for the server to have it.
      await expect(o.getByText("Senders will not see when you open.")).toBeVisible();
      await expect.poll(async () => (await statusOf(id)).openedShared).toBe(false);
    }

    // ---- what left the visitor's browser: the id, never the link's key
    expect(sent.length).toBeGreaterThan(5);
    const everything = JSON.stringify(sent);
    expect(everything).not.toContain(seedB64);
    expect(everything).not.toContain("#k=");
    expect(sent.some((r) => r.url.includes(`/status/${id}`))).toBe(true);
    expect(sent.filter((r) => r.url.includes("/status/")).every((r) => !r.url.includes("#"))).toBe(true);
    // The owner's token is not the visitor's: the visitor made no owner call.
    expect(sent.some((r) => /\/owner\//.test(r.url))).toBe(false);

    await vctx.close();
    await octx.close();
    expect(problems, "console errors, page errors or failed requests").toEqual([]);
  });

  test("the link's every bad state says what happened, and a message sent without a link has none", async ({
    browser,
  }, info) => {
    test.skip(info.project.name !== "desktop", "states run once, on desktop");
    test.setTimeout(300_000);
    const owner = await ensureOwner("e2e-editor", OWNER);
    const problems: string[] = [];
    const vctx = await browser.newContext();
    // Unknown links answer 404 on purpose: the browser reports that as a failed load.
    watch(vctx, problems, /\/status\//);
    const v = await vctx.newPage();
    const seedB64 = "A".repeat(43);

    // No key in the link.
    await v.goto("/status/" + "a".repeat(32));
    await expect(v.getByRole("heading", { name: "This link is missing its key" })).toBeVisible();
    // A key that does not belong to the address (a damaged or swapped link).
    await v.goto(`/status/${"a".repeat(32)}#k=${seedB64}&o=${owner.address}`);
    await expect(v.getByRole("heading", { name: "This link is damaged" })).toBeVisible();
    // A well-formed link nothing was ever stored for.
    const { replyStatusId, newReplySeed, toBase64Url } = await import("@mizuhiki/core");
    const fresh = newReplySeed();
    await v.goto(`/status/${replyStatusId(fresh)}#k=${toBase64Url(fresh)}&o=${owner.address}`);
    await expect(v.getByRole("heading", { name: "There is nothing at this link" })).toBeVisible();
    await v.screenshot({ path: info.outputPath("status-nothing.png") });

    // A message sent with the reply link switched off: no link on the receipt, and the owner has no way to reply.
    const text = `No reply link wanted ${Date.now()}`;
    await v.goto(`/@${OWNER}/message`);
    const sheet = v.getByRole("dialog", { name: "Send Kinari something private" });
    await sheet.getByLabel("Message").fill(text);
    await sheet.getByRole("button", { name: "Next" }).click();
    await sheet.getByRole("switch", { name: /Let Kinari reply to me/ }).click();
    await expect(sheet.getByRole("switch", { name: /Let Kinari reply to me/ })).toHaveAttribute(
      "aria-checked",
      "false",
    );
    // Choosing "Show it's from me" would take the choice away: signed senders are answered the usual way.
    await sheet.getByRole("button", { name: "Seal and send" }).click();
    const done = v.getByRole("dialog", { name: "Sealed for Kinari" });
    await expect(done.getByText("Stored for Kinari, sealed.")).toBeVisible({ timeout: 120_000 });
    await expect(done.getByRole("region", { name: "Your private status link" })).toHaveCount(0);
    await done.getByRole("button", { name: "Done" }).click();
    await expect(done).toHaveCount(0);

    const octx = await browser.newContext();
    watch(octx, problems);
    const o = await octx.newPage();
    await restoreInBrowser(o, owner.phrase);
    await o.getByRole("link", { name: /Inbox/ }).first().click();
    await o.waitForURL("**/app/inbox");
    const list = o.getByRole("region", { name: "Inbox list" });
    const detail = o.getByRole("region", { name: "Opened item" });
    await expect(async () => {
      const shown = list.getByRole("button", { name: new RegExp(text.slice(0, 24)) });
      if ((await shown.count()) === 0)
        await list
          .getByRole("button", { name: /Anonymous.*Sealed · tap to open/ })
          .first()
          .click();
      else await shown.first().click();
      await expect(detail.getByText(text)).toBeVisible({ timeout: 10_000 });
    }).toPass({ timeout: 120_000 });
    await expect(detail.getByText("Anonymous: there is no way to reply.")).toBeVisible();
    await expect(detail.getByRole("button", { name: "Reply sealed" })).toHaveCount(0);
    await o.screenshot({ path: info.outputPath("owner-no-link.png") });
    await vctx.close();
    await octx.close();
    expect(problems, "console errors, page errors or failed requests").toEqual([]);
  });

  test("a status for another page than the link names is refused", async ({ browser }, info) => {
    test.skip(info.project.name !== "desktop", "once, on desktop");
    test.setTimeout(240_000);
    const owner = await ensureOwner("e2e-editor", OWNER);
    const problems: string[] = [];
    const vctx = await browser.newContext();
    watch(vctx, problems);
    const v = await vctx.newPage();
    await v.goto(`/@${OWNER}/message`);
    const sheet = v.getByRole("dialog", { name: "Send Kinari something private" });
    await sheet.getByLabel("Message").fill(`Swapped owner check ${Date.now()}`);
    await sheet.getByRole("button", { name: "Next" }).click();
    await sheet.getByRole("button", { name: "Seal and send" }).click();
    const done = v.getByRole("dialog", { name: "Sealed for Kinari" });
    const link = (await done.getByTestId("status-link").innerText({ timeout: 120_000 })).trim();
    // The same link with another account named in it: the server's answer names the real owner, so it is refused.
    const other = link.replace(owner.address, "qor1rc4djqytss4540lpgllxvanr90ktxl6vxgf054");
    expect(other).not.toBe(link);
    const p = await vctx.newPage();
    await p.goto(other);
    await expect(p.getByRole("heading", { name: "This status is for a different page" })).toBeVisible({
      timeout: 60_000,
    });
    await p.screenshot({ path: info.outputPath("status-wrong-page.png") });
    await vctx.close();
    expect(problems, "console errors, page errors or failed requests").toEqual([]);
  });
});
