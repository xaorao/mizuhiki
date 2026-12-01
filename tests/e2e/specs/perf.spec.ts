/**
 * W2.5 Performance budgets, enforced. Everything here runs on the phone profile of specs/perf.ts (Pixel 7, 4x CPU
 * slowdown, 150 ms round trip, 1.6 Mbps down) against a PRODUCTION build (`pnpm test:e2e:prod`): a dev server ships
 * unminified code and hot reloading, so its numbers say nothing about what a person gets.
 *
 * The budgets come from what people notice, not from what the code happened to do:
 *   - Core Web Vitals "good" thresholds on every public page, cold cache: LCP 2.5 s, CLS 0.1, INP 200 ms. Plus FCP
 *     1.8 s and 300 ms of blocking time, the thresholds Lighthouse calls good.
 *   - A tap that only changes the screen answers within half a second; work that shows progress (keys, files) within
 *     the time a person will wait for it, and nothing longer than 10 s without a reason on the screen.
 * Each journey is timed from the person's tap to the thing they asked for being on screen, so waiting for the chain
 * and for the sealing libraries counts. Keystrokes and pauses of the script itself are not counted.
 */
import { devices, type APIRequestContext, type Browser, type TestInfo } from "@playwright/test";
import { test, expect } from "./fixtures";
import { DENOMS } from "@mizuhiki/chain";
import { topUp } from "@mizuhiki/testnet";
import { ensureOwner, restoreInBrowser } from "./owner";
import { PUBLIC_PAGES, pageCost, readVitals, settle, useMobileProfile, type Vitals } from "./perf";

/** Production build check: a dev server's pages load its hot-reload client. */
async function assertProduction(request: APIRequestContext): Promise<void> {
  const html = await (await request.get("/legal/terms")).text();
  test.skip(
    /hmr-client|webpack-hmr|__turbopack_hmr/.test(html),
    "performance budgets are enforced on a production build: run pnpm test:e2e:prod",
  );
}

const PHONE = { ...devices["Pixel 7"], viewport: { width: 390, height: 844 } };

export const VITALS_BUDGET = { LCP: 2500, CLS: 0.1, INP: 200, FCP: 1800, TBT: 300 } as const;

/**
 * Pages that cannot meet a budget today, with the reason and the enforced limit. Not a way round a budget: the gap is
 * reported on every run, and the limit is the measured worst case with a margin.
 */
const LCP_EXCEPTIONS: Record<string, { limit: number; why: string }> = {
  "/login": {
    limit: 2800,
    why: "the form shown depends on whether this device holds a key (unlock or restore), which is read after the scripts have run, so the heading that is the largest paint comes at hydration: 2.2 to 2.6 s measured",
  },
};

async function measure(browser: Browser, baseURL: string, path: string): Promise<Vitals & { tbtMs: number }> {
  const ctx = await browser.newContext({ ...PHONE, baseURL });
  try {
    const page = await ctx.newPage();
    page.setDefaultTimeout(8_000);
    await useMobileProfile(ctx);
    await page.goto(path, { waitUntil: "load", timeout: 60_000 });
    await settle(page, 2500);
    // A person's first input on the page: INP needs a real one, and LCP and CLS are final once there is one.
    await PUBLIC_PAGES[path]?.(page).catch(() => undefined);
    await page.waitForTimeout(800);
    return { ...(await readVitals(page)), tbtMs: (await pageCost(page)).tbtMs };
  } finally {
    await ctx.close();
  }
}

const median = (xs: number[]) => {
  const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  return s.length ? (s[Math.floor(s.length / 2)] as number) : Number.NaN;
};

