/**
 * W2.4 "Seal to @name from anywhere": the one-line button for another website's page (apps/web/public/embed/send.js).
 * The host page here is a plain HTML file on another origin under a strict Content-Security-Policy that allows only
 * our script and our frame. Every check reads the source of truth behind the screen: the sealed envelope the API
 * stored for the persona, opened with the persona's own key.
 */
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { execFileSync } from "node:child_process";
import type { AddressInfo } from "node:net";
import AxeBuilder from "@axe-core/playwright";
import type { FrameLocator, Page } from "@playwright/test";
import { Purpose, decryptFile, fromUtf8, openItem, type FileFacts } from "@mizuhiki/core";
import { test, expect } from "./fixtures";
import { API, ensureOwner } from "./owner";
import { PSQL } from "./pg";

const NAME = "mzk-send-embed";
const DB = process.env.DATABASE_URL ?? "postgres://mizuhiki:mizuhiki-local-dev@127.0.0.1:5432/mizuhiki";

type Owner = Awaited<ReturnType<typeof ensureOwner>>;
let owner: Owner;
let host: Server;
let hostUrl = "";
let site = "";

/** The strictest policy a site can reasonably have that still allows the button: this script, and this frame. */
const strictCsp = (s: string) =>
  `default-src 'none'; script-src ${s}; frame-src ${s}; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

/** The hash the README tells sites to pin embed/send.v1.js with. */
const PINNED =
  /send\.v1\.js"\s+integrity="(sha384-[A-Za-z0-9+/=]+)"/.exec(
    readFileSync(new URL("../../../README.md", import.meta.url), "utf8"),
  )?.[1] ?? "";

function page(body: string): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Kinari Studio, contact</title></head>
<body>
<header><h1>Kinari Studio</h1></header>
<main>
<p>Contracts and client files can come to us privately.</p>
${body}
</main>
</body>
</html>`;
}

