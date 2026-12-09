/**
 * /judge, "Check it yourself": no wallet, no account. 1) A real sealed message to @aria, and the bytes our server
 * stored for it, compared with what the API serves independently. 2) A server that lies about her page and card: the
 * visitor's own checks refuse each lie and nothing is uploaded. 3) The published stolen key, used from the browser:
 * the chain refuses with its own codes and the account's balances do not fall. 4) One byte changed, a key that is not a
 * reader, a replay: each refused by the product's openItem with QoreSeal's own error, and every one-byte change of an
 * envelope refused. 5) A room member removed: the next message stays closed to them, run in the browser and as recorded
 * on testnet, with the record read back from QoreChain. 6) The five criteria, as the README has them. Desktop and phone.
 */
import AxeBuilder from "@axe-core/playwright";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Page, Request } from "@playwright/test";
import { test, expect } from "./fixtures";

const API = (process.env.API_URL ?? "http://127.0.0.1:4000").replace(/\/+$/, "");
const REST = "https://api-testnet.qore.host";
const RPC = "https://rpc-testnet.qore.host";
const stolen = JSON.parse(
  readFileSync(new URL("../../../apps/web/public/evidence/stolen-key.json", import.meta.url), "utf8"),
) as {
  address: string;
  registerTx: string;
  heldAtSetup: { uqor: string; fusd: string };
  sealing: { kemRegisterTx: string; cardTx: string | null };
};

const SEND = "Send Aria a sealed message, then look at what our server got";
const LIE = "Make our server lie";
const THIEF = "Be the thief";
const TAMPER = "Change one byte, use the wrong key, replay it";
const ROOMS = "Remove a member: the next message does not open for them";
const CRITERIA = "The five criteria, and where to check each";
const EVM = "https://evm-testnet.qore.host";

/** Every request to our API that stores something: a sealed copy, or a piece of one. */
function stores(page: Page): Request[] {
  const seen: Request[] = [];
  page.on("request", (r) => {
    if (r.url().startsWith(API) && /\/(drop\/|blobs)/.test(r.url()) && ["POST", "PUT"].includes(r.method()))
      seen.push(r);
  });
  return seen;
}

const region = (page: Page, name: string) => page.getByRole("region", { name });
const noOverflow = async (page: Page) => {
  // Measured against the layout viewport: on a phone, `innerWidth` grows with the content, so it can never be exceeded.
  const w = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]);
  expect(w[0]).toBeLessThanOrEqual(w[1]!);
};
const hexOf = (b: Buffer) => b.toString("hex");

test("page: heading, the three parts, where each runs, and no horizontal scroll", async ({ page }, info) => {
  await page.goto("/judge");
  await expect(page.getByRole("heading", { level: 1, name: "Check it yourself" })).toBeVisible();
  for (const name of [SEND, LIE, THIEF, TAMPER, ROOMS, CRITERIA]) await expect(region(page, name)).toBeVisible();
  // Every part says where it runs.
  await expect(region(page, SEND).getByText("Runs in this browser")).toBeVisible();
  await expect(region(page, SEND).getByText("Live QoreChain call")).toBeVisible();
  await expect(region(page, THIEF).getByText("Live QoreChain call")).toBeVisible();
  // The new parts say where they run: the byte test only in the browser, the rooms part both ways, the criteria nothing.
  await expect(region(page, TAMPER).getByText("Runs in this browser")).toBeVisible();
  await expect(region(page, TAMPER).getByText("Live QoreChain call")).toHaveCount(0);
  await expect(region(page, ROOMS).getByText("Runs in this browser").first()).toBeVisible();
  await expect(region(page, ROOMS).getByText("Live QoreChain call").first()).toBeVisible();
  // The jump links land on their sections.
  for (const [name, id] of [
    ["4. Change one byte", "tamper"],
    ["5. Remove a member", "rooms"],
    ["6. The five criteria", "criteria"],
    ["3. Be the thief", "thief"],
  ] as const) {
    await page.getByRole("list", { name: "On this page" }).getByRole("link", { name, exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`#${id}$`));
  }
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath("judge-top.png") });
});

const PARTS: [number, string, string][] = [
  [1, "Send Aria a message", "send"],
  [2, "Make our server lie", "lie"],
  [3, "Be the thief", "thief"],
  [4, "Change one byte", "tamper"],
  [5, "Remove a member", "rooms"],
  [6, "The five criteria", "criteria"],
];

test("the jump bar: a numbered button per part, always in reach, the part being read marked, focus moved to its heading", async ({
  page,
}, info) => {
  await page.goto("/judge");
  const bar = page.getByRole("navigation", { name: "Parts of this page" });
  await expect(bar).toBeVisible();
  await expect(bar.getByRole("link")).toHaveCount(6);
  // No part is marked before one has been reached.
  await expect(bar.locator('[aria-current="location"]')).toHaveCount(0);
  for (const [n, name, id] of PARTS) {
    const link = bar.getByRole("link", { name: new RegExp(`^Part ${n}: ${name}, `) });
    await link.click();
    await expect(page).toHaveURL(new RegExp(`#${id}$`));
    // It lands on the part's heading, below the bar, and a keyboard or screen-reader user starts reading there.
    const heading = page.locator(`#${id}-h`);
    await expect(heading).toBeFocused();
    const [top, barBottom] = await Promise.all([
      heading.evaluate((h) => h.getBoundingClientRect().top),
      bar.evaluate((b) => b.getBoundingClientRect().bottom),
    ]);
    expect(top).toBeGreaterThanOrEqual(barBottom - 1);
    // The bar is still on screen, and marks this part (and only this one).
    expect(await bar.evaluate((b) => b.getBoundingClientRect().top)).toBeLessThanOrEqual(0.5);
    await expect(bar.locator('[aria-current="location"]')).toHaveCount(1);
    await expect(link).toHaveAttribute("aria-current", "location");
    if (info.project.name === "desktop") await expect(bar.getByText(`Part ${n} of 6`)).toBeVisible();
  }
  // Every button is a full-size tap target.
  for (const b of await bar.getByRole("link").all()) {
    const box = (await b.boundingBox())!;
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
  }
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath("jump-bar.png") });
});

