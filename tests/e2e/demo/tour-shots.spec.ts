/**
 * Screens for the proof deck (/tour): every feature driven as a real person would, on the demo accounts, against
 * QoreChain testnet. Aria Kapoor runs a brand studio; Leaf & Kettle Tea is her client. Steps that move money or
 * create records run once (state in var/tour.json), so a rerun retakes the views without paying twice.
 * Signed-in screens must be captured against the live site, which the demo accounts' API serves:
 *   WEB_URL=https://mizuhiki-app.vercel.app API_URL=<"api" in the site's /deployment.json>
 * Writes PNGs to TOUR_PNG_DIR (default var/tour-png); tools/tour-images.mjs turns them into the deck's images.
 * Run: pnpm --filter @mizuhiki/e2e demo:tour (after demo:seed and demo:content).
 *
 * Three screens stand in for something that is not Mizuhiki's own, and say so in the deck: the plain web page that
 * holds the embedded button (a page written here, served from another address), the Keplr and Leap extensions (a
 * test double that signs with a real key, as the extensions cannot be driven in a test browser), and the terminal
 * (the real output of the real command, set in a terminal-style page).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Browser, BrowserContext, Locator, Page } from "@playwright/test";
import { DENOMS, balanceOf, msgSend, sendTx } from "@mizuhiki/chain";
import { ensurePersona, keplrAccount, personaPhrase, storedPersona, topUp, type KeplrAccount } from "@mizuhiki/testnet";
import { test, expect } from "../specs/fixtures";
import { API, publishCard, restoreInBrowser } from "../specs/owner";

const ROOT = resolve(import.meta.dirname, "../../..");
const OUT = process.env.TOUR_PNG_DIR ?? resolve(ROOT, "var/tour-png");
const STATE = resolve(ROOT, "var/tour.json");
const PASS = "lantern river maple tea";
mkdirSync(OUT, { recursive: true });

type State = Record<string, string | boolean>;
const load = (): State => (existsSync(STATE) ? (JSON.parse(readFileSync(STATE, "utf8")) as State) : {});
const mark = (k: string, v: string | boolean = true) => {
  const s = load();
  s[k] = v;
  writeFileSync(STATE, JSON.stringify(s, null, 2));
};

const DESKTOP = { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1.5 };
const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };

async function context(browser: Browser, phone = false): Promise<BrowserContext> {
  const ctx = await browser.newContext({ ...(phone ? PHONE : DESKTOP), reducedMotion: "reduce" });
  // The development build's corner badge is not part of the product.
  await ctx.addInitScript(() => {
    const s = document.createElement("style");
    s.textContent = "nextjs-portal{display:none!important}";
    document.addEventListener("DOMContentLoaded", () => document.head.appendChild(s));
  });
  return ctx;
}
async function as(browser: Browser, label: string): Promise<Page> {
  const page = await (await context(browser)).newPage();
  await restoreInBrowser(page, personaPhrase(label));
  return page;
}
async function shot(page: Page, name: string, target?: Locator) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(700);
  // A list that was scrolled by a click or a focus is shown from its top, as a person arriving would see it.
  await page.evaluate(() => {
    for (const el of Array.from(document.querySelectorAll<HTMLElement>("nav, aside, nav *"))) el.scrollTop = 0;
  });
  if (target) {
    // A margin around the element, so its own edges and text never touch the frame.
    await target.scrollIntoViewIfNeeded();
    const box = await target.boundingBox();
    if (!box) throw new Error(`${name}: nothing to capture`);
    const m = 28;
    await page.screenshot({
      path: `${OUT}/${name}.png`,
      animations: "disabled",
      fullPage: true,
      clip: {
        x: Math.max(0, box.x - m),
        y: Math.max(0, box.y + (await page.evaluate(() => scrollY)) - m),
        width: box.width + 2 * m,
        height: box.height + 2 * m,
      },
    });
  } else await page.screenshot({ path: `${OUT}/${name}.png`, animations: "disabled" });
}
/**
 * A long section cut to the part worth showing: from one element's top edge (default: the section's own) to another's
 * (default: the section's bottom). The width stays the section's, so it frames like the other screens.
 */
async function shotSpan(page: Page, name: string, section: Locator, from?: Locator, to?: Locator, pad = 12) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(700);
  await section.scrollIntoViewIfNeeded();
  const abs = async (l: Locator) => {
    const b = await l.boundingBox();
    if (!b) throw new Error(`${name}: nothing to capture`);
    return { ...b, y: b.y + (await page.evaluate(() => scrollY)) };
  };
  const box = await abs(section);
  const m = 28;
  // Starting at a heading inside the section, stay close to it so the edge of the box above is not in the frame.
  const top = from ? (await abs(from)).y - pad : box.y - m;
  const bottom = to ? (await abs(to)).y - m / 2 : box.y + box.height + m;
  await page.screenshot({
    path: `${OUT}/${name}.png`,
    animations: "disabled",
    fullPage: true,
    clip: {
      x: Math.max(0, box.x - m),
      y: Math.max(0, top),
      width: box.width + 2 * m,
      height: bottom - Math.max(0, top),
    },
  });
}
/**
 * A dialog framed with a margin of the page behind it, as a person sees it. A dialog the window cuts off gets a taller
 * window first, and the window goes back afterwards. A sheet is never taller than 860 px and scrolls inside itself
 * beyond that: `end` scrolls it to its last part, as a person would to reach what the screen is about.
 */
async function shotDialog(page: Page, name: string, dialog: Locator, opts: { margin?: number; end?: boolean } = {}) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(700);
  const m = opts.margin ?? 28;
  const size = page.viewportSize();
  if (!size) throw new Error(`${name}: no window`);
  let grown = false;
  for (let i = 0; i < 4; i++) {
    const cut = await dialog.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return Math.max(Math.ceil(r.bottom + 28 - innerHeight), Math.ceil(28 - r.top));
    });
    if (cut <= 0) break;
    grown = true;
    await page.setViewportSize({ width: size.width, height: (page.viewportSize() ?? size).height + cut + 40 });
    await page.waitForTimeout(600);
  }
  // A dialog close to the top of the window shows the window's edge behind it, where the blur smears the page: lower it.
  const near = await dialog.evaluate((el) => el.getBoundingClientRect().top);
  if (near < m + 40) {
    grown = true;
    await page.setViewportSize({
      width: size.width,
      height: (page.viewportSize() ?? size).height + 2 * (m + 40 - near),
    });
    await page.waitForTimeout(600);
  }
  if (opts.end)
    await dialog.evaluate((el) => {
      for (const n of [el, ...Array.from(el.querySelectorAll<HTMLElement>("*"))]) {
        const o = getComputedStyle(n).overflowY;
        if ((o === "auto" || o === "scroll") && n.scrollHeight > n.clientHeight + 1) n.scrollTop = n.scrollHeight;
      }
    });
  await page.waitForTimeout(300);
  const box = await dialog.boundingBox();
  if (!box) throw new Error(`${name}: nothing to capture`);
  const now = page.viewportSize() ?? size;
  const x = Math.max(0, box.x - m);
  const y = Math.max(0, box.y - m);
  await page.screenshot({
    path: `${OUT}/${name}.png`,
    animations: "disabled",
    clip: {
      x,
      y,
      width: Math.min(box.width + 2 * m, now.width - x),
      height: Math.min(box.height + 2 * m, now.height - y),
    },
  });
  if (grown) await page.setViewportSize(size);
}
/** The area from one element to another (their union), with a margin: a knot and the digits it was drawn from. */
async function shotBetween(
  page: Page,
  name: string,
  a: Locator,
  b: Locator,
  margin: { top: number; bottom: number } = { top: 18, bottom: 18 },
) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(700);
  await a.scrollIntoViewIfNeeded();
  const [ba, bb] = [await a.boundingBox(), await b.boundingBox()];
  if (!ba || !bb) throw new Error(`${name}: nothing to capture`);
  const scroll = await page.evaluate(() => scrollY);
  const x0 = Math.max(0, Math.min(ba.x, bb.x) - 18);
  const x1 = Math.max(ba.x + ba.width, bb.x + bb.width) + 18;
  const y0 = Math.max(0, scroll + Math.min(ba.y, bb.y) - margin.top);
  const y1 = scroll + Math.max(ba.y + ba.height, bb.y + bb.height) + margin.bottom;
  await page.screenshot({
    path: `${OUT}/${name}.png`,
    animations: "disabled",
    fullPage: true,
    clip: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 },
  });
}
/** The explorer links inside a screen, kept in var/tour.json: the tour page cites the transactions it shows. */
async function recordTx(scope: Locator, key: string) {
  const hrefs = await scope
    .locator("a[href*='/tx/']")
    .evaluateAll((as) => as.map((a) => (a as HTMLAnchorElement).href));
  const hashes = [...new Set(hrefs.map((h) => /\/tx\/([0-9A-Fa-f]{64})/.exec(h)?.[1]?.toUpperCase()).filter(Boolean))];
  if (hashes.length) mark(key, hashes.join(","));
}
const nav = (page: Page, label: string) =>
  page.getByRole("link", { name: label }).filter({ visible: true }).first().click();