test.describe("web vitals on the phone profile, every public page", () => {
  test.describe.configure({ mode: "parallel" });
  for (const path of Object.keys(PUBLIC_PAGES)) {
    test(path, async ({ browser, baseURL, request }, info) => {
      test.skip(info.project.name !== "phone", "the phone profile is the budget");
      test.setTimeout(240_000);
      await assertProduction(request);
      if (path === "/@aria") await fetchOk(baseURL ?? "", "/@aria");
      // One run; a result over budget is measured twice more and the median of the three is judged, so a single
      // slow moment of the machine does not fail a page that is fast.
      const runs = [await measure(browser, baseURL ?? "", path)];
      const over = (v: Vitals & { tbtMs: number }) =>
        (v.LCP ?? 0) > (LCP_EXCEPTIONS[path]?.limit ?? VITALS_BUDGET.LCP) ||
        (v.FCP ?? 0) > VITALS_BUDGET.FCP ||
        (v.CLS ?? 0) > VITALS_BUDGET.CLS ||
        (v.INP ?? 0) > VITALS_BUDGET.INP ||
        v.tbtMs > VITALS_BUDGET.TBT;
      if (over(runs[0] as Vitals & { tbtMs: number })) {
        runs.push(await measure(browser, baseURL ?? "", path), await measure(browser, baseURL ?? "", path));
      }
      const m = (k: "LCP" | "CLS" | "INP" | "FCP" | "tbtMs") => median(runs.map((r) => Number(r[k])));
      const got = { LCP: m("LCP"), FCP: m("FCP"), CLS: m("CLS"), INP: m("INP"), TBT: m("tbtMs"), runs: runs.length };
      await info.attach("vitals.json", {
        body: JSON.stringify({ path, ...got }, null, 2),
        contentType: "application/json",
      });
      console.log(`vitals ${path} ${JSON.stringify(got)}`);
      const lcp = LCP_EXCEPTIONS[path];
      if (lcp && got.LCP > VITALS_BUDGET.LCP)
        info.annotations.push({
          type: "over target",
          description: `${path} LCP ${got.LCP} ms > ${VITALS_BUDGET.LCP}: ${lcp.why}`,
        });
      expect.soft(got.LCP, `${path} LCP`).toBeLessThanOrEqual(lcp?.limit ?? VITALS_BUDGET.LCP);
      expect.soft(got.FCP, `${path} FCP`).toBeLessThanOrEqual(VITALS_BUDGET.FCP);
      expect.soft(got.CLS, `${path} CLS`).toBeLessThanOrEqual(VITALS_BUDGET.CLS);
      // INP is absent when the page had no interaction the browser timed (a page with nothing to tap): not a failure.
      if (Number.isFinite(got.INP)) expect.soft(got.INP, `${path} INP`).toBeLessThanOrEqual(VITALS_BUDGET.INP);
      expect.soft(got.TBT, `${path} blocking time`).toBeLessThanOrEqual(VITALS_BUDGET.TBT);
    });
  }
});

async function fetchOk(base: string, path: string): Promise<void> {
  const r = await fetch(`${base}${path}`);
  expect(r.ok, `${path} answers`).toBe(true);
}

// ---------------------------------------------------------------------------------------------------------------
// Journeys

/**
 * Milliseconds a step may take, from the person's tap to the result on screen, on the phone profile.
 *   target:   what a person should get, from the rules of thumb above. A step over its target is reported on every run.
 *   enforced: the most the step may take before the run fails. Where a step is over its target, this is the measured
 *             worst case with a margin, so a slower build fails the run while the gap to the target stays on record.
 * The steps over their target are the ones that wait on QoreChain's two public nodes: each read is several rounds, one
 * after another, because every round needs the one before it (head block, then its hash, then the query at that block).
 */
export const JOURNEY_BUDGET_MS = {
  // Sign-up, client side (the chain setup after "Lock and continue" is the chain's own pace and is checked by signup.spec).
  "signup: page ready": { target: 3800, enforced: 3800 },
  "signup: name checked on QoreChain": { target: 4000, enforced: 4000 },
  "signup: a plain step": { target: 600, enforced: 600 },
  "signup: recovery words made": { target: 2500, enforced: 2500 },
  "signup: spare-key sheet saved": { target: 6000, enforced: 6000 },
  "signup: words checked": { target: 800, enforced: 800 },
  "signup: device locked, account made": { target: 4000, enforced: 4000 },
  // First send to a page
  "send: page ready to write": { target: 3000, enforced: 14000 },
  "send: next step in the sheet": { target: 600, enforced: 600 },
  "send: sealed, stored, receipt shown": { target: 9000, enforced: 14000 },
  // First open in the inbox
  "open: recovery phrase restored, app open": { target: 5000, enforced: 8000 },
  "open: inbox list ready": { target: 3500, enforced: 8000 },
  "open: item opened and read": { target: 2500, enforced: 5000 },
  // Pay
  "pay: sheet ready": { target: 3000, enforced: 14000 },
  "pay: wallet unlocked": { target: 3500, enforced: 8000 },
  "pay: review ready (price and fee read)": { target: 5000, enforced: 12000 },
  "pay: paid, receipt shown": { target: 25000, enforced: 40000 },
} as const;
type Step = keyof typeof JOURNEY_BUDGET_MS;

