/**
 * docs/DEMO.md, the three-minute live demo, rehearsed beat by beat on the live site and timed. The script file is the
 * source: its clock ranges, the text it says you will see, each beat's cutoff and each beat's fallback are read from it
 * here and checked against the live pages, so the script cannot drift from the product.
 *
 *   - the script's shape: six beats that run in order from 0:00 and end by 3:00, each with what to see, a cutoff and a
 *     fallback (no network);
 *   - the main path, desktop and phone: Beat 1 the landing page; Beat 2 a real sealed message to @aria; Beat 3 Aria's
 *     own device opens exactly that message; Beat 4 /onchain verifies in the browser; Beat 5 the thief is refused by
 *     QoreChain; every beat ready within its cutoff, every line of "You see" on screen;
 *   - the fallbacks: with the API unreachable, each fallback page the script names loads, shows what the script says
 *     and asks our API for nothing, and Beat 5 still works.
 *
 * It runs against the live site (DEMO_URL overrides): Aria's page and inbox exist there, and one message is sent per
 * run. The message is archived from Aria's inbox at the end; Aria's inbox is shared with other runs, so the item is
 * found by its hash and no other row is opened (opening a stranger's message could mark it as opened for its sender).
 */
import { readFileSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import { personaPhrase } from "@mizuhiki/testnet";
import { test, expect } from "./fixtures";
import { restoreInBrowser } from "./owner";

const SITE = (process.env.DEMO_URL ?? "https://mizuhiki-app.vercel.app").replace(/\/+$/, "");
const PASS = "lantern river maple tea";
const MESSAGE = "Hello from the demo.";

// The host the site's API runs on (it changes when the tunnel restarts), so a test that makes it unreachable can say
// which failed requests it expects. Never matches anything if the site cannot be asked.
const apiHost = await fetch(`${SITE}/deployment.json`, { signal: AbortSignal.timeout(20_000) })
  .then((r) => r.json() as Promise<{ api?: string }>)
  .then((d) => (d.api ? new URL(d.api).host : ""))
  .catch(() => "");
const apiRegex = apiHost ? new RegExp(apiHost.replace(/\./g, "\\.")) : /^$/;

test.use({ baseURL: SITE, allowFailedUrls: apiRegex });

// ---- the script, read from docs/DEMO.md -------------------------------------------------------------------------

interface Beat {
  n: number;
  from: number;
  to: number;
  /** What the presenter says, as written. */
  say: string;
  see: string[];
  cutoff: number | null;
  fallbacks: { path: string; shows: string }[];
}

const DEMO = readFileSync(new URL("../../../docs/DEMO.md", import.meta.url), "utf8");
const spans = (text: string) => [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1] as string);