async function unlockIfAsked(page: Page) {
  const box = page.getByLabel("Device passphrase");
  if (await box.isVisible().catch(() => false)) {
    await box.fill(PASS);
    await page.getByRole("button", { name: /^Unlock/ }).click();
  }
}
/** A full load of the owner app locks the key: wait for the lock screen or the app, and unlock if asked. */
async function ownerReady(page: Page) {
  const box = page.getByLabel("Device passphrase");
  const nav = page.getByRole("navigation", { name: "Owner sections" }).first();
  await expect(box.or(nav).first()).toBeVisible({ timeout: 60_000 });
  if (await box.isVisible()) {
    await box.fill(PASS);
    await page.getByRole("button", { name: "Unlock" }).click();
  }
  await expect(nav).toBeVisible({ timeout: 60_000 });
}
function pdf(title: string): Buffer {
  const text = `BT /F1 18 Tf 72 720 Td (${title}) Tj ET`;
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  body += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(body);
}

/** The plain page that holds the embedded button: its own stylesheet, and a policy that allows only that, our script and our frame. */
const HOST_CSS = `
*{box-sizing:border-box}
body{margin:0;background:#faf7f2;color:#1d1b19;font:18px/1.6 Georgia,"Times New Roman",serif}
header{display:flex;justify-content:space-between;align-items:baseline;max-width:860px;margin:0 auto;padding:28px 24px;border-bottom:1px solid #ddd5c8}
header b{font-size:20px;letter-spacing:.02em}
header nav{display:flex;gap:22px;font:15px/1 system-ui,sans-serif;color:#5b554c}
main{max-width:860px;margin:0 auto;padding:56px 24px 80px}
.eyebrow{margin:0 0 14px;font:600 13px/1 system-ui,sans-serif;letter-spacing:.12em;text-transform:uppercase;color:#8a6d3b}
h1{margin:0 0 22px;font-size:44px;line-height:1.15;font-weight:600;max-width:20ch}
.lede{margin:0 0 56px;max-width:52ch;color:#4a453e}
section{padding-top:30px;border-top:1px solid #ddd5c8}
h2{margin:0 0 10px;font-size:26px;font-weight:600}
section p{margin:0 0 22px;max-width:54ch;color:#4a453e}
footer{max-width:860px;margin:0 auto;padding:0 24px 40px;font:14px/1 system-ui,sans-serif;color:#8d867b}
`;
const hostPage = (site: string) => `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Aria Kapoor, brand design</title><link rel="stylesheet" href="/site.css"></head>
<body>
<header><b>Aria Kapoor</b><nav><span>Work</span><span>About</span><span>Contact</span></nav></header>
<main>
<p class="eyebrow">Brand design, Bristol</p>
<h1>Identity and packaging for small food and drink studios.</h1>
<p class="lede">I take on four projects a season. Recent work includes the spring tin range for Leaf &amp; Kettle Tea.</p>
<section>
<h2>Send me a brief or a file</h2>
<p>Briefs, signed contracts and brand files can come to me privately. They are sealed in your browser, and only I can open them.</p>
<script src="${site}/embed/send.js" data-name="aria"></script>
</section>
</main>
<footer>Aria Kapoor Studio</footer>
</body>
</html>`;
async function plainSite(site: string): Promise<{ server: Server; url: string }> {
  const csp = `default-src 'none'; script-src ${site}; frame-src ${site}; style-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
  const server = createServer((req, res) => {
    const path = req.url?.split("?")[0] ?? "";
    if (path === "/site.css")
      res.writeHead(200, { "content-type": "text/css", "content-security-policy": csp }).end(HOST_CSS);
    else if (path === "/")
      res
        .writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": csp })
        .end(hostPage(site));
    else res.writeHead(404).end("not found");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}` };
}
/** A command run for real, and its output as the terminal printed it. */
function run(cwd: string, args: string[]): { shown: string; out: string; code: number } {
  const cli = resolve(ROOT, "packages/send/dist/mizuhiki.mjs");
  // One stream, in the order the command wrote it: standard output and standard error as a terminal shows them.
  const r = spawnSync("sh", ["-c", 'exec node "$@" 2>&1', "sh", cli, ...args], { cwd, encoding: "utf8" });
  const quote = (a: string) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
  return {
    shown: ["node", "packages/send/dist/mizuhiki.mjs", ...args].map(quote).join(" "),
    out: r.stdout.replace(/\s+$/, ""),
    code: r.status ?? -1,
  };
}
const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function terminalHtml(runs: { shown: string; out: string; code: number }[]): string {
  const body = runs
    .map(
      (r) =>
        `<div class="cmd"><span class="p">$</span> ${esc(r.shown)}</div><div class="out">${esc(r.out)}</div><div class="exit">exit ${r.code}</div>`,
    )
    .join("");
  return `<!doctype html><meta charset="utf-8"><style>
body{margin:0;padding:36px;background:#fbf4ec;font:15px/1.55 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.win{width:860px;border-radius:14px;overflow:hidden;background:#2a2340;color:#f5eefc;border:3px solid #2a2340;box-shadow:6px 6px 0 #c8b8d9}
.bar{display:flex;align-items:center;gap:8px;padding:11px 16px;background:#3b3258;color:#cdbfe8;font-size:13px}
.dot{width:12px;height:12px;border-radius:50%;background:#e9788c}.dot:nth-child(2){background:#f1c76a}.dot:nth-child(3){background:#8fd1a0}
.bar span{margin-left:10px}
.body{padding:18px 22px 22px}
.cmd{margin-top:14px;color:#fff;word-break:break-word}.cmd:first-child{margin-top:0}
.p{color:#ff9fb8;margin-right:6px}
.out{margin-top:4px;color:#e4d9f4;white-space:pre-wrap;word-break:break-word}
.exit{margin-top:2px;color:#8e80ad;font-size:12.5px}
</style><div class="win"><div class="bar"><i class="dot"></i><i class="dot"></i><i class="dot"></i><span>Terminal</span></div><div class="body">${body}</div></div>`;
}

test.describe.configure({ mode: "serial" });
test.use({ actionTimeout: 120_000 });

test("0 aria's client intake form gets its real choices", async ({ browser }) => {
  test.setTimeout(300_000);
  if (load().intakeChoices) return;
  const aria = await as(browser, "demo-aria");
  await nav(aria, "Forms");
  await aria
    .getByRole("link", { name: /Client intake/ })
    .first()
    .click();
  await aria.getByRole("tab", { name: "Build" }).click();
  const block = (n: number) =>
    aria
      .locator("div")
      .filter({ has: aria.getByLabel(`Question ${n} title`) })
      .filter({ has: aria.getByLabel("Choice 1", { exact: true }) })
      .last();
  for (const [n, labels] of [
    [3, ["Brand identity", "Packaging", "Website", "Print and signage"]],
    [4, ["Under $2,000", "$2,000 to $5,000", "$5,000 to $15,000", "Over $15,000"]],
  ] as const) {
    const b = block(n);
    for (const [i, label] of labels.entries()) {
      const box = b.getByLabel(`Choice ${i + 1}`, { exact: true });
      if (!(await box.isVisible().catch(() => false))) await b.getByRole("button", { name: "Add choice" }).click();
      await b.getByLabel(`Choice ${i + 1}`, { exact: true }).fill(label);
    }
  }
  // A form that already carries these choices (as the live one does) has nothing to publish: the button stays off.
  const publish = aria.getByRole("button", { name: /Publish changes/ });
  if (await publish.isEnabled()) await publish.click();
  await expect(aria.getByText("Published", { exact: true }).first()).toBeVisible({ timeout: 120_000 });
  await aria.context().close();
  mark("intakeChoices");
});