class Stopwatch {
  readonly marks: { step: Step; ms: number }[] = [];
  async time<T>(step: Step, fn: () => Promise<T>): Promise<T> {
    const t = Date.now();
    const r = await fn();
    this.marks.push({ step, ms: Date.now() - t });
    return r;
  }
  async report(info: TestInfo, journey: string): Promise<void> {
    const rows = this.marks.map((m) => ({ ...m, ...JOURNEY_BUDGET_MS[m.step] }));
    await info.attach(`${journey}.json`, { body: JSON.stringify(rows, null, 2), contentType: "application/json" });
    for (const r of rows) {
      const over = r.ms > r.target ? `  OVER TARGET by ${r.ms - r.target} ms` : "";
      console.log(
        `journey ${String(r.ms).padStart(6)} ms  (target ${r.target}, enforced ${r.enforced})  ${r.step}${over}`,
      );
      if (r.ms > r.target)
        info.annotations.push({ type: "over target", description: `${r.step}: ${r.ms} ms > ${r.target}` });
    }
    for (const r of rows) expect.soft(r.ms, r.step).toBeLessThanOrEqual(r.enforced);
  }
}

async function phoneContext(browser: Browser, baseURL: string) {
  const ctx = await browser.newContext({ ...PHONE, baseURL });
  await useMobileProfile(ctx);
  return ctx;
}

// The journeys use an inbox of their own, so the newest item is the one just sent whatever other suites are doing.
const OWNER = "mzk-e2e-perf";
const VISITOR = "mzk-e2e-visitor";