test.describe("what our server says about @aria is not there yet", () => {
  // The request is refused on purpose, so that is the one failure this test forgives.
  test.use({ allowFailedUrls: /\/pages\/aria$/ });
  test("the list of parts under the introduction goes to the same places, and a jump works while the page is still loading", async ({
    page,
  }) => {
    // Parts 1 and 2 appear once what our server says about @aria has loaded; until then their places exist.
    await page.route(/\/pages\/aria$/, (r) => r.abort("connectionrefused"));
    await page.goto("/judge");
    await expect(page.locator("#send")).toHaveCount(1);
    await expect(page.locator("#lie")).toHaveCount(1);
    const list = page.getByRole("list", { name: "On this page" });
    await list.getByRole("link", { name: "2. Make our server lie", exact: true }).click();
    await expect(page).toHaveURL(/#lie$/);
    await list.getByRole("link", { name: "6. The five criteria", exact: true }).click();
    await expect(page.locator("#criteria-h")).toBeFocused();
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });
});

test("1. a real sealed message to @aria, and the bytes our server stored for it", async ({ page, request }, info) => {
  test.setTimeout(300_000);
  const sent = stores(page);
  await page.goto("/judge");
  const part = region(page, SEND);
  await expect(part.getByText("This page really is @aria's, checked on QoreChain just now")).toBeVisible({
    timeout: 90_000,
  });
  const text = `Judge page, sealed in a browser. ${Date.now()}`;

  // Too short a note is not sent.
  await part.getByLabel("Message to Aria").fill("short");
  await expect(part.getByRole("button", { name: "Seal and send to @aria" })).toBeDisabled();
  await part.getByLabel("Message to Aria").fill(text);

  const drop = page.waitForResponse((r) => /\/drop\/qor1/.test(r.url()) && r.request().method() === "POST", {
    timeout: 180_000,
  });
  await part.getByRole("button", { name: "Seal and send to @aria" }).click();
  const hash = ((await (await drop).json()) as { hash: string }).hash;
  expect(hash).toMatch(/^[0-9a-f]{64}$/);

  // The receipt: what was sealed, for whom, how the keys were checked, and that nothing went on chain.
  const receipt = part.getByTestId("receipt");
  await expect(receipt.getByText("Sealed for Aria")).toBeVisible({ timeout: 120_000 });
  await expect(receipt.getByText(text)).toBeVisible();
  await expect(receipt.getByText(/^On both QoreChain nodes at block [\d,]+, read by this browser$/)).toBeVisible();
  await expect(receipt.getByText("Nothing", { exact: true })).toBeVisible();
  await expect(receipt.getByText(hash.slice(0, 8))).toBeVisible();

  // The bytes shown are the bytes the API serves for that id: fetched here, independently, and hashed.
  const stored = part.getByTestId("stored-hex");
  await expect(stored).toBeVisible({ timeout: 60_000 });
  const served = Buffer.from(await (await request.get(`${API}/blobs/${hash}`)).body());
  expect(createHash("sha256").update(served).digest("hex")).toBe(hash);
  const shown = ((await stored.textContent()) ?? "").replace(/\s+/g, "");
  expect(shown).toBe(hexOf(served));
  expect(shown).toMatch(/^[0-9a-f]+$/);
  // It is unreadable: no trace of the text, as hex or as text, in the bytes our server holds.
  expect(hexOf(served)).not.toContain(hexOf(Buffer.from(text.slice(0, 12))));
  expect(served.includes(Buffer.from(text.slice(0, 12)))).toBe(false);

  // The checks the browser made on those bytes.
  const checks = part.getByRole("list", { name: "What your browser found in those bytes" });
  await expect(checks.getByText("It is the copy you sealed")).toBeVisible();
  await expect(checks.getByText("No trace of your message")).toBeVisible();
  await expect(checks.getByText("Looks like noise")).toBeVisible();
  await expect(checks.getByText("A stranger's key does not open it")).toBeVisible();
  // The reader count in the envelope's header is the one her signed page asks for: her own key and her pass keys.
  await expect(checks.getByText("Readers match her signed page")).toBeVisible();
  await expect(
    checks.getByText(/^Its header, which anyone can read: sealed to \d+ readers?, with no hints/),
  ).toBeVisible();
  await expect(part.getByLabel("Fetch the same bytes yourself", { exact: true })).toContainText(
    `curl -s ${API}/blobs/${hash}`,
  );

  // Exactly one drop was made, and it is the one shown.
  expect(sent.filter((r) => r.method() === "POST")).toHaveLength(1);
  await noOverflow(page);
  await part.screenshot({ path: info.outputPath("1-send.png") });
});

const LIES = [
  {
    id: "honest",
    button: "Check the real answer",
    verdict: "The real answer passes",
    differs: 0,
    messages: [
      /The name's owner and the page's signature match what QoreChain holds/,
      /The card checks against both nodes/,
    ],
  },
  {
    id: "otherCard",
    button: "Serve Rohan's card",
    verdict: "Your browser refused the lie",
    differs: 2,
    messages: [
      // Caught first by the card hash the owner recorded on the registry (W7.3), before the keys are compared.
      /The sealing card Mizuhiki's server gave is not the one this account recorded on QoreChain\. Nothing was sent\./,
      /the card is for qor1/,
    ],
  },
  {
    id: "swappedKey",
    button: "Swap in the server's key",
    verdict: "Your browser refused the lie",
    differs: 1,
    messages: [
      // Caught first by the card hash the owner recorded on the registry (W7.3), before the keys are compared.
      /The sealing card Mizuhiki's server gave is not the one this account recorded on QoreChain\. Nothing was sent\./,
      /the card names a different ML-KEM-1024 key than the registered one/,
    ],
  },
  {
    id: "editedPage",
    button: "Edit the page",
    verdict: "Your browser refused the lie",
    differs: 1,
    messages: [/This signature does not match the owner's key on chain\./, /the message box never opens/],
  },
  {
    id: "impostor",
    button: "Name a stranger as owner",
    verdict: "Your browser refused the lie",
    differs: 2,
    messages: [
      /QoreChain says @aria belongs to a different account than the one shown\. Nothing was sent\./,
      /the message box never opens/,
    ],
  },
] as const;

test("2. make our server lie: every lie is refused by the visitor's own checks, nothing is uploaded", async ({
  page,
}, info) => {
  test.setTimeout(300_000);
  const sent = stores(page);
  await page.goto("/judge");
  const part = region(page, LIE);
  // What QoreChain says is read first, from both nodes.
  const says = part.getByTestId("chain-says");
  await expect(says.getByText(/on both QoreChain nodes, block [\d,]+/)).toBeVisible({ timeout: 90_000 });
  await expect(says.getByText(/possession proven/)).toBeVisible();

  for (const lie of LIES) {
    await part.getByRole("button", { name: lie.button }).click();
    const result = part.getByTestId(`result-${lie.id}`);
    await expect(result).toBeVisible({ timeout: 120_000 });
    await expect(result.getByText(lie.verdict, { exact: true })).toBeVisible();
    for (const m of lie.messages) await expect(result).toContainText(m);
    await expect(result.getByText("Differs", { exact: true })).toHaveCount(lie.differs);
    await expect(part.getByTestId(`nothing-${lie.id}`)).toContainText(/store anything during this check: 0\./);
    // The lie is told in words, not only by the verdict.
    await expect(result.getByText(/What was changed\./)).toBeVisible();
    await expect(result.getByText("NOT REFUSED")).toHaveCount(0);
    // No step is marked as wrong while the lie as a whole is refused (a lie often changes one thing only), and the
    // control's steps are not marked refused.
    await expect(result.getByText("Accepted: it should have been refused")).toHaveCount(0);
    await expect(result.getByText("Refused: the real answer should pass")).toHaveCount(0);
  }
  // Results replace each other: only the lie run last is open; the others are folded to their verdict, still on the page.
  const open = part.locator('[data-testid^="result-"]:visible');
  await expect(open).toHaveCount(1);
  await expect(part.getByTestId("result-impostor")).toBeVisible();
  const first = part.getByRole("listitem").filter({ has: page.getByTestId("result-honest") });
  await expect(part.getByTestId("result-honest")).toBeHidden();
  // The verdict stays on its line (the folded result holds the same words, hidden).
  await expect(first.getByText("The real answer passes", { exact: true }).first()).toBeVisible();
  const show = first.getByRole("button", { name: "Show details" });
  await expect(show).toHaveAttribute("aria-expanded", "false");
  await show.click();
  await expect(part.getByTestId("result-honest")).toBeVisible();
  await expect(first.getByRole("button", { name: "Hide details" })).toHaveAttribute("aria-expanded", "true");
  await expect(open).toHaveCount(2);
  await first.getByRole("button", { name: "Hide details" }).click();
  await expect(part.getByTestId("result-honest")).toBeHidden();
  // Specific to each lie: what the server said against what the chain said.
  await expect(part.getByTestId("result-editedPage")).toContainText("Brand designer.");
  await expect(part.getByTestId("result-editedPage")).toContainText("that account, but the signature does not verify");
  await expect(part.getByTestId("result-impostor")).toContainText("another account");
  await expect(part.getByTestId("result-otherCard")).toContainText("a different key");

  // Not one request that stores anything, from the first lie to the last.
  expect(sent).toHaveLength(0);
  await noOverflow(page);
  await part.screenshot({ path: info.outputPath("2-lies.png") });
});

test("3. be the thief: the chain refuses the stolen key with its own codes and nothing leaves the account", async ({
  page,
  request,
}, info) => {
  test.setTimeout(300_000);
  await page.goto("/judge");
  const part = region(page, THIEF);
  await expect(part.getByText("The published key is this account's key")).toBeVisible({ timeout: 90_000 });
  await expect(part.getByText(/registered, SHA-256 aa6c377eff/)).toBeVisible();
  await expect(part.getByText(/possession proven/)).toBeVisible();

  const attacks = [
    {
      id: "classical",
      status: "Refused by QoreChain: pqc code 20",
      words: /must include the hybrid signature extension/,
    },
    { id: "forged", status: "Refused by QoreChain: pqc code 21", words: /PQC signature verification failed/ },
    { id: "evm", status: "Refused by QoreChain: no EVM window", words: /has no open EVM authori[sz]ation window/ },
  ] as const;
  for (const a of attacks) {
    const card = part.getByTestId(`attack-${a.id}`);
    await card.getByRole("button", { name: "Try it" }).click();
    const answer = part.getByTestId(`answer-${a.id}`);
    await expect(answer).toBeVisible({ timeout: 120_000 });
    await expect(answer.getByText(a.status, { exact: true })).toBeVisible();
    await expect(answer).toContainText(a.words);
    await expect(answer.getByText("Nothing left the account", { exact: true })).toBeVisible();
    await expect(answer.getByText("ACCEPTED")).toHaveCount(0);
    // The balance read before equals the balance read after.
    const rows = answer.getByRole("list", { name: "Balance before and after" }).or(answer.locator("dl"));
    const dd = (await rows.first().locator("dd").allTextContents()).map((t) => t.trim());
    expect(dd[0]).toBe(dd[1]);
    expect(dd[2]).toBe(dd[3]);
  }
  // Answers replace each other too: the attempt made last is open, the first two are folded to the chain's own words.
  await expect(part.getByTestId("answer-evm")).toBeVisible();
  for (const id of ["classical", "forged"] as const) {
    await expect(part.getByTestId(`answer-${id}`)).toBeHidden();
    const card = part.getByTestId(`attack-${id}`);
    await expect(card.getByText(/^Refused by QoreChain: pqc code 2[01]$/).first()).toBeVisible();
    await card.getByRole("button", { name: "Show details" }).click();
    await expect(part.getByTestId(`answer-${id}`)).toBeVisible();
  }
  // The two native sends: never in a block, on either node.
  for (const id of ["classical", "forged"] as const)
    await expect(part.getByTestId(`answer-${id}`)).toContainText("not in any block, on either node");

  // The chain itself, read from here: nothing the account holds is lower than when the key was published, and no
  // transaction signed by it other than its key registration is on either node.
  const bank = (await (await request.get(`${REST}/cosmos/bank/v1beta1/balances/${stolen.address}`)).json()) as {
    balances: { denom: string; amount: string }[];
  };
  const held = (denom: string) => BigInt(bank.balances.find((b) => b.denom === denom)?.amount ?? "0");
  expect(held("uqor")).toBeGreaterThanOrEqual(BigInt(stolen.heldAtSetup.uqor));
  expect(held("erc20:0x97143B771D34ddb9130b807b135Ae675A5a963CA")).toBeGreaterThanOrEqual(
    BigInt(stolen.heldAtSetup.fusd),
  );
  const q = encodeURIComponent(`"message.sender='${stolen.address}'"`);
  const txs = (await (await request.get(`${RPC}/tx_search?query=${q}&per_page=100`)).json()) as {
    result?: { txs?: { hash: string }[] };
  };
  expect(
    (txs.result?.txs ?? [])
      .map((t) => t.hash.toUpperCase())
      .filter(
        (h) =>
          ![stolen.registerTx, stolen.sealing.kemRegisterTx, stolen.sealing.cardTx ?? ""]
            .map((x) => x.toUpperCase())
            .includes(h),
      ),
  ).toEqual([]);

  await noOverflow(page);
  await part.screenshot({ path: info.outputPath("3-thief.png") });
});

test("3, step 4. open its mail with the stolen key: the classical copy opens, Mizuhiki's envelopes do not", async ({
  page,
}, info) => {
  test.setTimeout(240_000);
  await page.goto("/judge");
  const part = region(page, THIEF);
  const step = part.getByTestId("attack-qday");
  await expect(step.getByRole("heading", { name: "4. Open its mail with the stolen key" })).toBeVisible({
    timeout: 90_000,
  });
  const line = `Wire the deposit on Friday ${Date.now()}`;
  await step.getByLabel("A line to seal").fill(line);
  await expect(step.getByRole("button", { name: "Break the classical key" })).toBeDisabled();
  // Sealing and breaking store nothing on our server.
  const stored = stores(page);
  await step.getByRole("button", { name: "Seal it both ways" }).click();
  await expect(step.getByTestId("qday-sealed")).toContainText("key read on both nodes at block", { timeout: 90_000 });
  await step.getByRole("button", { name: "Break the classical key" }).click();
  const result = step.getByTestId("qday-result");
  await expect(result.getByText("Classical copy: opened with the stolen key")).toBeVisible();
  await expect(result).toContainText(`The thief reads: ${line}`);
  await expect(result.getByText("Mizuhiki envelope: refused by QoreSeal")).toBeVisible();
  await expect(result).toContainText("DECRYPTION_FAILED");
  await expect(result.getByText(/OPENED/)).toHaveCount(0);
  expect(stored).toHaveLength(0);
  // Harvest now: the envelope our server holds for the account, tried the same way.
  await step.getByRole("button", { name: "Try the stored envelope" }).click();
  const harvest = step.getByTestId("qday-harvest");
  await expect(harvest.getByText("The stored envelope stays closed")).toBeVisible({ timeout: 60_000 });
  await expect(harvest).toContainText("DECRYPTION_FAILED");
  await expect(step.getByText("pnpm qday:check", { exact: true })).toBeVisible();
  await noOverflow(page);
  await step.screenshot({ path: info.outputPath("3-qday.png") });
});

/** Requests a page makes to our API or to QoreChain while `run` does its work: the browser-only parts make none. */
async function requestsDuring(page: Page, run: () => Promise<void>): Promise<string[]> {
  const seen: string[] = [];
  const on = (r: Request) => {
    if (r.url().startsWith(API) || /qore\.host/.test(r.url())) seen.push(`${r.method()} ${r.url()}`);
  };
  page.on("request", on);
  try {
    await run();
  } finally {
    page.off("request", on);
  }
  return seen;
}

test("4. one byte, a key that is not a reader, a replay: each refused by the product's own openItem", async ({
  page,
}, info) => {
  test.setTimeout(300_000);
  await page.goto("/judge");
  const part = region(page, TAMPER);
  await expect(part.getByRole("button", { name: "Seal it here" })).toBeEnabled();
  // The other parts load what they read when the page opens: let them finish, so that only this part is measured.
  await expect(region(page, ROOMS).getByTestId("record-checks")).toBeVisible({ timeout: 90_000 });
  await expect(region(page, THIEF).getByText("The published key is this account's key")).toBeVisible({
    timeout: 90_000,
  });
  await page.waitForLoadState("networkidle");

  // Nothing leaves the browser in this whole part: no request to our API, none to QoreChain.
  const made = await requestsDuring(page, async () => {
    // Too short a text is not sealed.
    await part.getByLabel("The text to seal").fill("ab");
    await expect(part.getByRole("button", { name: "Seal it here" })).toBeDisabled();
    const text = `Tamper test, sealed in a browser. ${Date.now()}`;
    await part.getByLabel("The text to seal").fill(text);
    await part.getByRole("button", { name: "Seal it here" }).click();

    // The control: it opens for both readers, with the text, before anything is changed.
    const sample = part.getByTestId("sample");
    await expect(sample.getByText(/^Sealed to 2 readers: [\d,]+ bytes, id [0-9a-f]{16}…/)).toBeVisible();
    await expect(sample.getByRole("list", { name: "The untouched copy" }).getByText("Opens")).toHaveCount(2);
    await expect(sample.getByRole("list", { name: "The untouched copy" })).toContainText(text);

    // One byte in the message: refused as changed, by both readers, with QoreSeal's own words.
    await part.getByRole("button", { name: "Sealed message", exact: true }).click();
    await part.getByRole("button", { name: "Change it and try to open" }).click();
    const byte = part.getByTestId("byte-result");
    await expect(byte.getByText(/in the part called “Sealed message”, went from/)).toBeVisible();
    await expect(byte.getByText("Refused", { exact: true })).toHaveCount(2);
    await expect(byte).toContainText("TAMPERED");
    await expect(byte).toContainText("This item was changed after it was sealed. It was not opened.");
    await expect(byte).toContainText("DECRYPTION_FAILED");
    await expect(byte).toContainText("the payload does not authenticate");
    await expect(byte.getByText(/OPENED: this would be a bug/)).toHaveCount(0);
    // The knot is drawn from the id, so one changed bit redraws it: two different ids, two knots.
    const ids = await byte.locator("figcaption code").allTextContents();
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);
    await expect(byte.getByRole("img", { name: /^Knot of the .*item/ })).toHaveCount(2);

    // One byte in a reader's key capsule: refused too, but not called "changed": QoreSeal cannot tell it from a wrong key.
    await part.getByRole("button", { name: "Key capsule of reader 1" }).click();
    await part.getByRole("button", { name: "Change it and try to open" }).click();
    await expect(part.getByTestId("byte-result")).toContainText("no entry of the envelope opens with this key");
    await expect(part.getByTestId("byte-result").getByText(/OPENED: this would be a bug/)).toHaveCount(0);

    // A key that is not a reader.
    await part.getByRole("button", { name: "Try a stranger's key" }).click();
    const stranger = part.getByTestId("stranger-result");
    await expect(stranger.getByText("Refused", { exact: true })).toBeVisible();
    await expect(stranger).toContainText("NOT_A_READER");
    await expect(stranger).toContainText("DECRYPTION_FAILED");

    // Replays: five, each refused, with the reason QoreSeal gives.
    await part.getByRole("button", { name: "Replay it 5 ways" }).click();
    const replays = part.getByTestId("replay-result");
    await expect(replays.getByRole("listitem")).toHaveCount(5);
    await expect(replays.getByText("Refused", { exact: true })).toHaveCount(5);
    for (const title of ["As a file", "As a payment note", "As a message in a room", "On another network"])
      await expect(replays.getByRole("listitem").filter({ hasText: title })).toContainText("NOT_A_READER");
    await expect(replays.getByRole("listitem").filter({ hasText: "With a context nobody sealed in" })).toContainText(
      "TAMPERED",
    );
    await expect(replays.getByText(/OPENED: this would be a bug/)).toHaveCount(0);

    // Every byte, one at a time: not one changed copy opens, and every byte is accounted for.
    await part.getByRole("button", { name: "Try every byte" }).click();
    const sweep = part.getByTestId("sweep-result");
    await expect(sweep.getByText(/^All [\d,]+ one-byte changes were refused$/)).toBeVisible({ timeout: 120_000 });
    await expect(sweep).toContainText("Opened: 0.");
    const total = Number(((await sweep.getByText(/^All [\d,]+ one-byte/).textContent()) ?? "").replace(/\D/g, ""));
    const tried = await sweep
      .locator("li")
      .evaluateAll((lis) =>
        lis
          .map((li) => /^([\d,]+) of ([\d,]+) refused$/.exec(li.lastElementChild?.textContent ?? ""))
          .map((m) => [m?.[1], m?.[2]]),
      );
    expect(tried.length).toBeGreaterThan(8);
    for (const [refused, of] of tried) expect(refused).toBe(of);
    expect(tried.reduce((n, [, of]) => n + Number((of ?? "0").replace(/,/g, "")), 0)).toBe(total);
  });
  expect(made).toEqual([]);

  // The invoice kind: bound to its number, so other numbers and purposes are refused too.
  await part.getByRole("radio", { name: /An invoice note/ }).check();
  await part.getByRole("button", { name: "Seal it again" }).click();
  await expect(part.getByTestId("sample")).toContainText("context INV-0007");
  await part.getByRole("button", { name: "Replay it 5 ways" }).click();
  const replays = part.getByTestId("replay-result");
  await expect(replays.getByText("Refused", { exact: true })).toHaveCount(5);
  await expect(replays.getByRole("listitem").filter({ hasText: "As another invoice number" })).toContainText(
    "different context",
  );
  await noOverflow(page);
  await part.screenshot({ path: info.outputPath("4-tamper.png") });
});

/** What the page's own "read it yourself" command answers: the registry's `rooms(roomId)` as four words and a flag. */
async function roomOnChain(
  page: Page,
  request: import("@playwright/test").APIRequestContext,
): Promise<{ owner: string; epoch: bigint; members: string; distribution: string }> {
  const shown =
    (await region(page, ROOMS)
      .getByLabel(/^Read the room's record on QoreChain yourself/)
      .textContent()) ?? "";
  const body = /-d '(\{.*\})'/.exec(shown)?.[1];
  expect(body, "the command the page shows has a JSON body").toBeTruthy();
  expect(shown.startsWith(`curl -s ${EVM} `)).toBe(true);
  const answer = (await (await request.post(EVM, { data: JSON.parse(body ?? "{}") })).json()) as { result: string };
  const w = (answer.result.slice(2).match(/.{64}/g) ?? []).map((x) => x);
  const word = (i: number) => w[i] ?? "";
  return {
    owner: `0x${word(0).slice(24)}`,
    epoch: BigInt(`0x${word(1)}`),
    members: `0x${word(2)}`,
    distribution: `0x${word(3)}`,
  };
}

test("5. rooms: remove a member and the next message does not open for them, here and as recorded on testnet", async ({
  page,
  request,
}, info) => {
  test.setTimeout(300_000);
  await page.goto("/judge");
  const part = region(page, ROOMS);
  await expect(part.getByTestId("record-checks")).toBeVisible({ timeout: 90_000 });
  await expect(region(page, THIEF).getByText("The published key is this account's key")).toBeVisible({
    timeout: 90_000,
  });
  await page.waitForLoadState("networkidle");

  // A. In this browser: three people, four steps, in order.
  const run = part.getByTestId("rooms-browser");
  await expect(run.getByRole("button", { name: /^2\. Ana writes/ })).toBeDisabled();
  const made = await requestsDuring(page, async () => {
    await run.getByRole("button", { name: "1. Start the room" }).click();
    await expect(run.getByTestId("matrix")).toBeVisible();
    await expect(run.getByTestId("person-Cleo")).toContainText("holds the key of epoch 1");
    await run.getByRole("button", { name: /^2\. Ana writes/ }).click();
    await expect(run.getByTestId("matrix").getByText("Opens", { exact: true })).toHaveCount(6);
    await run.getByRole("button", { name: "3. Remove Cleo" }).click();
    await expect(run.getByTestId("person-Cleo")).toContainText("removed");
    await run.getByRole("button", { name: /^4\. Ana writes again/ }).click();
    await expect(run.getByTestId("cleo-tries")).toBeVisible();
  });
  expect(made, "part A makes no request at all").toEqual([]);
  // The table: 12 cells, 10 open, Cleo refused the epoch 2 key and message, each with QoreSeal's code.
  const matrix = run.getByTestId("matrix");
  await expect(matrix.getByText("Opens", { exact: true })).toHaveCount(10);
  await expect(matrix.getByText("Refused", { exact: true })).toHaveCount(2);
  await expect(matrix.getByText("NOT_A_RECIPIENT")).toHaveCount(1);
  await expect(matrix.getByText("UNKNOWN_EPOCH")).toHaveCount(1);
  await expect(matrix.getByText("Refused: this should have opened")).toHaveCount(0);
  const tries = run.getByTestId("cleo-tries");
  await expect(tries.getByText("Refused", { exact: true })).toHaveCount(4);
  await expect(tries).toContainText("NOT_A_RECIPIENT");
  await expect(tries).toContainText("UNKNOWN_EPOCH");
  await expect(tries).toContainText("the batch does not authenticate under the key of its epoch");
  await expect(tries.getByText(/OPENED: this would be a bug/)).toHaveCount(0);
  await run.getByRole("button", { name: "Start over" }).click();
  await expect(run.getByTestId("matrix")).toHaveCount(0);

  // B. The recorded run: read back from both QoreChain nodes, and compared with the record.
  const rec = part.getByTestId("rooms-recorded");
  const checks = rec.getByTestId("record-checks");
  await expect(checks).toBeVisible({ timeout: 90_000 });
  await expect(checks.getByText("Matches", { exact: true })).toHaveCount(8);
  await expect(checks.getByText("DOES NOT MATCH")).toHaveCount(0);
  await expect(rec.getByText("The record is what QoreChain holds")).toBeVisible();
  await expect(rec.getByText(/on both QoreChain nodes, block [\d,]+/)).toBeVisible();

  // Source of truth: the chain, asked with the command the page shows, against the record file fetched on its own.
  const file = (await (await request.get(new URL("/evidence/room-removal.json", page.url()).href)).json()) as {
    people: { evm: string }[];
    epochs: { epoch: number; membershipHash: string; distributionHash: string; txHash: string }[];
  };
  const chain = await roomOnChain(page, request);
  expect(chain.owner.toLowerCase()).toBe(file.people[0]?.evm.toLowerCase());
  expect(chain.epoch).toBe(2n);
  expect(chain.members.toLowerCase()).toBe(file.epochs[1]?.membershipHash.toLowerCase());
  expect(chain.distribution.toLowerCase()).toBe(file.epochs[1]?.distributionHash.toLowerCase());
  for (const e of file.epochs) {
    const r = (await (
      await request.post(EVM, {
        data: { jsonrpc: "2.0", id: 1, method: "eth_getTransactionReceipt", params: [e.txHash] },
      })
    ).json()) as { result: { status: string } | null };
    expect(r.result?.status, `transaction ${e.txHash} succeeded`).toBe("0x1");
  }

  // Try it as Cleo, with the keys the record publishes.
  await rec.getByRole("button", { name: "Try it as Cleo, with her keys" }).click();
  const out = rec.getByTestId("recorded-tries");
  await expect(out).toBeVisible();
  for (const id of ["ana-key2", "ben-msg2", "cleo-msg1"]) {
    await expect(out.getByTestId(`try-${id}`).getByText("Opens", { exact: true })).toBeVisible();
  }
  for (const [id, code] of [
    ["cleo-key2", "NOT_A_RECIPIENT"],
    ["cleo-msg2", "UNKNOWN_EPOCH"],
    ["cleo-forced", "DECRYPTION_FAILED"],
    ["cleo-relabel", "DECRYPTION_FAILED"],
  ] as const) {
    const t = out.getByTestId(`try-${id}`);
    await expect(t.getByText("Refused", { exact: true })).toBeVisible();
    await expect(t).toContainText(code);
  }
  await expect(out.getByText(/OPENED: this would be a bug/)).toHaveCount(0);
  await expect(rec.getByText(/What this record does not show:/)).toBeVisible();
  await noOverflow(page);
  await part.screenshot({ path: info.outputPath("5-rooms.png") });
});

test("6. the five criteria are the README's, each with where to check it and its honest limit", async ({
  page,
  request,
}, info) => {
  await page.goto("/judge");
  const part = region(page, CRITERIA);
  const rows = part.getByTestId("criterion");
  await expect(rows).toHaveCount(5);
  const readme = readFileSync(new URL("../../../README.md", import.meta.url), "utf8");
  for (const name of [
    "Works as described",
    "QoreChain tech, in repo and on chain",
    "Post-quantum correctness and security",
    "Originality",
    "Clarity, UX and documentation",
  ]) {
    await expect(rows.filter({ hasText: name })).toHaveCount(1);
    expect(readme).toContain(`| ${name}`);
  }
  await expect(part.getByText("25 points")).toHaveCount(2);
  await expect(part.getByText("Honest limit", { exact: true }).locator("visible=true").first()).toBeVisible();
  await expect(part.getByText("Testnet only.", { exact: true })).toBeVisible();
  await expect(part.getByText("English only.", { exact: true })).toBeVisible();
  // Every link on this site opens something: the pages and the evidence files, fetched as a stranger would.
  const hrefs = await part
    .getByRole("link")
    .evaluateAll((as) => as.map((a) => (a as HTMLAnchorElement).getAttribute("href") ?? ""));
  const local = [...new Set(hrefs.filter((h) => h.startsWith("/")))];
  expect(local).toEqual(expect.arrayContaining(["/@aria", "/onchain", "/tour", "/evidence/qday-drill.json"]));
  for (const h of local) expect((await request.get(new URL(h, page.url()).href)).status(), h).toBe(200);
  // The on-page links land on the parts they name.
  await part.getByRole("link", { name: "3. Be the thief" }).first().click();
  await expect(page).toHaveURL(/#thief$/);
  await noOverflow(page);
  await part.screenshot({ path: info.outputPath("6-criteria.png") });
});

test("all three parts on one page, one after another, then the whole page as a visitor sees it", async ({
  page,
}, info) => {
  test.setTimeout(300_000);
  const sent = stores(page);
  await page.goto("/judge");
  const send = region(page, SEND);
  await expect(send.getByText("This page really is @aria's, checked on QoreChain just now")).toBeVisible({
    timeout: 90_000,
  });
  await send.getByLabel("Message to Aria").fill(`All three parts, one page. ${Date.now()}`);
  await send.getByRole("button", { name: "Seal and send to @aria" }).click();
  await expect(send.getByTestId("stored-hex")).toBeVisible({ timeout: 180_000 });
  const stored = sent.length;
  expect(stored).toBeGreaterThan(0);
  // Part 4 offers the words just sent to Aria for sealing here, to readers whose keys this browser holds.
  const tamper = region(page, TAMPER);
  await tamper.getByRole("button", { name: "Use the message from part 1" }).click();
  await expect(tamper.getByLabel("The text to seal")).toHaveValue(/^All three parts, one page\./);

  const lie = region(page, LIE);
  for (const id of ["honest", "otherCard", "editedPage"] as const) {
    const l = LIES.find((x) => x.id === id)!;
    await expect(lie.getByRole("button", { name: l.button })).toBeEnabled({ timeout: 90_000 });
    await lie.getByRole("button", { name: l.button }).click();
    await expect(lie.getByTestId(`result-${id}`).getByText(l.verdict, { exact: true })).toBeVisible({
      timeout: 120_000,
    });
  }
  // The lies uploaded nothing more: only the real send above stored anything.
  expect(sent).toHaveLength(stored);

  const thief = region(page, THIEF);
  for (const id of ["classical", "forged", "evm"]) {
    await thief.getByTestId(`attack-${id}`).getByRole("button", { name: "Try it" }).click();
    await expect(thief.getByTestId(`answer-${id}`).getByText("Nothing left the account", { exact: true })).toBeVisible({
      timeout: 120_000,
    });
  }
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath("judge-full.png"), fullPage: true });
});

test("links: the landing footer, the proof page and the README reach /judge", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "once");
  await page.goto("/");
  await page.getByRole("contentinfo").getByRole("link", { name: "Check it yourself" }).click();
  await expect(page).toHaveURL(/\/judge$/);
  await page.goto("/onchain");
  await page.getByRole("navigation", { name: "Proof" }).getByRole("link", { name: "Check it yourself" }).click();
  await expect(page).toHaveURL(/\/judge$/);
  await expect(page.getByRole("contentinfo").getByRole("link", { name: "Check it yourself" })).toBeVisible();
  const readme = readFileSync(new URL("../../../README.md", import.meta.url), "utf8");
  expect(readme).toContain("https://mizuhiki-app.vercel.app/judge");
});