test("1 the page", async ({ browser }) => {
  test.setTimeout(300_000);
  for (const phone of [false, true]) {
    const page = await (await context(browser, phone)).newPage();
    await page.goto("/@aria");
    await expect(page.getByText(/checked on QoreChain just now/)).toBeVisible({ timeout: 60_000 });
    await shot(page, phone ? "page-phone" : "page-desktop");
    if (phone) {
      // The foot of every public page: the knot of the owner's key, drawn here from what QoreChain holds, and the
      // switch that turns the high-contrast theme on without an account.
      const line = page.locator('svg[data-knot][aria-label^="Knot of @aria\'s signing key"]');
      await expect(line).toHaveCount(1);
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await page.waitForTimeout(800);
      await shot(page, "page-foot");
      const switchEl = page.getByRole("switch", { name: "High contrast" });
      await switchEl.click();
      await expect(switchEl).toHaveAttribute("aria-checked", "true");
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.waitForTimeout(600);
      await shot(page, "page-contrast");
    }
    await page.context().close();
  }
});

test("2 a sealed message, and the knot that follows it", async ({ browser }) => {
  test.setTimeout(600_000);
  if (!load().message) {
    const v = await (await context(browser)).newPage();
    await v.goto("/@aria/message");
    const sheet = v.getByRole("dialog", { name: "Send Aria something private" });
    await sheet
      .getByLabel("Message")
      .fill("Final logo files attached. Could the tea-leaf mark go on the tin lid as well?");
    await sheet
      .locator('input[type="file"]')
      .setInputFiles({ name: "leaf-kettle-logo-final.pdf", mimeType: "application/pdf", buffer: pdf("Logo, final") });
    await expect(sheet.getByText("leaf-kettle-logo-final.pdf")).toBeVisible();
    await shotDialog(v, "message-1-write", sheet);
    await sheet.getByRole("button", { name: "Next" }).click();
    await sheet.getByLabel("Your name or how to reach you (optional)").fill("Leaf & Kettle Tea");
    await shotDialog(v, "message-2-who", sheet);
    await sheet.getByRole("button", { name: "Seal and send" }).click();
    const done = v.getByRole("dialog", { name: "Sealed for Aria" });
    await expect(done).toBeVisible({ timeout: 180_000 });
    const receiptKnot = done.locator("svg[data-knot]");
    await expect(receiptKnot).toHaveCount(1);
    // The knot ties itself on the receipt: wait for the cords to stop, then take the picture.
    await expect
      .poll(() =>
        receiptKnot.evaluate((el) => el.getAnimations({ subtree: true }).every((a) => a.playState === "finished")),
      )
      .toBe(true);
    await shotDialog(v, "message-3-sealed", done, { end: true });
    // The knot and the digits it was drawn from, as the sender reads them.
    await shotBetween(v, "knot-1-receipt", receiptKnot, done.getByText(/^([0-9a-f]{8} ){7}[0-9a-f]{8}$/), {
      top: 14,
      bottom: 8,
    });
    mark("knotDigits", ((await done.innerText()).match(/([0-9a-f]{8} ){7}[0-9a-f]{8}/)?.[0] ?? "").replace(/ /g, ""));
    await v.context().close();
    mark("message");
  }
  const aria = await as(browser, "demo-aria");
  await nav(aria, "Inbox");
  await aria.waitForURL("**/app/inbox**");
  await aria.getByRole("button", { name: "Messages", exact: true }).click();
  const list = aria.getByRole("region", { name: "Inbox list" });
  // The newest item is the message sent above; it opens on this device.
  await list
    .getByRole("button", { name: /Sealed · tap to open/ })
    .first()
    .click();
  const item = aria.getByRole("region", { name: "Opened item" });
  await expect(item.getByText(/tea-leaf mark/)).toBeVisible({ timeout: 90_000 });
  await shot(aria, "message-4-opened");
  // The same knot and the same digits, now on Aria's own device.
  const knot = item.locator("svg[data-knot]");
  await expect(knot).toHaveCount(1);
  const digits = (load().knotDigits as string | undefined) ?? "";
  if (digits) await expect(item.getByText(digits.replace(/(.{8})/g, "$1 ").trim())).toBeVisible();
  await shotBetween(aria, "knot-2-opened", knot, item.getByText(/^([0-9a-f]{8} ){7}[0-9a-f]{8}$/));
  await aria.context().close();
  // The key's own knot, on the page and in the proof page's key card: drawn by the visitor's browser from what QoreChain holds.
  const v = await (await context(browser)).newPage();
  await v.goto("/@aria");
  const key = v.locator('svg[data-knot][aria-label^="Knot of @aria\'s signing key"]');
  await expect(key).toHaveCount(1, { timeout: 90_000 });
  await shotBetween(v, "knot-3-key", key, v.locator("code").filter({ hasText: /^[0-9A-F]{4}( [0-9A-F]{4}){3}$/ }));
  await v.context().close();
});