test.describe("journeys on the phone profile", () => {
  test.describe.configure({ mode: "serial" });
  let sentText = "";

  test("sign up: name to a locked device, as a brand-new person", async ({ browser, baseURL, request }, info) => {
    test.skip(info.project.name !== "phone", "the phone profile is the budget");
    test.setTimeout(300_000);
    await assertProduction(request);
    const ctx = await phoneContext(browser, baseURL ?? "");
    const page = await ctx.newPage();
    const sw = new Stopwatch();
    const name = `perf${Date.now().toString(36)}`;
    // This script measures the screens, not the chain's setup: the sponsor is told it is off, so no starter grant is
    // spent and nothing is registered for a name nobody will keep.
    await page.route("**/grants/starter", (route) =>
      route.request().method() === "GET" ? route.fulfill({ json: { enabled: false } }) : route.continue(),
    );
    const step = (heading: string | RegExp) => page.getByRole("heading", { name: heading });

    await sw.time("signup: page ready", async () => {
      await page.goto(`/signup?name=${name}`);
      await expect(step("Choose your page name")).toBeVisible();
      await expect(page.getByLabel("Page name")).toBeEditable();
    });
    await sw.time("signup: name checked on QoreChain", async () => {
      await expect(page.getByText("It's available")).toBeVisible({ timeout: 30_000 });
    });
    await sw.time("signup: a plain step", async () => {
      await page.getByRole("button", { name: "Continue" }).click();
      await expect(step("What is your page for?")).toBeVisible();
    });
    await page.getByRole("radio", { name: /Business/ }).click();
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByRole("radio", { name: /Kinari/ }).click();
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(step("What should your page do?")).toBeVisible();
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByLabel("Display name").fill("Perf Studio");
    await page.getByLabel("Bio").fill("Contracts and invoices come through here, sealed.");
    await sw.time("signup: recovery words made", async () => {
      await page.getByRole("button", { name: "Continue" }).click();
      await expect(step("Create your key")).toBeVisible();
      await expect(page.locator("ol[aria-label='Your 24 recovery words'] b")).toHaveCount(24, { timeout: 30_000 });
    });
    const words = await page.locator("ol[aria-label='Your 24 recovery words'] b").allInnerTexts();
    await sw.time("signup: spare-key sheet saved", async () => {
      const download = page.waitForEvent("download");
      await page.getByRole("button", { name: "Save my spare-key sheet" }).click();
      await (await download).path();
    });
    await page.getByRole("button", { name: "I saved it" }).click();
    await expect(step("Check your words")).toBeVisible();
    const labels = await page
      .getByLabel(/^Word \d+$/)
      .evaluateAll((els) => els.map((e) => (e as HTMLInputElement).labels?.[0]?.textContent ?? ""));
    for (const l of labels)
      await page.getByLabel(l, { exact: true }).fill(words[Number(l.replace("Word ", "")) - 1] ?? "");
    await sw.time("signup: words checked", async () => {
      await page.getByRole("button", { name: "Check" }).click();
      await expect(step("Lock this device")).toBeVisible();
    });
    await page.getByLabel("Device passphrase").fill("lantern river maple tea");
    await page.getByLabel("Type it again").fill("lantern river maple tea");
    await sw.time("signup: device locked, account made", async () => {
      await page.getByRole("button", { name: "Lock and continue" }).click();
      await expect(step("Getting your account ready")).toBeVisible({ timeout: 60_000 });
    });
    await sw.report(info, "signup");
    await ctx.close();
  });

  test("first send: a visitor seals a message to a page", async ({ browser, baseURL }, info) => {
    test.skip(info.project.name !== "phone", "the phone profile is the budget");
    test.setTimeout(300_000);
    await ensureOwner("e2e-perf", OWNER);
    const ctx = await phoneContext(browser, baseURL ?? "");
    const page = await ctx.newPage();
    const sw = new Stopwatch();
    sentText = `Signed contract attached. ${Date.now()}`;
    const sheet = page.getByRole("dialog", { name: "Send Kinari something private" });
    await sw.time("send: page ready to write", async () => {
      await page.goto(`/@${OWNER}/message`);
      await expect(sheet).toBeVisible();
      await expect(sheet.getByLabel("Message")).toBeEditable();
    });
    await sheet.getByLabel("Message").fill(sentText);
    await sw.time("send: next step in the sheet", async () => {
      await sheet.getByRole("button", { name: "Next" }).click();
      await expect(sheet.getByText("How should Kinari see you?")).toBeVisible();
    });
    await sw.time("send: sealed, stored, receipt shown", async () => {
      await sheet.getByRole("button", { name: "Seal and send" }).click();
      await expect(
        page.getByRole("dialog", { name: "Sealed for Kinari" }).getByText("Stored for Kinari, sealed."),
      ).toBeVisible({ timeout: 120_000 });
    });
    await sw.report(info, "send");
    await ctx.close();
  });

  test("first open: the owner restores on a phone and reads what came in", async ({ browser, baseURL }, info) => {
    test.skip(info.project.name !== "phone", "the phone profile is the budget");
    test.setTimeout(300_000);
    expect(sentText, "the send journey ran first").not.toBe("");
    const owner = await ensureOwner("e2e-perf", OWNER);
    const ctx = await phoneContext(browser, baseURL ?? "");
    const page = await ctx.newPage();
    const sw = new Stopwatch();
    await sw.time("open: recovery phrase restored, app open", async () => {
      await restoreInBrowser(page, owner.phrase);
    });
    const list = page.getByRole("region", { name: "Inbox list" });
    const detail = page.getByRole("region", { name: "Opened item" });
    await sw.time("open: inbox list ready", async () => {
      await page.getByRole("link", { name: /Inbox/ }).first().click();
      await page.waitForURL("**/app/inbox");
      await expect(list.getByRole("button", { name: /Sealed · tap to open/ }).first()).toBeVisible({ timeout: 60_000 });
    });
    await sw.time("open: item opened and read", async () => {
      await list
        .getByRole("button", { name: /Sealed · tap to open/ })
        .first()
        .click();
      await expect(detail.getByText(sentText)).toBeVisible({ timeout: 60_000 });
    });
    await sw.report(info, "open");
    await ctx.close();
  });
  test("pay: a visitor with a Mizuhiki wallet pays an owner from a link", async ({ browser, baseURL }, info) => {
    test.skip(info.project.name !== "phone", "the phone profile is the budget");
    test.setTimeout(420_000);
    await ensureOwner("e2e-perf", OWNER);
    const visitor = await ensureOwner("e2e-visitor", VISITOR);
    await topUp(visitor.address, DENOMS.fUSD.denom, 10_000_000n, "e2e-visitor-fusd");
    const ctx = await phoneContext(browser, baseURL ?? "");
    const page = await ctx.newPage();
    // The visitor's wallet is restored first (not timed: it is the "open" journey above), then pays from a link.
    await restoreInBrowser(page, visitor.phrase);
    const sw = new Stopwatch();
    const sheet = page.getByRole("dialog", { name: "Pay Kinari" });
    await sw.time("pay: sheet ready", async () => {
      await page.goto(`/@${OWNER}/pay/0.01`);
      await expect(sheet.getByLabel("Amount")).toHaveValue("0.01");
    });
    await sheet.getByRole("button", { name: /Continue · 0\.01 fUSD/ }).click();
    await sw.time("pay: wallet unlocked", async () => {
      await sheet.getByLabel("Device passphrase").fill("lantern river maple tea");
      await sheet.getByRole("button", { name: "Unlock my wallet" }).click();
      await expect(sheet.getByText("Signed here with your keys. Your note can be read by you too.")).toBeVisible();
    });
    const review = page.getByRole("dialog", { name: "Review" });
    await sw.time("pay: review ready (price and fee read)", async () => {
      await sheet.getByRole("radio", { name: /Pay with my Mizuhiki wallet/ }).click();
      await expect(review.getByText(/^0\.\d+ QOR$/)).toBeVisible({ timeout: 60_000 });
    });
    await sw.time("pay: paid, receipt shown", async () => {
      await review.getByRole("button", { name: "Pay 0.01 fUSD" }).click();
      await expect(page.getByRole("dialog", { name: "Paid Kinari" }).getByText("Paid Kinari 0.01 fUSD.")).toBeVisible({
        timeout: 180_000,
      });
    });
    await sw.report(info, "pay");
    await ctx.close();
  });
});