test.beforeAll(async () => {
  site = new URL(process.env.WEB_URL ?? "http://localhost:3000").origin;
  owner = await ensureOwner("send-embed-owner", NAME);
  const pages: Record<string, string> = {
    "/one-line.html": page(`<script src="${site}/embed/send.js" data-name="${NAME}"></script>`),
    "/slider.html": page(
      `<script src="${site}/embed/send.js" data-name="@${NAME.toUpperCase()}" data-mode="slider" data-label="Message us" data-color="#1f2d6b"></script>
<p><a id="own" href="${site}/@${NAME}/message" data-mizuhiki-send="${NAME}">Or use this link</a></p>`,
    ),
    "/nobody.html": page(`<script src="${site}/embed/send.js" data-name="mzk-nobody-here"></script>`),
    "/bad-name.html": page(`<script src="${site}/embed/send.js" data-name="x/y"></script><p id="after">after</p>`),
    // The fixed script, pinned by the hash the README prints; and the same tag with one wrong character in the hash.
    "/pinned.html": page(
      `<script src="${site}/embed/send.v1.js" integrity="${PINNED}" crossorigin="anonymous" data-name="${NAME}"></script>`,
    ),
    "/pinned-wrong.html": page(
      `<script src="${site}/embed/send.v1.js" integrity="${PINNED.slice(0, -2)}AA" crossorigin="anonymous" data-name="${NAME}"></script><p id="after">after</p>`,
    ),
  };
  host = createServer((req, res) => {
    // Firefox asks every page for its icon.
    if (req.url === "/favicon.ico") {
      res.writeHead(204).end();
      return;
    }
    const body = pages[req.url?.split("?")[0] ?? ""];
    if (body === undefined) {
      res.writeHead(404).end("not found");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": strictCsp(site) });
    res.end(body);
  });
  await new Promise<void>((r) => host.listen(0, "127.0.0.1", r));
  hostUrl = `http://127.0.0.1:${String((host.address() as AddressInfo).port)}`;
});
test.afterAll(async () => {
  await new Promise<void>((r) => host.close(() => r()));
});

/** Collects the browser's report of anything the page's policy blocked, in the page and in every frame. */
async function watchCsp(p: Page): Promise<() => Promise<string[]>> {
  await p.addInitScript(() => {
    const w = window as unknown as { __csp: string[] };
    w.__csp = [];
    document.addEventListener("securitypolicyviolation", (e) => w.__csp.push(`${e.violatedDirective} ${e.blockedURI}`));
  });
  return async () => {
    const out: string[] = [];
    for (const f of p.frames())
      out.push(...(await f.evaluate(() => (window as unknown as { __csp?: string[] }).__csp ?? [])));
    return out;
  };
}

/** Playwright's screenshot adds a stylesheet to the page, which a page without style-src blocks in WebKit: look in Chromium only. */
const shot = async (p: Page, browserName: string, path: string) => {
  if (browserName === "chromium") await p.screenshot({ path });
};

const frameOf = (p: Page): FrameLocator => p.frameLocator('iframe[title^="Send @"]');

/** The newest envelope the API holds for the persona, read from the database, and what the persona's key opens it to. */
function newestEnvelope(): string {
  const out = execFileSync(
    PSQL,
    [
      DB,
      "-tAc",
      `select hash from envelopes where owner = '${owner.address}' and kind = 'message' order by created_at desc limit 1`,
    ],
    { encoding: "utf8" },
  ).trim();
  expect(out).toMatch(/^[0-9a-f]{64}$/);
  return out;
}
async function blob(hash: string): Promise<Uint8Array> {
  const r = await fetch(`${API}/blobs/${hash}`);
  expect(r.status).toBe(200);
  return new Uint8Array(await r.arrayBuffer());
}
const openAsOwner = async (hash: string) =>
  JSON.parse(fromUtf8(openItem({ purpose: Purpose.message, envelope: await blob(hash), keys: owner.seal }))) as {
    text: string;
    contact: string;
    files: FileFacts[];
    sentAt: string;
  };

test("one line on a plain page under a strict policy: the button, the sealed send, and a receipt the owner's key confirms", async ({
  page: p,
  browserName,
}, info) => {
  const violations = await watchCsp(p);
  await p.goto(`${hostUrl}/one-line.html`);
  const button = p.getByRole("button", { name: "Send a private message" });
  await expect(button).toBeVisible();
  await expect(button).toHaveAttribute("aria-haspopup", "dialog");
  // Styled although the page's policy allows no styles of its own.
  expect(await button.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe("rgb(194, 48, 15)");
  expect((await button.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  await shot(p, browserName, info.outputPath("button.png"));

  const closedScan = await new AxeBuilder({ page: p }).analyze();
  expect(closedScan.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(" | ")}`)).toEqual([]);

  await button.click();
  const dialog = p.getByRole("dialog", { name: `Send @${NAME} something private` });
  await expect(dialog).toBeVisible();
  const f = frameOf(p);
  await expect(f.getByRole("heading", { name: "Send Kinari something private" })).toBeVisible({ timeout: 90_000 });
  await expect(f.getByText("Sealed on this device, in this frame")).toBeVisible();

  const secret = `Quarterly numbers for the Atlas account ${Date.now()}`;
  await f.getByRole("textbox", { name: "Message" }).fill(secret);
  await f.getByLabel("Your name or how to reach you (optional)").fill("Dana, 555 0100");
  const file = Buffer.from("PROJECT-ATLAS-BUDGET 4,200,000\n".repeat(2000));
  await f.locator('input[type="file"]').setInputFiles({ name: "budget.txt", mimeType: "text/plain", buffer: file });
  await expect(f.getByText("budget.txt")).toBeVisible();
  await shot(p, browserName, info.outputPath("dialog-compose.png"));

  // Anything typed in the frame is out of the host page's reach.
  const hostText = await p.evaluate(() => document.documentElement.innerText);
  expect(hostText).not.toContain(secret);
  // The frame is another origin: the page cannot reach into it. (WebKit reports the attempt itself as a page error.)
  if (browserName !== "webkit") {
    const sealed = await p.evaluate(() => {
      const host = [...document.body.children].find((el) => el.shadowRoot?.querySelector("iframe"));
      return host?.shadowRoot?.querySelector("iframe")?.contentDocument === null;
    });
    expect(sealed).toBe(true);
  }

  const scan = await new AxeBuilder({ page: p }).analyze();
  expect(scan.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(" | ")}`)).toEqual([]);

  await f.getByRole("button", { name: "Seal and send" }).click();
  await expect(f.getByText("Stored for Kinari, sealed.")).toBeVisible({ timeout: 120_000 });
  await expect(f.getByText("On both QoreChain nodes at block")).toBeVisible();
  await shot(p, browserName, info.outputPath("dialog-receipt.png"));
  const shown = (await f.locator("[class*=hash]").first().innerText()).replace(/\s+/g, "");

  // The source of truth: what the API stored, opened with the persona's own key.
  const hash = newestEnvelope();
  expect(shown).toBe(hash);
  const opened = await openAsOwner(hash);
  expect(opened.text).toBe(secret);
  expect(opened.contact).toBe("Dana, 555 0100");
  expect(opened.files).toHaveLength(1);
  const facts = opened.files[0];
  expect(facts).toMatchObject({ name: "budget.txt", type: "text/plain", size: file.length });
  const parts = await decryptFile({ facts: facts as FileFacts, fetchChunk: (h) => blob(h) });
  expect(Buffer.concat(parts).equals(file)).toBe(true);
  // The server holds ciphertext only.
  for (const h of [hash, ...(facts?.chunks ?? [])])
    expect(Buffer.from(await blob(h)).includes(Buffer.from("PROJECT-ATLAS"))).toBe(false);

  // Done closes the dialog on the website's own page and puts focus back on the button.
  await f.getByRole("button", { name: "Done" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(button).toBeFocused();
  expect(await violations()).toEqual([]);
});

test("slider mode, a colour and label of the owner's choosing, an own link that still works without the script", async ({
  page: p,
  browserName,
}, info) => {
  const violations = await watchCsp(p);
  await p.goto(`${hostUrl}/slider.html`);
  // The name is given with an @ and in capitals: it is taken as the name it spells.
  const button = p.getByRole("button", { name: "Message us" });
  await expect(button).toBeVisible();
  expect(await button.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe("rgb(31, 45, 107)");
  expect(await button.evaluate((el) => getComputedStyle(el).color)).toBe("rgb(255, 255, 255)");
  expect(await new AxeBuilder({ page: p }).analyze().then((r) => r.violations.map((v) => v.id))).toEqual([]);

  await button.click();
  const dialog = p.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(frameOf(p).getByRole("heading", { name: "Send Kinari something private" })).toBeVisible({
    timeout: 90_000,
  });
  await shot(p, browserName, info.outputPath("slider.png"));

  // The page behind is out of reach while the dialog is open; Escape closes and focus returns.
  expect(await p.evaluate(() => document.querySelector("main")?.hasAttribute("inert") ?? false)).toBe(true);
  await p.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(button).toBeFocused();
  expect(await p.evaluate(() => document.querySelector("[inert]") !== null)).toBe(false);

  // The owner's own link opens the same dialog, with the same checks.
  await p.getByRole("link", { name: "Or use this link" }).click();
  await expect(p.getByRole("dialog")).toBeVisible();
  await expect(frameOf(p).getByRole("heading", { name: "Send Kinari something private" })).toBeVisible({
    timeout: 90_000,
  });
  await p.getByRole("button", { name: "Close" }).click();
  await expect(p.getByRole("dialog")).toHaveCount(0);
  expect(await violations()).toEqual([]);
});

test("a name nobody holds shows the reason inside the dialog, and nothing is sent", async ({
  page: p,
  browserName,
}, info) => {
  const violations = await watchCsp(p);
  await p.goto(`${hostUrl}/nobody.html`);
  await p.getByRole("button", { name: "Send a private message" }).click();
  const f = frameOf(p);
  await expect(f.getByText("There is no Mizuhiki page called @mzk-nobody-here. Nothing was sent.")).toBeVisible({
    timeout: 90_000,
  });
  await expect(f.getByRole("textbox")).toHaveCount(0);
  await shot(p, browserName, info.outputPath("unavailable.png"));
  expect(
    await new AxeBuilder({ page: p })
      .analyze()
      .then((r) => r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(" | ")}`)),
  ).toEqual([]);
  await f.getByRole("button", { name: "Close" }).click();
  await expect(p.getByRole("dialog")).toHaveCount(0);
  expect(await violations()).toEqual([]);
});

test("the fixed script pinned by its README hash makes the button; a wrong hash makes the browser refuse it", async ({
  page: p,
  browser,
}) => {
  await p.goto(`${hostUrl}/pinned.html`);
  await expect(p.getByRole("button", { name: "Send a private message" })).toBeVisible({ timeout: 30_000 });
  // The refusal is the browser's own console error, so it runs in a context of its own, outside the error watch.
  const ctx = await browser.newContext();
  const wrong = await ctx.newPage();
  const said: string[] = [];
  wrong.on("console", (m) => said.push(m.text()));
  await wrong.goto(`${hostUrl}/pinned-wrong.html`);
  await expect(wrong.locator("#after")).toBeVisible();
  await expect(wrong.getByRole("button")).toHaveCount(0);
  expect(said.some((t) => /integrity/i.test(t))).toBe(true);
  await ctx.close();
});

test("a name that cannot be a name makes no button at all, and breaks nothing", async ({ page: p }) => {
  await p.goto(`${hostUrl}/bad-name.html`);
  await expect(p.locator("#after")).toBeVisible();
  await expect(p.getByRole("button")).toHaveCount(0);
});

test("the frame is served to other websites, and nothing else of ours is", async ({ request }) => {
  const policy = async (path: string) =>
    (await request.get(`${site}${path}`)).headers()["content-security-policy"] ?? "";
  // The send frame, and (as before) a published form, may be framed by any site.
  expect(await policy(`/embed/send/${NAME}`)).toContain("frame-ancestors *");
  expect(await policy(`/@${NAME}/f/intake`)).toContain("frame-ancestors *");
  // Nothing next to them may be: the page, a sub-path of the frame, a name that is not one, the owner app.
  for (const path of [`/@${NAME}`, `/embed/send/${NAME}/more`, "/embed/send/", "/embed/send/a%2Fb", "/app", "/login"])
    expect(await policy(path), path).toContain("frame-ancestors 'none'");
  const frame = await request.get(`${site}/embed/send/${NAME}`);
  expect(frame.headers()["x-frame-options"] ?? "").toBe("");
  expect((await request.get(`${site}/@${NAME}`)).headers()["x-frame-options"]).toBe("DENY");
  const js = await request.get(`${site}/embed/send.js`);
  expect(js.status()).toBe(200);
  expect(js.headers()["content-type"]).toContain("javascript");
  // The script is a static file: no policy of ours, and no nonce, is put on it.
  expect(js.headers()["content-security-policy"]).toBeUndefined();
});
