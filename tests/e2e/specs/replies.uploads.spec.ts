/**
 * Replies to anonymous senders for file request uploads and form answers (ARCHITECTURE 8n), with two separate browser
 * contexts: a visitor with no account and the page's owner. The visitor uploads files to a request, or answers a form,
 * and keeps a private status link; the owner reads the item (in the inbox, and for a form also in the results panel),
 * answers it, and the visitor reads the owner's sealed reply on the link. Source of truth: the API's status, the
 * database (it holds only a hash of the id) and every request the visitor's browser made (none carries the link's key).
 */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import type { BrowserContext, Page } from "@playwright/test";
import {
  Purpose,
  fileRequestRef,
  fromUtf8,
  openItem,
  parseStatusFragment,
  publicRecipient,
  replyKeys,
  sealItem,
  signRecord,
  utf8,
  type FileRequest,
  type FormDef,
} from "@mizuhiki/core";
import { test, expect } from "./fixtures";
import { PSQL } from "./pg";
import { API, apiToken, ensureOwner, gotoUnlocked, restoreInBrowser } from "./owner";

const OWNER = "mzk-e2e-editor";
const DB = process.env.DATABASE_URL ?? "postgres://mizuhiki:mizuhiki-local-dev@127.0.0.1:5432/mizuhiki";
const sql = (q: string): string => execFileSync(PSQL, [DB, "-At", "-c", q]).toString().trim();
const hashOf = (id: string): string => createHash("sha256").update(id).digest("hex");
const idOf = (link: string): string => new URL(link).pathname.split("/").pop() ?? "";
type Owner = Awaited<ReturnType<typeof ensureOwner>>;