function beats(doc: string): Beat[] {
  const out: Beat[] = [];
  const parts = doc.split(/^### Beat /m).slice(1);
  for (const part of parts) {
    const head = /^(\d) · (\d):(\d\d)-(\d):(\d\d) · /.exec(part);
    if (!head)
      throw new Error(`a beat heading in docs/DEMO.md is not "Beat N · m:ss-m:ss · title": ${part.slice(0, 60)}`);
    const body = part.split(/^## /m)[0] ?? part;
    // A field is "**Label:**" and the lines after it, up to a blank line or the next label.
    const fields: Record<string, string> = {};
    let current = "";
    for (const line of body.split("\n")) {
      const m = /^\*\*([A-Za-z ]+):\*\*(.*)$/.exec(line);
      if (m) {
        current = m[1] as string;
        fields[current] = m[2] as string;
      } else if (line.trim() === "") current = "";
      else if (current) fields[current] = `${fields[current] ?? ""} ${line}`;
    }
    const field = (label: string) => fields[label]?.trim() ?? null;
    const cutoff = field("Cutoff");
    const fb = field("Fallback") ?? "";
    out.push({
      n: Number(head[1]),
      from: Number(head[2]) * 60 + Number(head[3]),
      to: Number(head[4]) * 60 + Number(head[5]),
      say: (field("Say") ?? "").replace(/[`"]/g, ""),
      see: spans(field("You see") ?? ""),
      cutoff: cutoff ? Number(/(\d+) s/.exec(cutoff)?.[1]) : null,
      fallbacks: [...fb.matchAll(/`(\/[^`]*)` shows `([^`]+)`/g)].map((m) => ({
        path: m[1] as string,
        shows: m[2] as string,
      })),
    });
  }
  return out;
}

const BEATS = beats(DEMO);
const beat = (n: number) => {
  const b = BEATS.find((x) => x.n === n);
  if (!b) throw new Error(`docs/DEMO.md has no Beat ${String(n)}`);
  return b;
};

test("the script: six beats from 0:00 to within three minutes, each with what you see, a cutoff and a fallback", () => {
  expect(BEATS.map((b) => b.n)).toEqual([1, 2, 3, 4, 5, 6]);
  expect(BEATS[0]?.from).toBe(0);
  for (let i = 1; i < BEATS.length; i++)
    expect(BEATS[i]?.from, `beat ${String(i + 1)} starts when the last ends`).toBe(BEATS[i - 1]?.to);
  expect(BEATS.at(-1)?.to).toBeLessThanOrEqual(180);
  for (const b of BEATS.slice(0, 5)) {
    expect(b.see.length, `beat ${String(b.n)} says what you see`).toBeGreaterThan(0);
    expect(b.cutoff, `beat ${String(b.n)} has a cutoff`).toBeGreaterThan(0);
    expect(b.fallbacks.length, `beat ${String(b.n)} has a fallback page`).toBeGreaterThan(0);
    // A beat leaves room to speak: its cutoff is shorter than the time it is given.
    expect(b.cutoff as number, `beat ${String(b.n)} cutoff fits in its time`).toBeLessThan(b.to - b.from);
  }
  // The words fit the time: at a calm 150 words a minute, what is said in a beat is no longer than the beat.
  for (const b of BEATS) {
    const seconds = b.say.split(/\s+/).filter(Boolean).length / 2.5;
    expect(
      seconds,
      `Beat ${String(b.n)}: ${b.say.split(/\s+/).length} words take ${seconds.toFixed(0)} s to say`,
    ).toBeLessThanOrEqual(b.to - b.from);
  }
  expect(DEMO).toContain(`\`${MESSAGE}\``);
  expect(readFileSync(new URL("../../../README.md", import.meta.url), "utf8")).toContain("## For judges");
});

// ---- the main path ----------------------------------------------------------------------------------------------

function track(page: Page, problems: string[]) {
  page.on("console", (m) => {
    if (m.type() === "error") problems.push(`console.error: ${m.text()}`);
  });
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
  page.on("requestfailed", (r) => {
    const f = r.failure()?.errorText ?? "";
    if (!f.includes("ERR_ABORTED")) problems.push(`requestfailed: ${r.url()} ${f}`);
  });
}

/** Every line the script says you will see for a beat, on the page or inside `within` (a region of it). */
async function onScreen(page: Page, b: Beat, within: Locator | null = null) {
  for (const text of b.see)
    // The first visible match: a phone hides some labels (the judge page's section menu shows numbers only).
    await expect(
      (within ?? page).getByText(text).filter({ visible: true }).first(),
      `Beat ${String(b.n)}: "${text}"`,
    ).toBeVisible();
}

test("the main path, as the script has it: every beat ready inside its cutoff, every line of it on screen", async ({
  browser,
  page,
  problems,
}, info) => {
  test.setTimeout(420_000);
  const lap: Record<string, number> = {};
  const within = (b: Beat, started: number) => {
    const s = (Date.now() - started) / 1000;
    lap[`beat ${String(b.n)}`] = Math.round(s * 10) / 10;
    expect(s, `Beat ${String(b.n)} took ${s.toFixed(1)} s, its cutoff is ${String(b.cutoff)} s`).toBeLessThanOrEqual(
      b.cutoff as number,
    );
  };
  const u = info.project.use;
  const owner = await browser.newContext({
    baseURL: SITE,
    viewport: u.viewport ?? null,
    ...(u.userAgent ? { userAgent: u.userAgent } : {}),
    ...(u.isMobile !== undefined ? { isMobile: u.isMobile } : {}),
    ...(u.hasTouch !== undefined ? { hasTouch: u.hasTouch } : {}),
    ...(u.deviceScaleFactor !== undefined ? { deviceScaleFactor: u.deviceScaleFactor } : {}),
  });
  const aria = await owner.newPage();
  track(aria, problems);

  // Window B before the demo: Aria's own device, signed in from her 24 words.
  await restoreInBrowser(aria, personaPhrase("demo-aria"), PASS);

  // Beat 1. The page.
  let t = Date.now();
  await page.goto("/");
  await onScreen(page, beat(1));
  within(beat(1), t);
  await page.screenshot({ path: info.outputPath("beat1-landing.png") });

  // Beat 2. Send Aria something sealed.
  t = Date.now();
  await page.goto("/@aria");
  await expect(page.getByText("This page really is @aria's, checked on QoreChain just now")).toBeVisible({
    timeout: 60_000,
  });
  await page.getByRole("button", { name: "Message" }).first().click();
  const sheet = page.getByRole("dialog", { name: "Send Aria something private" });
  await sheet.getByRole("button", { name: "Next" }).click();
  await sheet.getByLabel("Message").fill(MESSAGE);
  await sheet.getByRole("button", { name: "Next" }).click();
  const drop = page.waitForResponse((r) => /\/drop\/qor1/.test(r.url()) && r.request().method() === "POST", {
    timeout: 120_000,
  });
  await sheet.getByRole("button", { name: "Seal and send" }).click();
  const hash = ((await (await drop).json()) as { hash: string }).hash;
  expect(hash).toMatch(/^[0-9a-f]{64}$/);
  await expect(page.getByRole("dialog", { name: "Sealed for Aria" })).toBeVisible({ timeout: 120_000 });
  await onScreen(page, beat(2));
  within(beat(2), t);
  await page.screenshot({ path: info.outputPath("beat2-sealed.png") });

  // Beat 3. Aria's own device opens exactly that message, and nobody else's.
  t = Date.now();
  await aria.goto(`/app/inbox?item=${hash}`);
  await expect(aria.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await aria.getByLabel("Device passphrase").fill(PASS);
  await aria.getByRole("button", { name: "Unlock" }).click();
  const opened = aria.getByRole("region", { name: "Opened item" });
  await expect(opened.getByText(MESSAGE)).toBeVisible({ timeout: 60_000 });
  await onScreen(aria, beat(3), opened);
  within(beat(3), t);
  await aria.screenshot({ path: info.outputPath("beat3-opened.png") });
  // The demo leaves Aria's inbox as it found it.
  await opened.getByRole("button", { name: "Archive" }).click();
  await expect(opened.getByText(MESSAGE)).toBeHidden({ timeout: 30_000 });

  // Beat 4. The proof, read by the browser from both nodes.
  t = Date.now();
  await page.goto("/onchain");
  await expect(page.getByText("Verified in your browser").first()).toBeVisible({ timeout: 60_000 });
  await onScreen(page, beat(4));
  within(beat(4), t);
  await page.screenshot({ path: info.outputPath("beat4-onchain.png") });

  // Beat 5. Be the thief: the chain refuses the published stolen key with its own error.
  t = Date.now();
  await page.goto("/judge");
  const thief = page.getByRole("region", { name: "Be the thief" });
  await expect(thief.getByText("The published key is this account's key")).toBeVisible({ timeout: 60_000 });
  await thief.getByTestId("attack-classical").getByRole("button", { name: "Try it" }).click();
  await expect(thief.getByTestId("answer-classical")).toBeVisible({ timeout: 60_000 });
  await onScreen(page, beat(5));
  within(beat(5), t);
  await page.screenshot({ path: info.outputPath("beat5-thief.png") });

  console.log(`demo beats on ${info.project.name}, seconds to ready:`, JSON.stringify(lap));
  await owner.close();
});

// ---- the fallbacks ----------------------------------------------------------------------------------------------

test("the fallbacks: with our API unreachable, each page the script names loads, shows what it says and asks the API for nothing", async ({
  page,
}) => {
  test.setTimeout(240_000);
  let asked = 0;
  await page.route(
    (url) => apiHost !== "" && url.host === apiHost,
    (route) => {
      asked++;
      return route.abort("connectionrefused");
    },
  );
  const seen: string[] = [];
  for (const b of BEATS) {
    for (const f of b.fallbacks) {
      if (seen.includes(f.path + f.shows)) continue;
      seen.push(f.path + f.shows);
      await page.goto(f.path);
      await expect(page.getByText(f.shows).first(), `${f.path} shows "${f.shows}"`).toBeVisible({ timeout: 60_000 });
      // The two pages the script falls back on are the ones that never ask our API; a call would be a request that fails here.
      expect(asked, `${f.path} asked our API`).toBe(0);
    }
  }
  expect(seen.length).toBeGreaterThanOrEqual(3);
  // Beat 4's fallback is the proof page itself: it must still verify, from the chain alone.
  await page.goto("/onchain");
  await expect(page.getByText("Verified in your browser").first()).toBeVisible({ timeout: 60_000 });
  expect(asked, "/onchain asked our API").toBe(0);
});

test("the fallback for Beat 5: the thief is refused by QoreChain even when our API is down", async ({ page }) => {
  test.setTimeout(240_000);
  await page.route(
    (url) => apiHost !== "" && url.host === apiHost,
    (route) => route.abort("connectionrefused"),
  );
  await page.goto("/judge");
  const thief = page.getByRole("region", { name: "Be the thief" });
  await expect(thief.getByText("The published key is this account's key")).toBeVisible({ timeout: 60_000 });
  await thief.getByTestId("attack-classical").getByRole("button", { name: "Try it" }).click();
  await onScreen(page, beat(5));
});