test("3 a reply to someone who sent anonymously", async ({ browser }) => {
  test.setTimeout(900_000);
  if (load().reply) return;
  const text =
    "Hello! I saw the tea tins you made for Leaf & Kettle. Do you have room for a packaging project this spring?";
  const answer =
    "Yes, I do: I can start in the second week of March. Send me a short brief through the intake form on my page and I will come back with a plan and a price.";
  // A visitor with no account, in a browser of their own: anonymous is the default, and with it a private reply link.
  const v = await (await context(browser)).newPage();
  await v.goto("/@aria/message");
  const sheet = v.getByRole("dialog", { name: "Send Aria something private" });
  await sheet.getByLabel("Message").fill(text);
  await sheet.getByRole("button", { name: "Next" }).click();
  await expect(sheet.getByRole("radio", { name: /Anonymous/ })).toHaveAttribute("aria-checked", "true");
  await expect(sheet.getByRole("switch", { name: /Let Aria reply to me/ })).toHaveAttribute("aria-checked", "true");
  await shotDialog(v, "replies-1-who", sheet);
  await sheet.getByRole("button", { name: "Seal and send" }).click();
  const done = v.getByRole("dialog", { name: "Sealed for Aria" });
  await expect(done.getByText("Stored for Aria, sealed.")).toBeVisible({ timeout: 180_000 });
  const card = done.getByRole("region", { name: "Your private status link" });
  const link = (await card.getByTestId("status-link").innerText()).trim();
  expect(link).toMatch(/\/status\/[0-9a-f]{32}#k=/);
  await card
    .getByRole("button", { name: "Copy link" })
    .click()
    .catch(() => undefined);
  await shotDialog(v, "replies-2-link", done);
  // Aria finds it in her inbox and answers; the answer is sealed to a key only the sender holds.
  const aria = await as(browser, "demo-aria");
  await nav(aria, "Inbox");
  await aria.waitForURL("**/app/inbox**");
  await aria.getByRole("button", { name: "Messages", exact: true }).click();
  const list = aria.getByRole("region", { name: "Inbox list" });
  const detail = aria.getByRole("region", { name: "Opened item" });
  await expect(async () => {
    const shown = list.getByRole("button", { name: new RegExp(text.slice(0, 24)) });
    if ((await shown.count()) === 0)
      await list
        .getByRole("button", { name: /Anonymous.*Sealed · tap to open/ })
        .first()
        .click();
    else await shown.first().click();
    await expect(detail.getByText(text)).toBeVisible({ timeout: 10_000 });
  }).toPass({ timeout: 180_000 });
  await expect(detail.getByText(/They left a private link, so you can still answer/)).toBeVisible();
  await detail.getByRole("button", { name: "Reply sealed" }).click();
  const reply = aria.getByRole("dialog", { name: "Reply to the sender" });
  await expect(reply.getByText(/Your reply is sealed to a key only they hold/)).toBeVisible();
  await reply.getByLabel("Your reply").fill(answer);
  await shotDialog(aria, "replies-3-reply", reply);
  await reply.getByRole("button", { name: "Seal and reply" }).click();
  const sent = aria.getByRole("dialog", { name: "Sealed and sent" });
  await expect(sent).toBeVisible({ timeout: 180_000 });
  await sent.getByRole("button", { name: "Done" }).click();
  await expect(detail.getByText(/You replied/)).toBeVisible({ timeout: 60_000 });
  await aria.context().close();
  await v.context().close();
  // The sender opens their private link later, on their phone: the reply is there, from the account the chain names.
  const st = await (await context(browser, true)).newPage();
  await st.goto(link);
  await expect(st.getByText(answer)).toBeVisible({ timeout: 120_000 });
  await expect(st.getByText("Verified", { exact: true })).toBeVisible({ timeout: 90_000 });
  await expect(st.getByRole("heading", { name: "Your message to @aria" })).toBeVisible({ timeout: 60_000 });
  await st.waitForTimeout(1200);
  await shot(st, "replies-4-status");
  await st.context().close();
  mark("reply");
});

test("4 seal to @aria from anywhere: a plain web page, and the command line", async ({ browser }) => {
  test.setTimeout(600_000);
  if (load().anywhere) return;
  const site = new URL(process.env.WEB_URL ?? "http://localhost:3000").origin;
  const { server, url } = await plainSite(site);
  try {
    const ctx = await browser.newContext({
      viewport: { width: 1100, height: 760 },
      deviceScaleFactor: 1.5,
      reducedMotion: "reduce",
    });
    const p = await ctx.newPage();
    // Anything the page's own policy blocks, in the page and in the frame, would show here.
    await p.addInitScript(() => {
      const w = window as unknown as { __csp: string[] };
      w.__csp = [];
      document.addEventListener("securitypolicyviolation", (e) =>
        w.__csp.push(`${e.violatedDirective} ${e.blockedURI}`),
      );
    });
    await p.goto(url);
    const button = p.getByRole("button", { name: "Send a private message" });
    await expect(button).toBeVisible({ timeout: 60_000 });
    await shot(p, "embed-1-button");
    await button.click();
    const f = p.frameLocator('iframe[title^="Send @"]');
    await expect(f.getByRole("heading", { name: "Send Aria something private" })).toBeVisible({ timeout: 90_000 });
    await expect(f.getByText("Sealed on this device, in this frame")).toBeVisible();
    await f
      .getByRole("textbox", { name: "Message" })
      .fill(
        "Hello Aria, here is the brief for our summer range. The deadline for the first proofs is the end of June.",
      );
    await f.getByLabel("Your name or how to reach you (optional)").fill("Dana Reyes, dana@reyes-studio.example");
    await f
      .locator('input[type="file"]')
      .setInputFiles({ name: "summer-brief.pdf", mimeType: "application/pdf", buffer: pdf("Summer range, brief") });
    await expect(f.getByText("summer-brief.pdf")).toBeVisible();
    await shot(p, "embed-2-compose");
    await f.getByRole("button", { name: "Seal and send" }).click();
    await expect(f.getByText("Stored for Aria, sealed.")).toBeVisible({ timeout: 180_000 });
    await expect(f.getByText("On both QoreChain nodes at block")).toBeVisible();
    await p.setViewportSize({ width: 1100, height: 1180 });
    await p.mouse.move(40, 40);
    await p.waitForTimeout(1500);
    await shot(p, "embed-3-receipt");
    const violations: string[] = [];
    for (const fr of p.frames())
      violations.push(...(await fr.evaluate(() => (window as unknown as { __csp?: string[] }).__csp ?? [])));
    expect(violations, "the page's policy blocked nothing").toEqual([]);
    await ctx.close();
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }

  // The command line, run for real against the live API: what it checks, what it seals, and a refusal.
  const dir = mkdtempSync(join(tmpdir(), "mizuhiki-cli-"));
  writeFileSync(join(dir, "contract.pdf"), pdf("Contract, signed"));
  const runs = [
    run(dir, ["check", "@aria"]),
    run(dir, ["send", "@aria", "./contract.pdf", "--message", "Signed copy attached"]),
    run(dir, ["check", "@nobody-here"]),
  ];
  expect(runs.map((r) => r.code)).toEqual([0, 0, 3]);
  expect(runs[1]?.out).toContain("Sealed for Aria Kapoor (@aria). Only they can open it.");
  const page = await (await context(browser)).newPage();
  await page.setContent(terminalHtml(runs));
  await shot(page, "cli-1-send", page.locator(".win"));
  await page.context().close();
  mark("anywhere");
});

test("5 paying with a sealed note", async ({ browser }) => {
  test.setTimeout(600_000);
  if (load().pay) return;
  const v = await as(browser, "demo-client-leaf");
  await v.goto("/@aria/pay");
  const sheet = v.getByRole("dialog", { name: "Pay Aria" });
  await sheet.getByLabel("Amount").fill("12");
  await sheet.getByLabel("Note to Aria (optional)").fill("Rush fee for the print proofs. Thank you!");
  await shotDialog(v, "pay-1-amount", sheet);
  await sheet.getByRole("button", { name: /Continue · 12 fUSD/ }).click();
  await unlockIfAsked(v);
  // The ways to pay: the wallet on this device, QOR swapped into the dollars due, a Keplr or Leap account, or any wallet.
  await expect(sheet.getByRole("radio", { name: /Pay with QOR/ })).toBeVisible();
  await shotDialog(v, "pay-2-methods", sheet);
  await sheet.getByRole("radio", { name: /Pay with my Mizuhiki wallet/ }).click();
  const review = v.getByRole("dialog", { name: "Review" });
  await expect(review.getByRole("button", { name: "Pay 12 fUSD" })).toBeEnabled({ timeout: 60_000 });
  await expect(review.getByText("Working it out")).toHaveCount(0, { timeout: 60_000 });
  // The sheet behind settles first: a picture taken in the instant it changes shows it half-drawn.
  await v.waitForTimeout(1500);
  await shotDialog(v, "pay-3-review", review);
  await review.getByRole("button", { name: "Pay 12 fUSD" }).click();
  const paid = v.getByRole("dialog", { name: "Paid Aria" });
  await expect(paid.getByText("Paid Aria 12 fUSD.")).toBeVisible({ timeout: 180_000 });
  await shotDialog(v, "pay-4-paid", paid, { end: true });
  await recordTx(paid, "payTx");
  await v.context().close();
  mark("pay");
});

/** A person with a Mizuhiki account that holds test QOR and no dollars pays Aria: the QOR is swapped into the dollars due. */
test("6 paying with only QOR", async ({ browser }) => {
  test.setTimeout(600_000);
  if (load().qorPay) return;
  const payer = await ensurePersona("pay-swap-phone", { minQor: 60n });
  const left = await balanceOf(payer.address, DENOMS.fUSD.denom);
  const ariaAddress = storedPersona("demo-aria")?.address;
  if (!ariaAddress) throw new Error("the demo account demo-aria is not on this machine");
  // Any dollars the account was left holding go to the payee first, so that it pays with QOR alone.
  if (left > 0n) await sendTx(payer, [msgSend(payer.address, ariaAddress, DENOMS.fUSD.denom, left)], "mzk:test-clear");
  await publishCard(payer);
  const v = await (await context(browser)).newPage();
  await restoreInBrowser(v, payer.phrase);
  await v.goto("/@aria/pay");
  const sheet = v.getByRole("dialog", { name: "Pay Aria" });
  await sheet.getByLabel("Amount").fill("5");
  await sheet.getByLabel("Note to Aria (optional)").fill("Thank you for the quick turnaround on the proofs.");
  await sheet.getByRole("button", { name: /Continue · 5 fUSD/ }).click();
  await sheet.getByRole("radio", { name: /Pay with QOR/ }).click();
  await sheet.getByLabel("Device passphrase").fill(PASS);
  await sheet.getByRole("button", { name: "Unlock my wallet" }).click();
  const review = v.getByRole("dialog", { name: "Review" });
  await expect(review.getByText("You buy")).toBeVisible({ timeout: 90_000 });
  await expect(review.getByText(/1 fUSD = \d+\.\d{4} QOR/)).toBeVisible();
  await expect(
    review.getByText("The whole payment stops, with nothing sent, if the price goes past this."),
  ).toBeVisible();
  await expect(review.getByRole("button", { name: "Swap and pay 5 fUSD" })).toBeEnabled({ timeout: 60_000 });
  await shotDialog(v, "qor-1-review", review);
  await review.getByRole("button", { name: "Swap and pay 5 fUSD" }).click();
  const paid = v.getByRole("dialog", { name: "Paid Aria" });
  await expect(paid.getByText("Paid Aria 5 fUSD.")).toBeVisible({ timeout: 180_000 });
  await expect(paid.getByText(/^[\d.]+ QOR → 5 fUSD$/)).toBeVisible();
  await shotDialog(v, "qor-2-paid", paid, { end: true });
  await recordTx(paid, "qorPayTx");
  await v.context().close();
  mark("qorPay");
});

/** `window.keplr` and `window.leap` in a context: a stand-in that signs with a real key in Node; the page only asks. */
async function installExtensions(ctx: BrowserContext, k: KeplrAccount) {
  const unhex = (h: string) => Uint8Array.from(h.match(/../g)?.map((x) => parseInt(x, 16)) ?? []);
  await ctx.exposeFunction("__extSign", (body: string, auth: string, chainId: string, accountNumber: string) =>
    k.signDoc({ bodyBytes: unhex(body), authInfoBytes: unhex(auth), chainId, accountNumber: BigInt(accountNumber) }),
  );
  await ctx.addInitScript(
    ({ address, pubKeyHex }) => {
      const hex = (u: Uint8Array) => Array.from(u, (b) => b.toString(16).padStart(2, "0")).join("");
      const pub = Uint8Array.from((pubKeyHex.match(/../g) ?? []).map((x) => parseInt(x, 16)));
      const w = window as unknown as Record<string, unknown>;
      const wallet = {
        enable: () => Promise.resolve(),
        experimentalSuggestChain: () => Promise.resolve(),
        getKey: () => Promise.resolve({ name: "Test account", algo: "secp256k1", pubKey: pub, bech32Address: address }),
        signDirect: async (
          chainId: string,
          _signer: string,
          doc: { bodyBytes: Uint8Array; authInfoBytes: Uint8Array; accountNumber: bigint },
        ) => {
          const sign = w.__extSign as (b: string, a: string, c: string, n: string) => Promise<string>;
          const signature = await sign(hex(doc.bodyBytes), hex(doc.authInfoBytes), chainId, String(doc.accountNumber));
          return {
            signed: { bodyBytes: doc.bodyBytes, authInfoBytes: doc.authInfoBytes, chainId },
            signature: { pub_key: { type: "tendermint/PubKeySecp256k1", value: "" }, signature },
          };
        },
      };
      w.keplr = wallet;
      w.leap = wallet;
    },
    { address: k.session.address, pubKeyHex: Buffer.from(k.session.pubkey).toString("hex") },
  );
}

test("7 Keplr and Leap: the option in a pay sheet, and the one-time setup", async ({ browser }) => {
  test.setTimeout(300_000);
  const k = keplrAccount("tour-keplr");
  // The account needs test QOR on QoreChain for the network fee before it can set up (see the faucet notice otherwise).
  await topUp(k.session.address, DENOMS.QOR.denom, 30_000_000n, "tour-keplr");
  const ctx = await browser.newContext({ ...DESKTOP, reducedMotion: "reduce" });
  await installExtensions(ctx, k);
  const v = await ctx.newPage();
  await v.goto("/@aria/pay");
  const sheet = v.getByRole("dialog", { name: "Pay Aria" });
  await sheet.getByLabel("Amount").fill("5");
  await sheet.getByRole("button", { name: /Continue · 5 fUSD/ }).click();
  const keplr = sheet.getByRole("radio", { name: /Pay with Keplr/ });
  await expect(keplr).toBeVisible();
  await expect(sheet.getByRole("radio", { name: /Pay with Leap/ })).toBeVisible();
  await shotDialog(v, "wallet-1-methods", sheet);
  await keplr.click();
  await expect(sheet.getByText("One-time setup for post-quantum protection")).toBeVisible({ timeout: 90_000 });
  await shotDialog(v, "wallet-2-setup", sheet, { end: true });
  await ctx.close();
});

test("8 the shop: buy, the seller's device seals it, the buyer opens it", async ({ browser }) => {
  test.setTimeout(900_000);
  const v = await as(browser, "demo-client-leaf");
  let ref = load().shopRef as string | undefined;
  if (!ref) {
    await v.goto("/@aria?tab=shop");
    await expect(v.getByText("Brand starter kit").first()).toBeVisible({ timeout: 60_000 });
    await shot(v, "shop-1-tab");
    await v
      .getByRole("link", { name: /Brand starter kit/ })
      .first()
      .click();
    await v.waitForURL(/\/@aria\/p\//);
    await expect(v.getByText(/This really is @aria's product, checked on/)).toBeVisible({ timeout: 60_000 });
    await shot(v, "shop-2-product");
    await v
      .locator("aside[aria-label='Buy']")
      .getByRole("button")
      .filter({ hasText: /I want this/ })
      .first()
      .click();
    await v.waitForURL(/\/@aria\/checkout/);
    await v.getByRole("radio", { name: /My Mizuhiki account/ }).click();
    await unlockIfAsked(v);
    await v.getByRole("radio", { name: /Pay with my Mizuhiki wallet/ }).click();
    await v.getByRole("button", { name: /^Pay 24 fUSD/ }).click();
    await v.waitForURL(/\/library\/[A-Za-z0-9_-]{22}/, { timeout: 180_000 });
    ref = /library\/([A-Za-z0-9_-]{22})/.exec(v.url())?.[1] ?? "";
    mark("shopRef", ref);
    await v.waitForTimeout(1500);
    await shot(v, "shop-4-waiting");
    await recordTx(v.locator("body"), "shopTx");
  }
  // The seller's open dashboard seals the key to the buyer.
  const aria = await as(browser, "demo-aria");
  await nav(aria, "Shop");
  await aria.getByRole("tab", { name: /Sales/ }).click();
  await expect
    .poll(async () => ((await (await fetch(`${API}/orders/${ref}`)).json()) as { status: string }).status, {
      timeout: 300_000,
      intervals: [3000],
    })
    .toBe("delivered");
  await aria.reload();
  await ownerReady(aria);
  await aria.getByRole("tab", { name: /Sales/ }).click();
  await expect(aria.getByText("@leaf.kettle").first()).toBeVisible({ timeout: 60_000 });
  await shot(aria, "shop-5-sales");
  await aria.context().close();
  await v.goto(`/library/${ref}`);
  const opened = v.getByText(/logo files, a colour and type sheet/);
  const open = v.getByRole("button", { name: "Open it" });
  const box = v.getByLabel("Device passphrase");
  await expect(opened.or(open).or(box).first()).toBeVisible({ timeout: 120_000 });
  if (await box.isVisible()) {
    await box.fill(PASS);
    await v.getByRole("button", { name: "Unlock" }).click();
  }
  await expect(opened.or(open).first()).toBeVisible({ timeout: 120_000 });
  if (await open.isVisible()) await open.click();
  await expect(opened).toBeVisible({ timeout: 90_000 });
  await shot(v, "shop-6-opened");
  // The checkout as a buyer sees it before paying, with the network fee worked out. Nothing is bought here.
  await v.goto("/@aria/p/brand-starter-kit");
  await v
    .locator("aside[aria-label='Buy']")
    .getByRole("button")
    .filter({ hasText: /I want this/ })
    .first()
    .click();
  await v.waitForURL(/\/@aria\/checkout/);
  await v.getByRole("radio", { name: /My Mizuhiki account/ }).click();
  await unlockIfAsked(v);
  await v.getByRole("radio", { name: /Pay with my Mizuhiki wallet/ }).click();
  const fee = v.getByText(/^About [\d.]+ QOR, paid by you$/);
  await expect(fee).toBeVisible({ timeout: 90_000 });
  // A taller window, so the order, who opens it and the payment are on one screen.
  await v.setViewportSize({ width: 1440, height: 1700 });
  await v.evaluate(() => window.scrollTo(0, 0));
  await shot(v, "shop-3-checkout");
  await v.context().close();
});

test("9 an invoice: sent sealed, paid from the inbox, marked paid from the chain", async ({ browser }) => {
  test.setTimeout(900_000);
  const aria = await as(browser, "demo-aria");
  await nav(aria, "Invoices");
  await aria.waitForURL("**/app/invoices");
  if (!load().invoice) {
    // Aria writes the client an invoice for the extra work, sealed to her client's key as well as her own.
    await aria.getByRole("link", { name: "New invoice" }).first().click();
    await aria.getByRole("button", { name: "A Mizuhiki @name" }).click();
    await aria.getByLabel("Their @name").fill("leaf.kettle");
    await aria.getByLabel("Their business name (optional)").click();
    await expect(aria.getByText("@leaf.kettle is on Mizuhiki. The invoice is sealed to their key too.")).toBeVisible();
    await aria.getByLabel("Their business name (optional)").fill("Leaf & Kettle Tea");
    await aria.getByLabel("Item 1 name").fill("Tea-leaf mark on the tin lids");
    await aria.getByLabel("Price (fUSD)").first().fill("40");
    await aria.getByRole("button", { name: "Add item" }).click();
    await aria.getByLabel("Item 2 name").fill("Rush print proofs");
    await aria.getByLabel("Price (fUSD)").nth(1).fill("12");
    await aria.getByLabel("Message to customer").fill("Thank you for the quick sign-off on the lids.");
    await expect(aria.getByText("Draft saved, sealed")).toBeVisible({ timeout: 30_000 });
    await aria.getByRole("button", { name: "Send", exact: true }).click();
    const share = aria.getByRole("dialog", { name: /Invoice #\d{4} is ready/ });
    await share.getByRole("button", { name: "Send to @leaf.kettle" }).click();
    await expect(share.getByRole("button", { name: "Sent" })).toBeVisible({ timeout: 120_000 });
    await share.getByRole("button", { name: "Done" }).click();
    await nav(aria, "Invoices");
    await aria.waitForURL("**/app/invoices");
    // The "Sent" notice goes away on its own.
    await expect(aria.getByText("Sent to their inbox, sealed")).toHaveCount(0, { timeout: 15_000 });
  }
  await expect(aria.getByRole("row", { name: /Leaf & Kettle Tea/ }).first()).toBeVisible({ timeout: 60_000 });
  if (!load().invoice) await shot(aria, "invoice-1-list");
  if (!load().invoice) {
    const v = await as(browser, "demo-client-leaf");
    await nav(v, "Inbox");
    await v
      .getByRole("region", { name: "Inbox list" })
      .getByRole("button", { name: /Invoice.*@aria/ })
      .first()
      .click();
    const item = v.getByRole("region", { name: "Opened item" });
    await expect(item.getByText("Verified: @aria")).toBeVisible({ timeout: 60_000 });
    await shot(v, "invoice-2-inbox");
    await item.getByRole("link", { name: "Open the invoice" }).click();
    await expect(v.getByText("This invoice really is from @aria, checked on QoreChain just now")).toBeVisible({
      timeout: 60_000,
    });
    await shot(v, "invoice-3-invoice");
    await v.getByRole("button", { name: /^Pay #\d{4}$/ }).click();
    const sheet = v.getByRole("dialog", { name: /Pay invoice #\d{4}/ });
    await sheet.getByRole("radio", { name: /Pay with my Mizuhiki wallet/ }).click();
    await unlockIfAsked(v);
    const review = v.getByRole("dialog", { name: "Review" });
    await review.getByRole("button", { name: /^Pay 52 fUSD/ }).click();
    const paid = v.getByRole("dialog", { name: "Paid Aria" });
    await expect(paid.getByText("Paid Aria 52 fUSD.")).toBeVisible({ timeout: 180_000 });
    await recordTx(paid, "invoiceTx");
    await v.context().close();
    mark("invoice");
  }
  await expect(
    aria
      .getByRole("row", { name: /Leaf & Kettle Tea/ })
      .first()
      .getByText("Paid", { exact: true }),
  ).toBeVisible({ timeout: 180_000 });
  await shot(aria, "invoice-5-paid");
  await aria.context().close();
});

test("10 a form and a file request from the page", async ({ browser }) => {
  test.setTimeout(900_000);
  const v = await (await context(browser)).newPage();
  if (!load().form) {
    await v.goto("/@aria");
    await v
      .getByRole("button", { name: /Client intake/ })
      .first()
      .click();
    await v.getByRole("button", { name: "Start" }).click();
    await shot(v, "form-1-question");
    // Answer every question the template asks, as a client would, until the form is sent.
    const answers = [
      "Leaf & Kettle Tea",
      "hello@leafkettle.co",
      "A spring packaging refresh for three tea tins, with the leaf mark on every lid.",
      "https://leafkettle.co",
    ];
    for (let i = 0; i < 25; i++) {
      if (await v.getByText("Your answers are sealed and stored", { exact: false }).isVisible()) break;
      const submit = v.getByRole("button", { name: "Submit" });
      const box = v
        .locator(
          "input[type=text]:visible, input[type=email]:visible, input[type=url]:visible, input[type=tel]:visible, input[type=date]:visible, input[type=number]:visible, textarea:visible",
        )
        .first();
      const choice = v.getByRole("radio").or(v.getByRole("checkbox")).filter({ visible: true }).first();
      if (await box.isVisible().catch(() => false)) {
        const type = await box.getAttribute("type");
        await box.fill(
          type === "email"
            ? "hello@leafkettle.co"
            : type === "url"
              ? "https://leafkettle.co"
              : type === "tel"
                ? "+44 20 7946 0000"
                : type === "date"
                  ? new Date(Date.now() + 42 * 86_400_000).toISOString().slice(0, 10)
                  : type === "number"
                    ? "1500"
                    : (answers.shift() ?? "Thank you."),
        );
      } else if (await choice.isVisible().catch(() => false)) await choice.click();
      if (i === 2) await shot(v, "form-2-answer");
      if (await submit.isVisible().catch(() => false)) {
        await submit.click();
        break;
      } else await v.getByRole("button", { name: /^OK/ }).filter({ visible: true }).first().click();
      await v.waitForTimeout(500);
    }
    await expect(v.getByText("Your answers are sealed and stored", { exact: false })).toBeVisible({ timeout: 120_000 });
    await shot(v, "form-3-sent");
    mark("form");
  }
  // The first questions as a client sees them, with the real choices. Nothing is submitted here.
  await v.goto("/@aria");
  await v
    .getByRole("button", { name: /Client intake/ })
    .first()
    .click();
  await v.getByRole("button", { name: "Start" }).click();
  await v.getByRole("textbox", { name: "What's your name?" }).fill("Leaf & Kettle Tea");
  await shot(v, "form-1-question");
  await v.getByRole("button", { name: /^OK/ }).filter({ visible: true }).first().click();
  await v.getByRole("textbox", { name: "Company" }).fill("Leaf & Kettle Tea Co.");
  await v.getByRole("button", { name: /^OK/ }).filter({ visible: true }).first().click();
  await v.getByRole("checkbox", { name: /Packaging/ }).click();
  await v.getByRole("checkbox", { name: /Print and signage/ }).click();
  await shot(v, "form-2-answer");
  if (!load().request) {
    await v.goto("/@aria");
    await v
      .getByRole("button", { name: /Signed contract and brand assets/ })
      .first()
      .click();
    await v.getByLabel("Choose files to upload").setInputFiles([
      { name: "contract-signed.pdf", mimeType: "application/pdf", buffer: pdf("Contract, signed") },
      { name: "brand-photos.pdf", mimeType: "application/pdf", buffer: pdf("Brand photos") },
    ]);
    const sheet = v.getByRole("dialog", { name: /Upload files for/ });
    await sheet.getByRole("button", { name: "Next" }).click();
    await sheet.getByLabel("Your name").fill("Leaf & Kettle Tea");
    await shotDialog(v, "request-1-upload", sheet);
    await sheet.getByRole("button", { name: "Seal and send" }).click();
    const sealed = v.getByRole("dialog", { name: /Sealed for/ });
    await expect(sealed).toBeVisible({ timeout: 180_000 });
    await shotDialog(v, "request-2-sealed", sealed, { end: true });
    mark("request");
  }
  await v.context().close();
  const aria = await as(browser, "demo-aria");
  await nav(aria, "Forms");
  await aria
    .getByRole("link", { name: /Client intake/ })
    .first()
    .click();
  await aria.getByRole("tab", { name: "Results" }).click();
  await expect(aria.getByText("Leaf & Kettle Tea").first()).toBeVisible({ timeout: 90_000 });
  await aria.waitForTimeout(2500);
  await shot(aria, "form-4-results");
  await nav(aria, "File requests");
  await aria.waitForURL("**/app/requests");
  await aria.getByText("Signed contract and brand assets").first().click();
  await expect(aria.getByText("contract-signed.pdf").first()).toBeVisible({ timeout: 90_000 });
  await shot(aria, "request-3-received");
  await aria.context().close();
});

test("11 rooms, passes and capsules", async ({ browser }) => {
  test.setTimeout(600_000);
  // The demo room, pass and capsule are the ones the accounts hold now (a contract release re-creates rooms and capsules),
  // so they are found by what the lists show, not by an id written down earlier.
  const aria = await as(browser, "demo-aria");
  await nav(aria, "Rooms");
  await aria.getByRole("link", { name: /Spring launch/ }).click();
  await aria.waitForURL(/\/app\/rooms\/[0-9a-f]{20,}/);
  await expect(aria.getByRole("article").filter({ hasText: "Photos for the shoot are in Files now." })).toBeVisible({
    timeout: 90_000,
  });
  await shot(aria, "room-1-chat");
  await nav(aria, "Passes");
  await aria.locator('a[href^="/app/passes/pass_"]').first().click();
  await expect(aria.getByText(/@mila\.cpa/).first()).toBeVisible({ timeout: 60_000 });
  await shot(aria, "pass-1-detail");
  await nav(aria, "Capsules");
  await aria.locator('a[href^="/app/capsules/"]:not([href$="/new"])').first().click();
  await expect(aria.getByText("For the family").first()).toBeVisible({ timeout: 60_000 });
  await expect(aria.getByText("Confirm your plan")).toBeVisible({ timeout: 60_000 });
  await aria.waitForTimeout(4000);
  await shot(aria, "capsule-1-detail");
  await aria.context().close();
  const mila = await as(browser, "demo-mila");
  await nav(mila, "Passes");
  await mila.getByRole("tab", { name: /Shared with me/ }).click();
  await mila.locator('a[href^="/app/passes/pass_"]').first().click();
  await expect(mila.getByText(/@aria/).first()).toBeVisible({ timeout: 60_000 });
  // The pass opens what it covers from two QoreChain nodes first: wait for the list, not the skeleton.
  await expect(
    mila
      .locator("section")
      .filter({ has: mila.getByRole("heading", { name: "What this pass covers" }) })
      .getByRole("button")
      .first(),
  ).toBeVisible({ timeout: 90_000 });
  await shot(mila, "pass-2-accountant");
  await mila.context().close();
  const rohan = await as(browser, "demo-rohan");
  await rohan.goto("/app/capsules?tab=guard");
  await ownerReady(rohan);
  await expect(rohan.getByText(/From @aria/).first()).toBeVisible({ timeout: 60_000 });
  await shot(rohan, "capsule-2-guardian");
  await rohan.context().close();
});

test("12 proofs, the owner app and the spare key", async ({ browser }) => {
  test.setTimeout(600_000);
  const aria = await as(browser, "demo-aria");
  await aria.waitForTimeout(1500);
  await shot(aria, "app-1-blocks");
  for (const [label, url, name] of [
    ["Design", "**/app/design", "app-2-design"],
    ["Insights", "**/app/insights", "app-3-insights"],
    ["Proofs", "**/app/proof", "proof-1-list"],
  ] as const) {
    await nav(aria, label);
    await aria.waitForURL(url);
    await aria.waitForTimeout(2500);
    await shot(aria, name);
  }
  await aria.goto("/app/spare-key");
  await ownerReady(aria);
  // Aria saves her spare-key sheet here, as the page asks; the first item ticks.
  const sheetButton = aria.getByRole("button", { name: /Download the sheet|Download it again/ });
  await expect(sheetButton).toBeVisible({ timeout: 60_000 });
  if ((await sheetButton.innerText()).includes("Download the sheet")) {
    await sheetButton.click();
    await aria.getByLabel("Device passphrase").fill(PASS);
    const download = aria.waitForEvent("download");
    await aria.getByRole("button", { name: "Make the sheet" }).click();
    await (await download).delete();
  }
  await expect(aria.getByText(/^Saved \d/)).toBeVisible({ timeout: 60_000 });
  await aria.evaluate(() => window.scrollTo(0, 0));
  await aria.waitForTimeout(1200);
  await shot(aria, "app-4-spare-key");
  await aria.context().close();
  const v = await (await context(browser)).newPage();
  await v.goto("/recover");
  await shot(v, "recover-1");
  await v.goto("/proof");
  await shot(v, "proof-2-check");
  await v.context().close();
});

test("13 sign-up, with no faucet", async ({ browser }) => {
  test.setTimeout(900_000);
  if (load().signup) return;
  const page = await (await context(browser)).newPage();
  const name = process.env.TOUR_SIGNUP_NAME ?? "hana.flowers";
  await page.goto(`/signup?name=${name}`);
  await expect(page.getByText("It's available")).toBeVisible({ timeout: 60_000 });
  await shot(page, "signup-1-name");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("radio", { name: /Business/ }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("radio", { name: /Kinari/ }).click();
  await shot(page, "signup-2-look");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByLabel("Display name").fill("Hana Blooms");
  await page.getByLabel("Bio").fill("Wedding flowers in Bristol. Send your brief and deposit here, sealed.");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: "Create your key" })).toBeVisible();
  // These are a real account's recovery words; the published screen shows that they are there, not what they are.
  await page.addStyleTag({ content: "ol[aria-label='Your 24 recovery words'] b { filter: blur(7px) }" });
  await shot(page, "signup-3-key");
  const words = await page.locator("ol[aria-label='Your 24 recovery words'] b").allInnerTexts();
  const sheet = page.waitForEvent("download");
  await page.getByRole("button", { name: "Save my spare-key sheet" }).click();
  await (await sheet).delete();
  await page.getByRole("button", { name: "I saved it" }).click();
  const labels = await page
    .getByLabel(/^Word \d+$/)
    .evaluateAll((els) => els.map((e) => (e as HTMLInputElement).labels?.[0]?.textContent ?? ""));
  for (const l of labels) await page.getByLabel(l, { exact: true }).fill(words[Number(l.split(" ")[1]) - 1] ?? "");
  await page.getByRole("button", { name: "Check" }).click();
  await page.getByLabel("Device passphrase").fill(PASS);
  await page.getByLabel("Type it again").fill(PASS);
  await page.getByRole("button", { name: "Lock and continue" }).click();
  // Mizuhiki's starter test QOR is capped per network per day. When the day's grant is spent the screen shows the new
  // address and waits for test QOR from anywhere, as the faucet would; the demo then sends it from the dev wallet.
  const spent = page.getByText("This network has had its starter test QOR for today");
  const firstTx = page.locator("a[href*='/tx/']").first();
  await expect(firstTx.or(spent).first()).toBeVisible({ timeout: 180_000 });
  if (await spent.isVisible()) {
    const text = (await page.locator("body").innerText()).replace(/\s+/g, "");
    const address = /qor1[0-9a-z]{38}/.exec(text)?.[0];
    if (!address) throw new Error("sign-up: the faucet notice shows no address");
    await topUp(address, DENOMS.QOR.denom, 300_000n, "tour-signup");
  }
  // The first finished step carries its transaction link: the screen the tour shows is one with a real step done.
  await expect(firstTx).toBeVisible({ timeout: 240_000 });
  await page.waitForTimeout(1500);
  await shot(page, "signup-4-onchain");
  await recordTx(page.locator("body"), "signupTx");
  await expect(page.getByRole("heading", { name: "Your page is live" })).toBeVisible({ timeout: 300_000 });
  await shot(page, "signup-5-live");
  await page.context().close();
  mark("signup", name);
});

test("14 on chain: keys, contracts and the Q-Day Drill", async ({ browser }) => {
  test.setTimeout(600_000);
  const page = await (await context(browser)).newPage();
  await page.goto("/onchain");
  await expect(page.getByText("Verified in your browser").first()).toBeVisible({ timeout: 120_000 });
  await page.waitForTimeout(4000);
  const section = (re: RegExp) =>
    page
      .locator("section")
      .filter({ has: page.getByRole("heading", { name: re }) })
      .first();
  await shot(page, "chain-1-contracts", section(/^Our contracts$/));
  // The live attack suite: its head and the attacks sent as transactions, then the refusals before any block and
  // the honest steps around them.
  const attacks = section(/^Our contracts, attacked on chain$/);
  const unsent = attacks.getByRole("heading", { name: "Attacks refused before any block" });
  await expect(attacks.getByText(/checks passed/)).toBeVisible();
  await expect(attacks.getByText(/Refused by the contract/).first()).toBeVisible({ timeout: 120_000 });
  await shotSpan(page, "chain-5-attacks", attacks, undefined, unsent);
  await shotSpan(page, "chain-6-controls", attacks, unsent);
  await shot(page, "chain-2-keys", section(/keys of @aria/i));
  await shot(page, "chain-3-signatures", section(/Signatures you can check yourself/));
  await shot(page, "chain-4-drill", section(/A stolen classical key cannot act/));
  await page.context().close();
});

test("15 /judge: check it yourself, with no account", async ({ browser }) => {
  test.setTimeout(900_000);
  const page = await (await context(browser)).newPage();
  const region = (name: string) => page.getByRole("region", { name });
  const SEND = region("Send Aria a sealed message, then look at what our server got");
  const LIE = region("Make our server lie");
  const THIEF = region("Be the thief");
  const TAMPER = region("Change one byte, use the wrong key, replay it");
  const ROOMS = region("Remove a member: the next message does not open for them");
  const CRITERIA = region("The five criteria, and where to check each");
  await page.goto("/judge");
  await expect(page.getByRole("heading", { level: 1, name: "Check it yourself" })).toBeVisible();
  // Everything the parts read from QoreChain is in before the first picture.
  await expect(ROOMS.getByTestId("record-checks")).toBeVisible({ timeout: 120_000 });
  await expect(THIEF.getByText("The published key is this account's key")).toBeVisible({ timeout: 120_000 });
  await expect(LIE.getByTestId("chain-says").getByText(/on both QoreChain nodes, block [\d,]+/)).toBeVisible({
    timeout: 120_000,
  });
  await shot(page, "judge-top");
  // The jump bar follows the window, so in a picture of one part it would sit in the middle of it: left out of those.
  await page.addStyleTag({ content: '[aria-label="Parts of this page"]{visibility:hidden!important}' });

  // 1. A real sealed message to Aria, and the bytes our server kept of it.
  await SEND.getByLabel("Message to Aria").fill("A note sealed in this browser, to see what our server keeps of it.");
  await SEND.getByRole("button", { name: "Seal and send to @aria" }).click();
  await expect(SEND.getByTestId("receipt").getByText("Sealed for Aria")).toBeVisible({ timeout: 180_000 });
  await expect(SEND.getByTestId("stored-hex")).toBeVisible({ timeout: 90_000 });
  const checks = SEND.getByRole("list", { name: "What your browser found in those bytes" });
  await expect(checks.getByText("It is the copy you sealed")).toBeVisible();
  await shot(page, "judge-1-send", SEND);

  // 2. Our server lies about her page and card: each lie is refused by the visitor's own checks.
  for (const button of [
    "Check the real answer",
    "Serve Rohan's card",
    "Swap in the server's key",
    "Edit the page",
    "Name a stranger as owner",
  ]) {
    await LIE.getByRole("button", { name: button }).click();
    await expect(LIE.locator('[data-testid^="result-"]:visible')).toHaveCount(1, { timeout: 120_000 });
    await page.waitForTimeout(400);
  }
  await expect(LIE.getByTestId("result-impostor")).toBeVisible();
  // Each verdict on its own line: the last lie's details are folded like the others.
  await LIE.getByRole("button", { name: "Hide details" }).click();
  await expect(LIE.locator('[data-testid^="result-"]:visible')).toHaveCount(0);
  await shotSpan(
    page,
    "judge-2-lie",
    LIE,
    LIE.getByTestId("chain-says"),
    LIE.getByText("See the answer our server gives"),
    4,
  );

  // 3. The published stolen key, used from the browser: QoreChain refuses it with its own codes.
  for (const id of ["classical", "forged", "evm"]) {
    await THIEF.getByTestId(`attack-${id}`).getByRole("button", { name: "Try it" }).click();
    await expect(THIEF.getByTestId(`answer-${id}`)).toBeVisible({ timeout: 120_000 });
  }
  await expect(THIEF.getByTestId("answer-evm").getByText("Nothing left the account", { exact: true })).toBeVisible();
  await shotSpan(
    page,
    "judge-3-thief",
    THIEF,
    undefined,
    THIEF.getByText("Read the account's balance from QoreChain yourself"),
  );

  // 4. A key that is not a reader, five replays, one byte changed, and every byte in turn.
  await TAMPER.getByLabel("The text to seal").fill("A note sealed here, then changed by one byte.");
  await TAMPER.getByRole("button", { name: "Seal it here" }).click();
  await expect(TAMPER.getByTestId("sample")).toBeVisible();
  await TAMPER.getByRole("button", { name: "Try a stranger's key" }).click();
  await expect(TAMPER.getByTestId("stranger-result").getByText("Refused", { exact: true })).toBeVisible();
  await TAMPER.getByRole("button", { name: "Replay it 5 ways" }).click();
  await expect(TAMPER.getByTestId("replay-result").getByText("Refused", { exact: true })).toHaveCount(5);
  await TAMPER.getByRole("button", { name: "Sealed message", exact: true }).click();
  await TAMPER.getByRole("button", { name: "Change it and try to open" }).click();
  await expect(TAMPER.getByTestId("byte-result").getByText("Refused", { exact: true })).toHaveCount(2);
  await shotSpan(
    page,
    "judge-4-byte",
    TAMPER,
    TAMPER.getByRole("heading", { name: "2. Change one byte" }),
    TAMPER.getByText("Run the same refusals from the repository"),
    44,
  );
  await TAMPER.getByRole("button", { name: "Try every byte" }).click();
  await expect(TAMPER.getByTestId("sweep-result").getByText(/^All [\d,]+ one-byte changes were refused$/)).toBeVisible({
    timeout: 120_000,
  });
  await shot(page, "judge-4-every-byte", TAMPER.getByTestId("sweep-result"));

  // 5. A member removed from a room: the next message does not open for them, here and as recorded on testnet.
  const run = ROOMS.getByTestId("rooms-browser");
  await run.getByRole("button", { name: "1. Start the room" }).click();
  await run.getByRole("button", { name: /^2\. Ana writes/ }).click();
  await run.getByRole("button", { name: "3. Remove Cleo" }).click();
  await run.getByRole("button", { name: /^4\. Ana writes again/ }).click();
  await expect(run.getByTestId("cleo-tries")).toBeVisible();
  await expect(ROOMS.getByTestId("record-checks").getByText("Matches", { exact: true })).toHaveCount(8);
  await shotSpan(page, "judge-5-room", run, run.getByRole("button", { name: "1. Start the room" }), undefined, 8);
  await shot(page, "judge-5-record", ROOMS.getByTestId("rooms-recorded"));

  // 6. The five criteria, each with where to check it.
  await expect(CRITERIA.getByTestId("criterion")).toHaveCount(5);
  await shot(page, "judge-6-criteria", CRITERIA);
  await page.context().close();
});