/** Console, page-error and failed-request listeners for a context made by hand (the fixture only covers the default one). */
function watch(ctx: BrowserContext, problems: string[]): void {
  ctx.on("page", (p) => {
    p.on("console", (m) => {
      if (m.type() === "error") problems.push(`console.error: ${m.text()}`);
    });
    p.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
    p.on("requestfailed", (r) => {
      const f = r.failure()?.errorText ?? "";
      if (!f.includes("ERR_ABORTED")) problems.push(`requestfailed: ${r.url()} ${f}`);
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

/** The names table is the indexer's mirror of the registry, and this stack runs without the indexer. */
function seedName(name: string, address: string, evm: string): void {
  sql(
    `insert into names (name, name_hash, address, evm, "primary", claimed_tx, claimed_block) values ('${name}', 'test:${name}', '${address}', '${evm}', true, 'x', 1) on conflict do nothing`,
  );
}

async function setShowOpened(owner: Owner, on: boolean): Promise<void> {
  const r = await fetch(`${API}/owner/reply-settings`, {
    method: "PUT",
    headers: { "content-type": "application/json", authorization: `Bearer ${await apiToken(owner)}` },
    body: JSON.stringify({ showOpened: on }),
  });
  expect(r.ok).toBe(true);
}

/** A file request the owner made (the signed record the request page checks against the owner's key on chain). */
async function makeRequest(owner: Owner, title: string): Promise<string> {
  const id = `freq_up_${Date.now().toString(36)}`;
  const body: FileRequest = {
    v: 1,
    id,
    owner: owner.address,
    title,
    description: "Your signed contract and any ID pages, please.",
    deadline: null,
    allowLate: false,
    naming: "original",
    timeZone: "Asia/Tokyo",
    status: "open",
    version: 1,
    updatedAt: new Date().toISOString(),
  };
  const r = await fetch(`${API}/owner/file-requests`, {
    method: "PUT",
    headers: { "content-type": "application/json", authorization: `Bearer ${await apiToken(owner)}` },
    body: JSON.stringify({
      record: signRecord({
        kind: "filerequest",
        body,
        signer: owner.address,
        classical: owner.classical,
        pq: owner.pq,
      }),
    }),
  });
  if (!r.ok) throw new Error(`file request ${r.status} ${await r.text()}`);
  return id;
}

/** A form published the way the builder publishes it (signed by the owner, a sealed draft). */
async function publishForm(
  owner: Owner,
  slug: string,
  title: string,
  ending: { redirect?: string } = {},
): Promise<{ id: string; def: FormDef }> {
  const id = `frm${Date.now().toString(36)}${randomBytes(2).toString("hex")}`;
  const def: FormDef = {
    v: 1,
    id,
    owner: owner.address,
    name: owner.name,
    slug,
    title,
    description: "Tell us about your project.",
    welcome: { enabled: false, button: "Start", showTime: false },
    blocks: [
      {
        id: "name",
        kind: "short",
        title: "What's your name?",
        description: "",
        required: true,
        hidden: false,
        half: false,
        placeholder: "",
      },
      {
        id: "idea",
        kind: "long",
        title: "What would you like to make?",
        description: "",
        required: true,
        hidden: false,
        half: false,
        placeholder: "",
      },
    ],
    endings: [{ id: "end", title: "Thanks, we have it.", body: "We read every answer.", ...ending }],
    logic: [],
    settings: { progress: true, numbers: true, closed: false, notify: true, language: "en" },
    readers: [],
    hideReaders: false,
    design: {},
    preview: { title: "", description: "" },
    version: 1,
    updatedAt: new Date().toISOString(),
  };
  const token = await apiToken(owner);
  const draft = sealItem({
    purpose: Purpose.form(id),
    readers: [publicRecipient(owner.seal)],
    plaintext: utf8(JSON.stringify(def)),
    context: "draft",
    anonymous: true,
  });
  await fetch(`${API}/blobs`, {
    method: "PUT",
    headers: { "content-type": "application/octet-stream" },
    body: Buffer.from(draft.envelope),
  });
  const r = await fetch(`${API}/forms`, {
    method: "PUT",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({
      id,
      slug,
      draftEnvelope: draft.hash,
      publish: signRecord({ kind: "form", body: def, signer: owner.address, classical: owner.classical, pq: owner.pq }),
    }),
  });
  if (!r.ok) throw new Error(`publish ${r.status} ${await r.text()}`);
  return { id, def };
}

const mobile = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } as const;

/** The owner finds an item in the inbox by what it says (newest first; other specs also drop here). */
async function openInboxItem(o: Page, text: string): Promise<void> {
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
}

/** Unlock the account on this device at an address that carries a query (an item opened by its link). */
async function unlockAt(o: Page, path: string): Promise<void> {
  await o.goto(path);
  await expect(o.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await o.getByLabel("Device passphrase").fill("lantern river maple tea");
  await o.getByRole("button", { name: "Unlock" }).click();
  await o.waitForURL((u) => u.pathname + u.search === path);
}

test.describe("replies to uploads and form answers", () => {
  test("file request: upload, private link, reply from the inbox, read on the link", async ({ browser }, info) => {
    test.setTimeout(600_000);
    const owner = await ensureOwner("e2e-editor", OWNER);
    seedName(OWNER, owner.address, owner.evm);
    const phone = info.project.name === "phone";
    const title = `Signed contract ${Date.now().toString(36)}`;
    const reqId = await makeRequest(owner, title);
    const note = `Signed copy attached ${Date.now()} ${info.project.name}`;
    const replyText = `Got both pages, thank you. I will countersign on Friday. ${Date.now()}`;
    const problems: string[] = [];

    // ---- the visitor: no account, their own browser context, uploads to the request link
    const vctx = await browser.newContext({
      ...(phone ? mobile : {}),
      acceptDownloads: true,
      permissions: ["clipboard-read", "clipboard-write"],
    });
    watch(vctx, problems);
    const sent = record(vctx);
    const v = await vctx.newPage();
    await v.goto(`/@${OWNER}/r/${reqId}`);
    await expect(v.getByText(/checked against their key on QoreChain/)).toBeVisible({ timeout: 60_000 });
    await v.getByLabel("Choose files to upload").setInputFiles([
      {
        name: "contract.pdf",
        mimeType: "application/pdf",
        buffer: Buffer.concat([Buffer.from("%PDF-1.4\n"), randomBytes(4000)]),
      },
      {
        name: "id-page.pdf",
        mimeType: "application/pdf",
        buffer: Buffer.concat([Buffer.from("%PDF-1.4\n"), randomBytes(1500)]),
      },
    ]);
    const sheet = v.getByRole("dialog", { name: /Upload files for/ });
    await sheet.getByLabel("A note for Kinari (optional)").fill(note);
    await sheet.getByRole("button", { name: "Next" }).click();
    // Anonymous is the default, and with it comes the choice of a private reply link, on.
    await expect(sheet.getByRole("radio", { name: /Anonymous/ })).toHaveAttribute("aria-checked", "true");
    const toggle = sheet.getByRole("switch", { name: /Let Kinari reply to me/ });
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    await expect(sheet.getByText(/see when your files arrive/)).toBeVisible();
    await sheet.getByLabel("Your name (optional)").fill("Hana Mori");
    await v.screenshot({ path: info.outputPath("visitor-upload-who.png") });
    await sheet.getByRole("button", { name: "Seal and send" }).click();
    const done = v.getByRole("dialog", { name: "Sealed for Kinari" });
    await expect(done.getByText("Stored for Kinari, sealed.")).toBeVisible({ timeout: 180_000 });
    const card = done.getByRole("region", { name: "Your private status link" });
    await expect(card).toBeVisible();
    await expect(card.getByText(/received your files/)).toBeVisible();
    const link = (await card.getByTestId("status-link").innerText()).trim();
    const frag = parseStatusFragment(new URL(link).hash);
    expect(frag?.owner).toBe(owner.address);
    const seedB64 = new URL(link).hash.match(/k=([A-Za-z0-9_-]{43})/)?.[1] ?? "";
    const id = idOf(link);
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    await card.scrollIntoViewIfNeeded();
    await v.screenshot({ path: info.outputPath("visitor-upload-receipt.png") });

    // Starting over before the link is kept says what would be lost, once, as Done does; Copy puts the link on the clipboard.
    await done.getByRole("button", { name: "Upload more files" }).click();
    await expect(card.getByRole("alert")).toContainText("You have not copied or saved this link yet");
    await expect(card).toBeVisible();
    await card.getByRole("button", { name: "Copy link" }).click();
    expect(await v.evaluate(() => navigator.clipboard.readText())).toBe(link);
    await expect(card.getByRole("alert")).toHaveCount(0);
    // Kept: starting over now leaves at once.
    await done.getByRole("button", { name: "Upload more files" }).click();
    await expect(sheet.getByRole("button", { name: "Next" })).toBeVisible();

    // Source of truth: the server has a status for this id, keyed by its hash, on the upload; it holds neither the id nor the key.
    const delivered = await statusOf(id);
    expect(delivered).toMatchObject({ status: 200, kind: "filedrop", owner: owner.address });
    expect(sql(`select count(*) from reply_status where id_hash = '${hashOf(id)}'`)).toBe("1");
    expect(sql(`select count(*) from reply_status where id_hash = '${id}'`)).toBe("0");
    expect(
      sql(
        `select e.kind from envelopes e join reply_status r on r.envelope = e.hash where r.id_hash = '${hashOf(id)}'`,
      ),
    ).toBe("filedrop");

    // ---- the visitor opens the link in a new tab: delivered, nothing else yet
    const st = await vctx.newPage();
    await st.goto(link);
    await expect(st.getByRole("heading", { name: /Your files to/ })).toBeVisible({ timeout: 60_000 });
    await expect(st.getByText("Delivered", { exact: true })).toBeVisible();
    await expect(st.getByText("Opened: not shown")).toBeVisible();
    await expect(st.getByText("No reply yet")).toBeVisible();
    await st.screenshot({ path: info.outputPath("status-upload-before.png"), fullPage: true });
    await v.close();

    // ---- the owner allows "opened", reads the upload in the inbox, and answers it
    await setShowOpened(owner, true);
    try {
      const octx = await browser.newContext(phone ? mobile : {});
      watch(octx, problems);
      const o = await octx.newPage();
      await restoreInBrowser(o, owner.phrase);
      await gotoUnlocked(o, "/app/inbox");
      expect(sql(`select (opened_at is null) from reply_status where id_hash = '${hashOf(id)}'`)).toBe("t");
      const detail = o.getByRole("region", { name: "Opened item" });
      await openInboxItem(o, note);
      await expect(detail.getByText(/For your request/)).toBeVisible();
      await expect(detail.getByText(/They left a private link, so you can still answer/)).toBeVisible();
      await expect(detail.getByText(/there is no way to reply/)).toHaveCount(0);
      await o.screenshot({ path: info.outputPath("owner-upload-open.png") });
      // Opening it is what "opened" means: recorded now, the visitor sees it.
      await expect
        .poll(() => sql(`select (opened_at is not null) from reply_status where id_hash = '${hashOf(id)}'`))
        .toBe("t");
      expect(await statusOf(id)).toMatchObject({ openedShared: true, opened: true });

      await detail.getByRole("button", { name: "Reply sealed" }).click();
      const rs = o.getByRole("dialog", { name: "Reply to the sender" });
      await expect(rs.getByText(/Your reply is sealed to a key only they hold/)).toBeVisible();
      await expect(rs.getByText(note)).toBeVisible();
      // An empty reply is refused before anything is sealed.
      await rs.getByRole("button", { name: "Seal and reply" }).click();
      await expect(rs.getByText(/Write your reply first/)).toBeVisible();
      await rs.getByLabel("Your reply").fill(replyText);
      await o.screenshot({ path: info.outputPath("owner-upload-reply.png") });
      await rs.getByRole("button", { name: "Seal and reply" }).click();
      const sentDialog = o.getByRole("dialog", { name: "Sealed and sent" });
      await expect(sentDialog.getByText("Sealed for the sender and you.")).toBeVisible({ timeout: 120_000 });
      await sentDialog.getByRole("button", { name: "Done" }).click();
      await expect(detail.getByText(replyText)).toBeVisible({ timeout: 30_000 });
      await expect(detail.getByText(/You replied/)).toBeVisible();
      await o.screenshot({ path: info.outputPath("owner-upload-replied.png") });

      // Source of truth: one reply on the status, sealed; the link's key opens it, the owner's own key opens their copy.
      const after = (await statusOf(id)) as unknown as { replies: { hash: string }[] };
      expect(after.replies).toHaveLength(1);
      const bytes = new Uint8Array(await (await fetch(`${API}/blobs/${after.replies[0]?.hash ?? ""}`)).arrayBuffer());
      expect(Buffer.from(bytes).includes(Buffer.from(replyText))).toBe(false);
      const plain = JSON.parse(
        fromUtf8(
          openItem({ purpose: Purpose.reply(id), envelope: bytes, keys: replyKeys(frag?.seed ?? new Uint8Array()) }),
        ),
      ) as { text: string; from: string };
      expect(plain).toMatchObject({ text: replyText, from: owner.address });
      expect(
        JSON.parse(fromUtf8(openItem({ purpose: Purpose.reply(id), envelope: bytes, keys: owner.seal }))).text,
      ).toBe(replyText);

      // ---- the visitor's status page, still open, picks the reply up and verifies the owner
      await expect(st.getByText(replyText)).toBeVisible({ timeout: 90_000 });
      await expect(st.getByText("Verified", { exact: true })).toBeVisible({ timeout: 90_000 });
      await expect(st.getByText("Replied", { exact: true })).toBeVisible();
      await expect(st.getByRole("heading", { name: `Your files to @${OWNER}` })).toBeVisible({ timeout: 60_000 });
      await expect(st.getByText(/opened it/)).toBeVisible();
      await st.screenshot({ path: info.outputPath("status-upload-replied.png"), fullPage: true });
      await octx.close();
    } finally {
      await setShowOpened(owner, false);
    }

    // ---- what left the visitor's browser: the id, never the link's key
    const everything = JSON.stringify(sent);
    expect(everything).not.toContain(seedB64);
    expect(everything).not.toContain("#k=");
    const drop = sent.find((r) => r.url.includes(`/drop/${owner.address}`) && r.post);
    expect(JSON.parse(drop?.post ?? "{}")).toMatchObject({ kind: "filedrop", status: { id } });
    expect(sent.some((r) => /\/owner\//.test(r.url))).toBe(false);

    await vctx.close();
    expect(problems, "console errors, page errors or failed requests").toEqual([]);
  });

  test("form: answer, private link, reply from the results panel and the inbox, read on the link", async ({
    browser,
  }, info) => {
    test.setTimeout(720_000);
    const owner = await ensureOwner("e2e-editor", OWNER);
    seedName(OWNER, owner.address, owner.evm);
    const phone = info.project.name === "phone";
    const slug = `replies-${Date.now().toString(36)}`;
    const title = `Studio intake ${Date.now().toString(36)}`;
    const { id: formId } = await publishForm(owner, slug, title);
    const idea = `A zine about tea houses in Kyoto ${Date.now()} ${info.project.name}`;
    const firstReply = `Lovely idea. Let's talk on Tuesday. ${Date.now()}`;
    const secondReply = `Also: please send three photos you like. ${Date.now()}`;
    const problems: string[] = [];

    // ---- the visitor answers the form
    const vctx = await browser.newContext({
      ...(phone ? mobile : {}),
      acceptDownloads: true,
      permissions: ["clipboard-read", "clipboard-write"],
    });
    watch(vctx, problems);
    const sent = record(vctx);
    const v = await vctx.newPage();
    await v.goto(`/@${OWNER}/f/${slug}`);
    await v.getByRole("textbox", { name: "What's your name?" }).fill("Mila Sato");
    // The choice is on the last screen only, not on the first.
    await expect(v.getByRole("switch", { name: /Let Kinari reply to me/ })).toHaveCount(0);
    await v.getByRole("button", { name: "OK" }).click();
    await v.getByRole("textbox", { name: "What would you like to make?" }).fill(idea);
    const toggle = v.getByRole("switch", { name: /Let Kinari reply to me/ });
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    await toggle.scrollIntoViewIfNeeded();
    await v.screenshot({ path: info.outputPath("visitor-form-last-step.png") });
    await v.getByRole("button", { name: "Submit" }).click();
    await expect(v.getByText("Sent, sealed.")).toBeVisible({ timeout: 180_000 });
    const card = v.getByRole("region", { name: "Your private status link" });
    await expect(card).toBeVisible();
    await expect(card.getByText(/received your answers/)).toBeVisible();
    const link = (await card.getByTestId("status-link").innerText()).trim();
    const frag = parseStatusFragment(new URL(link).hash);
    expect(frag?.owner).toBe(owner.address);
    const seedB64 = new URL(link).hash.match(/k=([A-Za-z0-9_-]{43})/)?.[1] ?? "";
    const id = idOf(link);
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    await card.scrollIntoViewIfNeeded();
    await v.screenshot({ path: info.outputPath("visitor-form-ending.png"), fullPage: true });
    await card.getByRole("button", { name: "Copy link" }).click();
    expect(await v.evaluate(() => navigator.clipboard.readText())).toBe(link);

    // Source of truth: a status on the form answer, by hash; the sealed answers carry the reply address, only the owner reads it.
    expect(await statusOf(id)).toMatchObject({ status: 200, kind: "form", owner: owner.address });
    expect(sql(`select count(*) from reply_status where id_hash = '${hashOf(id)}'`)).toBe("1");
    expect(sql(`select count(*) from reply_status where id_hash = '${id}'`)).toBe("0");
    const token = await apiToken(owner);
    const stats = (await (
      await fetch(`${API}/owner/forms/${formId}/stats`, { headers: { authorization: `Bearer ${token}` } })
    ).json()) as { responses: { hash: string; reply?: { count: number } }[] };
    expect(stats.responses).toHaveLength(1);
    expect(stats.responses[0]?.reply).toEqual({ count: 0 });
    const answerHash = stats.responses[0]?.hash ?? "";
    const env = new Uint8Array(await (await fetch(`${API}/blobs/${answerHash}`)).arrayBuffer());
    const got = JSON.parse(fromUtf8(openItem({ purpose: Purpose.form(formId), envelope: env, keys: owner.seal }))) as {
      answers: Record<string, string>;
      replyTo: { id: string };
    };
    expect(got.answers).toMatchObject({ name: "Mila Sato", idea });
    expect(got.replyTo.id).toBe(id);
    expect(Buffer.from(env).includes(Buffer.from(id))).toBe(false);

    // ---- the visitor opens the link in a new tab
    const st = await vctx.newPage();
    await st.goto(link);
    await expect(st.getByRole("heading", { name: /Your answers to/ })).toBeVisible({ timeout: 60_000 });
    await expect(st.getByText("Delivered", { exact: true })).toBeVisible();
    await expect(st.getByText("No reply yet")).toBeVisible();
    await st.screenshot({ path: info.outputPath("status-form-before.png"), fullPage: true });
    await v.close();

    // ---- the owner allows "opened", reads the answer in the form's results panel, and answers it there
    await setShowOpened(owner, true);
    try {
      const octx = await browser.newContext(phone ? mobile : {});
      watch(octx, problems);
      const o = await octx.newPage();
      await restoreInBrowser(o, owner.phrase);
      await gotoUnlocked(o, `/app/forms/${formId}`);
      await o.getByRole("tab", { name: "Results" }).click();
      await o.getByRole("button", { name: /^Responses \(1\)/ }).click({ timeout: 90_000 });
      // Nothing is opened until the owner opens that response: unread, and no "opened" on the status.
      expect(sql(`select (read_at is null) from envelopes where hash = '${answerHash}'`)).toBe("t");
      expect(sql(`select (opened_at is null) from reply_status where id_hash = '${hashOf(id)}'`)).toBe("t");
      await o.getByRole("region", { name: "Responses table" }).getByRole("row").filter({ hasText: idea }).click();
      // The panel: beside the table on a wide screen, a sheet on a phone.
      const panel = phone
        ? o.getByRole("dialog", { name: "Response" })
        : o.getByRole("complementary", { name: "Response" });
      const box = panel.getByRole("region", { name: "Reply to this respondent" });
      await expect(box).toBeVisible();
      await expect(box.getByText(/They left a private link instead of an account/)).toBeVisible();
      await box.scrollIntoViewIfNeeded();
      await o.screenshot({ path: info.outputPath("owner-form-panel.png") });
      // Opening it marked it read and told the server it was opened (the owner allows senders to see that).
      await expect
        .poll(() => sql(`select (opened_at is not null) from reply_status where id_hash = '${hashOf(id)}'`))
        .toBe("t");
      expect(sql(`select (read_at is not null) from envelopes where hash = '${answerHash}'`)).toBe("t");
      expect(await statusOf(id)).toMatchObject({ openedShared: true, opened: true });

      await box.getByRole("button", { name: "Reply sealed" }).click();
      const rs = o.getByRole("dialog", { name: "Reply to the sender" });
      await expect(rs.getByText(/Your reply is sealed to a key only they hold/)).toBeVisible();
      await rs.getByRole("button", { name: "Seal and reply" }).click();
      await expect(rs.getByText(/Write your reply first/)).toBeVisible();
      await rs.getByLabel("Your reply").fill(firstReply);
      await o.screenshot({ path: info.outputPath("owner-form-reply.png") });
      await rs.getByRole("button", { name: "Seal and reply" }).click();
      const sentDialog = o.getByRole("dialog", { name: "Sealed and sent" });
      await expect(sentDialog.getByText("Sealed for the sender and you.")).toBeVisible({ timeout: 120_000 });
      await sentDialog.getByRole("button", { name: "Done" }).click();
      await expect(box.getByText(firstReply)).toBeVisible({ timeout: 30_000 });
      await expect(box.getByText(/You replied/)).toBeVisible();
      await o.screenshot({ path: info.outputPath("owner-form-replied.png") });

      // ---- the same answer in the inbox: the thread is there, and a second reply goes from there
      await gotoUnlocked(o, "/app/inbox");
      const detail = o.getByRole("region", { name: "Opened item" });
      await openInboxItem(o, idea);
      await expect(detail.getByText(/They left a private link, so you can still answer/)).toBeVisible();
      await expect(detail.getByText(firstReply)).toBeVisible({ timeout: 30_000 });
      await o.screenshot({ path: info.outputPath("owner-form-inbox.png") });
      await detail.getByRole("button", { name: "Reply sealed" }).click();
      const rs2 = o.getByRole("dialog", { name: "Reply to the sender" });
      await rs2.getByLabel("Your reply").fill(secondReply);
      await rs2.getByRole("button", { name: "Seal and reply" }).click();
      const sent2 = o.getByRole("dialog", { name: "Sealed and sent" });
      await expect(sent2).toBeVisible({ timeout: 120_000 });
      await sent2.getByRole("button", { name: "Done" }).click();
      await expect(detail.getByText(secondReply)).toBeVisible({ timeout: 30_000 });

      // Source of truth: two replies on the status; the link's key opens each, and nobody else's does.
      const after = (await statusOf(id)) as unknown as { replies: { hash: string }[] };
      expect(after.replies).toHaveLength(2);
      const texts: string[] = [];
      for (const r of after.replies) {
        const bytes = new Uint8Array(await (await fetch(`${API}/blobs/${r.hash}`)).arrayBuffer());
        texts.push(
          (
            JSON.parse(
              fromUtf8(
                openItem({
                  purpose: Purpose.reply(id),
                  envelope: bytes,
                  keys: replyKeys(frag?.seed ?? new Uint8Array()),
                }),
              ),
            ) as { text: string }
          ).text,
        );
      }
      expect(texts.sort()).toEqual([firstReply, secondReply].sort());

      // ---- the visitor's status page picks both up and verifies the owner
      await expect(st.getByText(firstReply)).toBeVisible({ timeout: 90_000 });
      await expect(st.getByText(secondReply)).toBeVisible({ timeout: 90_000 });
      await expect(st.getByText("Verified", { exact: true }).first()).toBeVisible({ timeout: 90_000 });
      await expect(st.getByText("2 replies")).toBeVisible();
      await expect(st.getByRole("heading", { name: `Your answers to @${OWNER}` })).toBeVisible({ timeout: 60_000 });
      await st.screenshot({ path: info.outputPath("status-form-replied.png"), fullPage: true });
      await octx.close();
    } finally {
      await setShowOpened(owner, false);
    }

    // ---- what left the visitor's browser: the id, never the link's key
    const everything = JSON.stringify(sent);
    expect(everything).not.toContain(seedB64);
    expect(everything).not.toContain("#k=");
    const drop = sent.find((r) => r.url.includes(`/drop/${owner.address}`) && r.post);
    expect(JSON.parse(drop?.post ?? "{}")).toMatchObject({ kind: "form", ref: `form:${formId}`, status: { id } });
    expect(sent.some((r) => /\/owner\//.test(r.url))).toBe(false);

    await vctx.close();
    expect(problems, "console errors, page errors or failed requests").toEqual([]);
  });

  test("with the reply link switched off: no link, no way to reply; and an ending that sends people on waits only for a link", async ({
    browser,
  }, info) => {
    test.skip(info.project.name !== "desktop", "states run once, on desktop");
    test.setTimeout(600_000);
    const owner = await ensureOwner("e2e-editor", OWNER);
    seedName(OWNER, owner.address, owner.evm);
    const problems: string[] = [];
    const stamp = Date.now().toString(36);
    const reqId = await makeRequest(owner, `No link wanted ${stamp}`);
    const note = `Files sent with the reply link off ${Date.now()}`;
    const idea = `Answer given with the reply link off ${Date.now()}`;
    const plain = await publishForm(owner, `nolink-${stamp}`, `No link ${stamp}`);
    const redirecting = await publishForm(owner, `redir-${stamp}`, `Redirect ${stamp}`, {
      redirect: "https://redirect.example.test/thanks",
    });

    const vctx = await browser.newContext();
    watch(vctx, problems);
    // The redirect target is not visited: a stub stands in for it.
    await vctx.route("https://redirect.example.test/**", (r) =>
      r.fulfill({ status: 200, contentType: "text/html", body: "<title>redirected</title><p>redirected</p>" }),
    );
    const v = await vctx.newPage();

    // ---- files, link off
    await v.goto(`/@${OWNER}/r/${reqId}`);
    await expect(v.getByText(/checked against their key on QoreChain/)).toBeVisible({ timeout: 60_000 });
    await v.getByLabel("Choose files to upload").setInputFiles({
      name: "scan.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.concat([Buffer.from("%PDF-1.4\n"), randomBytes(1000)]),
    });
    const sheet = v.getByRole("dialog", { name: /Upload files for/ });
    await sheet.getByLabel("A note for Kinari (optional)").fill(note);
    await sheet.getByRole("button", { name: "Next" }).click();
    await sheet.getByRole("switch", { name: /Let Kinari reply to me/ }).click();
    await expect(sheet.getByRole("switch", { name: /Let Kinari reply to me/ })).toHaveAttribute(
      "aria-checked",
      "false",
    );
    await sheet.getByRole("button", { name: "Seal and send" }).click();
    const done = v.getByRole("dialog", { name: "Sealed for Kinari" });
    await expect(done.getByText("Stored for Kinari, sealed.")).toBeVisible({ timeout: 180_000 });
    await expect(done.getByRole("region", { name: "Your private status link" })).toHaveCount(0);
    // With no link there is nothing to lose: Done and Upload more files leave at once.
    await done.getByRole("button", { name: "Upload more files" }).click();
    await expect(sheet.getByRole("button", { name: "Next" })).toBeVisible();
    await v.reload();

    // ---- a form, link off
    await v.goto(`/@${OWNER}/f/nolink-${stamp}`);
    await v.getByRole("textbox", { name: "What's your name?" }).fill("Ken Ito");
    await v.getByRole("button", { name: "OK" }).click();
    await v.getByRole("textbox", { name: "What would you like to make?" }).fill(idea);
    const toggle = v.getByRole("switch", { name: /Let Kinari reply to me/ });
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await v.getByRole("button", { name: "Submit" }).click();
    await expect(v.getByText("Sent, sealed.")).toBeVisible({ timeout: 180_000 });
    await expect(v.getByRole("region", { name: "Your private status link" })).toHaveCount(0);
    expect(
      sql(
        `select count(*) from reply_status rs join envelopes e on e.hash = rs.envelope where e.ref = 'form:${plain.id}'`,
      ),
    ).toBe("0");

    // ---- the owner has no way to reply to either, in the inbox or in the results panel
    const octx = await browser.newContext();
    watch(octx, problems);
    const o = await octx.newPage();
    await restoreInBrowser(o, owner.phrase);
    const detail = o.getByRole("region", { name: "Opened item" });
    const uploadHash = sql(
      `select hash from envelopes where ref = '${fileRequestRef(reqId)}' order by created_at desc limit 1`,
    );
    const answerHash = sql(
      `select hash from envelopes where ref = 'form:${plain.id}' order by created_at desc limit 1`,
    );
    expect(uploadHash).toMatch(/^[0-9a-f]{64}$/);
    expect(answerHash).toMatch(/^[0-9a-f]{64}$/);
    for (const [hash, text] of [
      [uploadHash, note],
      [answerHash, idea],
    ] as const) {
      await unlockAt(o, `/app/inbox?item=${hash}`);
      await expect(detail.getByText(text)).toBeVisible({ timeout: 60_000 });
      await expect(detail.getByText("Anonymous: there is no way to reply.")).toBeVisible();
      await expect(detail.getByRole("button", { name: "Reply sealed" })).toHaveCount(0);
    }
    await o.screenshot({ path: info.outputPath("owner-no-link.png") });
    await gotoUnlocked(o, `/app/forms/${plain.id}`);
    await o.getByRole("tab", { name: "Results" }).click();
    await o.getByRole("button", { name: /^Responses \(1\)/ }).click({ timeout: 90_000 });
    await o.getByRole("region", { name: "Responses table" }).getByRole("row").filter({ hasText: idea }).click();
    await expect(o.getByRole("complementary", { name: "Response" }).getByText("Response 1")).toBeVisible();
    await expect(o.getByRole("region", { name: "Reply to this respondent" })).toHaveCount(0);
    await o.screenshot({ path: info.outputPath("owner-form-no-link.png") });
    await octx.close();

    // ---- an ending that sends people on: with no link it does so by itself, with a link it waits for the visitor
    await v.goto(`/@${OWNER}/f/redir-${stamp}`);
    await v.getByRole("textbox", { name: "What's your name?" }).fill("Aiko");
    await v.getByRole("button", { name: "OK" }).click();
    await v.getByRole("textbox", { name: "What would you like to make?" }).fill("Sent on by itself");
    await v.getByRole("switch", { name: /Let Kinari reply to me/ }).click();
    await v.getByRole("button", { name: "Submit" }).click();
    await v.waitForURL("https://redirect.example.test/thanks", { timeout: 180_000 });
    await expect(v.getByText("redirected", { exact: true })).toBeVisible();

    await v.goto(`/@${OWNER}/f/redir-${stamp}`);
    await v.getByRole("textbox", { name: "What's your name?" }).fill("Aiko");
    await v.getByRole("button", { name: "OK" }).click();
    await v.getByRole("textbox", { name: "What would you like to make?" }).fill("Waits for the link");
    await v.getByRole("button", { name: "Submit" }).click();
    await expect(v.getByText("Sent, sealed.")).toBeVisible({ timeout: 180_000 });
    const card = v.getByRole("region", { name: "Your private status link" });
    await expect(card).toBeVisible();
    // Well past the 2.2 seconds an ending without a link would have taken: still here, with a way on.
    await v.waitForTimeout(4000);
    expect(new URL(v.url()).origin).not.toBe("https://redirect.example.test");
    const on = v.getByRole("link", { name: "Continue to redirect.example.test" });
    await expect(on).toBeVisible();
    await v.screenshot({ path: info.outputPath("visitor-redirect-waits.png"), fullPage: true });
    // Going on before the link is kept says what would be lost, once; then it goes.
    await on.click();
    await expect(card.getByRole("alert")).toContainText("You have not copied or saved this link yet");
    expect(new URL(v.url()).origin).not.toBe("https://redirect.example.test");
    await on.click();
    await v.waitForURL("https://redirect.example.test/thanks");
    expect(redirecting.id).toBeTruthy();

    await vctx.close();
    expect(problems, "console errors, page errors or failed requests").toEqual([]);
  });
});