test("accessibility: no WCAG A or AA violation on the page once its parts have loaded and been used", async ({
  page,
}, info) => {
  test.skip(info.project.name !== "desktop", "once");
  test.setTimeout(300_000);
  await page.goto("/judge");
  await expect(region(page, SEND).getByText("This page really is @aria's")).toBeVisible({ timeout: 90_000 });
  await expect(region(page, LIE).getByTestId("chain-says")).toBeVisible({ timeout: 90_000 });
  await expect(region(page, THIEF).getByText("The published key is this account's key")).toBeVisible({
    timeout: 90_000,
  });
  await expect(region(page, ROOMS).getByTestId("record-checks")).toBeVisible({ timeout: 90_000 });
  // Use the new parts, so their results are on the page when it is checked.
  const tamper = region(page, TAMPER);
  await tamper.getByRole("button", { name: "Seal it here" }).click();
  await tamper.getByRole("button", { name: "Change it and try to open" }).click();
  await tamper.getByRole("button", { name: "Try a stranger's key" }).click();
  await tamper.getByRole("button", { name: "Replay it 5 ways" }).click();
  await expect(tamper.getByTestId("replay-result")).toBeVisible();
  const run = region(page, ROOMS).getByTestId("rooms-browser");
  for (const name of [/^1\. Start the room/, /^2\. Ana writes/, /^3\. Remove Cleo/, /^4\. Ana writes again/])
    await run.getByRole("button", { name }).click();
  await expect(run.getByTestId("cleo-tries")).toBeVisible();
  await region(page, ROOMS).getByRole("button", { name: "Try it as Cleo, with her keys" }).click();
  await expect(region(page, ROOMS).getByTestId("recorded-tries")).toBeVisible();
  // Buttons that just became usable are still fading from their disabled colour: measure contrast once settled.
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))));
  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.nodes.length}`)).toEqual([]);
});

test.describe("QoreChain unreachable", () => {
  test.use({ allowFailedUrls: /qore\.host/ });
  test("every part says so, shows nothing made up, sends nothing, and recovers", async ({ page }, info) => {
    test.skip(info.project.name !== "desktop", "once");
    test.setTimeout(240_000);
    const sent = stores(page);
    await page.route(/qore\.host/, (r) => r.abort("connectionrefused"));
    await page.goto("/judge");
    await expect(region(page, SEND).getByText(/QoreChain could not be reached just now/)).toBeVisible({
      timeout: 120_000,
    });
    await expect(region(page, SEND).getByRole("button", { name: "Seal and send to @aria" })).toBeDisabled();
    await expect(region(page, LIE).getByText(/QoreChain could not be reached just now/)).toBeVisible({
      timeout: 120_000,
    });
    await expect(region(page, LIE).getByRole("button", { name: "Edit the page" })).toBeDisabled();
    await expect(region(page, THIEF).getByText(/QoreChain could not be reached just now/)).toBeVisible({
      timeout: 120_000,
    });
    await expect(region(page, THIEF).getByRole("button", { name: "Try it" }).first()).toBeDisabled();
    // The recorded room says so too, and the parts that run only here still work with QoreChain gone.
    await expect(
      region(page, ROOMS)
        .getByTestId("rooms-recorded")
        .getByText(/QoreChain could not be reached just now/),
    ).toBeVisible({
      timeout: 120_000,
    });
    await expect(region(page, ROOMS).getByTestId("record-checks")).toHaveCount(0);
    await region(page, ROOMS).getByTestId("rooms-browser").getByRole("button", { name: "1. Start the room" }).click();
    await expect(region(page, ROOMS).getByTestId("matrix")).toBeVisible();
    await region(page, TAMPER).getByRole("button", { name: "Seal it here" }).click();
    await expect(region(page, TAMPER).getByTestId("sample")).toBeVisible();
    expect(sent).toHaveLength(0);
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await region(page, THIEF).getByRole("button", { name: "Try again" }).click();
    await expect(region(page, THIEF).getByText("The published key is this account's key")).toBeVisible({
      timeout: 120_000,
    });
  });
});
