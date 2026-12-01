/**
 * /judge, "Check it yourself": no wallet, no account. 1) A real sealed message to @aria, and the bytes our server
 * stored for it, compared with what the API serves independently. 2) A server that lies about her page and card: the
 * visitor's own checks refuse each lie and nothing is uploaded. 3) The published stolen key, used from the browser:
 * the chain refuses with its own codes and the account's balances do not fall. Desktop and phone.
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
};

const SEND = "Send Aria a sealed message, then look at what our server got";
const LIE = "Make our server lie";
const THIEF = "Be the thief";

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
  const w = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
  expect(w[0]).toBeLessThanOrEqual(w[1]!);
};
const hexOf = (b: Buffer) => b.toString("hex");

test("page: heading, the three parts, where each runs, and no horizontal scroll", async ({ page }, info) => {
  await page.goto("/judge");
  await expect(page.getByRole("heading", { level: 1, name: "Check it yourself" })).toBeVisible();
  for (const name of [SEND, LIE, THIEF]) await expect(region(page, name)).toBeVisible();
  // Every part says where it runs.
  await expect(region(page, SEND).getByText("Runs in this browser")).toBeVisible();
  await expect(region(page, SEND).getByText("Live QoreChain call")).toBeVisible();
  await expect(region(page, THIEF).getByText("Live QoreChain call")).toBeVisible();
  // The jump links land on their sections.
  await page.getByRole("link", { name: "3. Be the thief" }).click();
  await expect(page).toHaveURL(/#thief$/);
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath("judge-top.png") });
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
      /This page's sealing key does not match the key on QoreChain\. Nothing was sent\./,
      /the card is for qor1/,
    ],
  },
  {
    id: "swappedKey",
    button: "Swap in the server's key",
    verdict: "Your browser refused the lie",
    differs: 1,
    messages: [
      /This page's sealing key does not match the key on QoreChain\. Nothing was sent\./,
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
    (txs.result?.txs ?? []).map((t) => t.hash.toUpperCase()).filter((h) => h !== stolen.registerTx.toUpperCase()),
  ).toEqual([]);

  await noOverflow(page);
  await part.screenshot({ path: info.outputPath("3-thief.png") });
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

test("accessibility: no WCAG A or AA violation on the page once its parts have loaded", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "once");
  test.setTimeout(180_000);
  await page.goto("/judge");
  await expect(region(page, SEND).getByText("This page really is @aria's")).toBeVisible({ timeout: 90_000 });
  await expect(region(page, LIE).getByTestId("chain-says")).toBeVisible({ timeout: 90_000 });
  await expect(region(page, THIEF).getByText("The published key is this account's key")).toBeVisible({
    timeout: 90_000,
  });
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
    expect(sent).toHaveLength(0);
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await region(page, THIEF).getByRole("button", { name: "Try again" }).click();
    await expect(region(page, THIEF).getByText("The published key is this account's key")).toBeVisible({
      timeout: 120_000,
    });
  });
});
