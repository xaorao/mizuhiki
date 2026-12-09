/**
 * 5.2 Sign-up as a brand-new person, through the real UI, on QoreChain testnet.
 * The only stand-in is funding: the faucet needs a web sign-in, so the test sends
 * real test QOR from the dev wallet to the new address while the screen polls.
 * Every claim is then checked against the chain and the API.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test, expect } from "./fixtures";
import { DENOMS, balanceOf, keyState, parseRelayCall, readWindow, resolveOnChain, waitForTx } from "@mizuhiki/chain";
import { deriveAccount } from "@mizuhiki/core";

const API = process.env.API_URL ?? "http://127.0.0.1:4000";

test.describe.configure({ mode: "serial" });

test("sign up: name, goal, look, blocks, profile, key, setup on chain, live page", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "the chain flow runs once; phone layout is covered below");
  test.setTimeout(420_000);
  const name = `e2e${Date.now().toString(36)}`;

  await page.goto(`/signup?name=${name}`);
  await expect(page.getByRole("heading", { name: "Choose your page name" })).toBeVisible();
  await expect(page.getByText("It's available")).toBeVisible();
  // wrong input first
  await page.getByLabel("Page name").fill("ab");
  await expect(page.getByText("Usernames must be 3 characters or longer")).toBeVisible();
  await expect(page.getByRole("button", { name: "Continue" })).toBeDisabled();
  await page.getByLabel("Page name").fill(name);
  await expect(page.getByText("It's available")).toBeVisible();
  await page.screenshot({ path: info.outputPath("s1-name.png") });
  await page.getByRole("button", { name: "Continue" }).click();

  await expect(page.getByRole("heading", { name: "What is your page for?" })).toBeVisible();
  await page.getByRole("radio", { name: /Business/ }).click();
  await page.screenshot({ path: info.outputPath("s2-goal.png") });
  await page.getByRole("button", { name: "Continue" }).click();

  await page.getByRole("radio", { name: /Kinari/ }).click();
  await page.screenshot({ path: info.outputPath("s3-look.png") });
  await page.getByRole("button", { name: "Continue" }).click();

  await expect(page.getByRole("heading", { name: "What should your page do?" })).toBeVisible();
  await expect(page.getByRole("button", { name: /Pay me/ })).toHaveAttribute("aria-pressed", "true");
  await page.screenshot({ path: info.outputPath("s4-blocks.png") });
  await page.getByRole("button", { name: "Continue" }).click();

  await page.getByLabel("Display name").fill("E2E Studio");
  await page.getByLabel("Bio").fill("Contracts and invoices come through here, sealed.");
  await expect(page.locator("aside").getByRole("heading", { name: "E2E Studio" })).toBeVisible();
  await page.screenshot({ path: info.outputPath("s5-profile.png") });
  await page.getByRole("button", { name: "Continue" }).click();

  await expect(page.getByRole("heading", { name: "Create your key" })).toBeVisible();
  // The words are made just after the step appears.
  await expect(page.locator("ol[aria-label='Your 24 recovery words'] b")).toHaveCount(24);
  const words = await page.locator("ol[aria-label='Your 24 recovery words'] b").allInnerTexts();
  expect(words).toHaveLength(24);
  await page.screenshot({ path: info.outputPath("s6-key.png") });
  const phrase = words.join(" ");
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Save my spare-key sheet" }).click();
  const file = await (await download).path();
  const text = execFileSync("pdftotext", [file, "-"], { encoding: "utf8" });
  expect(text).toContain(`For @${name}`);
  expect(text).toContain(words[0]);
  expect(text).toContain(words[23]);
  expect(text).toContain(deriveAccount(phrase).address.bech32);
  expect(readFileSync(file).length).toBeGreaterThan(1000);
  await page.getByRole("button", { name: "I saved it" }).click();

  await expect(page.getByRole("heading", { name: "Check your words" })).toBeVisible();
  const labels = await page
    .getByLabel(/^Word \d+$/)
    .evaluateAll((els) => els.map((e) => (e as HTMLInputElement).labels?.[0]?.textContent ?? ""));
  const positions = labels.map((l) => Number(l.replace("Word ", "")) - 1);
  // a wrong word first
  await page.getByLabel(labels[0] ?? "", { exact: true }).fill("wrongword");
  await page.getByRole("button", { name: "Check" }).click();
  await expect(page.getByText(`That is not word ${(positions[0] ?? 0) + 1}. Check your sheet.`)).toBeVisible();
  await page.screenshot({ path: info.outputPath("s7-check-wrong.png") });
  for (const [i, p] of positions.entries())
    await page.getByLabel(labels[i] ?? "", { exact: true }).fill(words[p] ?? "");
  await page.getByRole("button", { name: "Check" }).click();

  await expect(page.getByRole("heading", { name: "Lock this device" })).toBeVisible();
  await page.getByLabel("Device passphrase").fill("short");
  await expect(page.getByText("Use at least 10 characters.")).toBeVisible();
  await page.screenshot({ path: info.outputPath("s8-passphrase.png") });
  await page.getByLabel("Device passphrase").fill("lantern river maple tea");
  await page.getByLabel("Type it again").fill("lantern river maple tea");
  await page.getByRole("button", { name: "Lock and continue" }).click();

  await expect(page.getByRole("heading", { name: "Getting your account ready" })).toBeVisible();
  // No faucet: Mizuhiki's testnet sponsor sends the starter test QOR by itself (ARCHITECTURE 8h).
  const sent = page.getByText(/^Mizuhiki sent you 0\.3 test QOR for the network fees of setup\./);
  await expect(sent).toBeVisible({ timeout: 120_000 });
  await expect(page.getByText("Open the faucet")).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("s9-funding.png") });
  const account = deriveAccount(phrase);
  // Source of truth: the sponsor's transaction on QoreChain paid this account exactly 0.3 test QOR.
  const grantTx =
    (await page.getByRole("link", { name: "See the transaction" }).getAttribute("href"))
      ?.split("/tx/")[1]
      ?.split("?")[0] ?? "";
  const gtx = await waitForTx(grantTx);
  expect(gtx.code).toBe(0);
  const send = (
    gtx.tx as {
      body: { memo: string; messages: { to_address: string; amount: { denom: string; amount: string }[] }[] };
    }
  ).body;
  expect(send.memo).toBe("mzk:starter-grant");
  expect(send.messages[0]?.to_address).toBe(account.address.bech32);
  expect(send.messages[0]?.amount).toEqual([{ denom: DENOMS.QOR.denom, amount: "300000" }]);
  // Once the coins are in, the step stops waiting but keeps the receipt: where the test QOR came from stays visible.
  await expect(page.getByText(/This screen moves on by itself/)).toHaveCount(0, { timeout: 120_000 });
  await expect(sent).toBeVisible();
  await page.screenshot({ path: info.outputPath("s9b-funded.png") });

  await expect(page.getByRole("heading", { name: "Your page is live" })).toBeVisible({ timeout: 300_000 });
  await page.screenshot({ path: info.outputPath("done.png") });

  // Source of truth: the chain, then the API.
  const ks = await keyState(
    { address: account.address.bech32, classical: account.classical, pq: account.pq },
    account.seal,
  );
  expect(ks).toMatchObject({ pq: "ours", kem: "ours", possessionProven: true });
  const reg = await resolveOnChain(name);
  expect(reg.owner?.toLowerCase()).toBe(account.address.hex.toLowerCase());
  // The name was claimed through Mizuhiki's relay (ARCHITECTURE 8j): the account never opened an EVM window, and
  // setup cost it only its two key registrations on the native lane.
  expect((await readWindow(account.address.bech32)).found).toBe(false);
  const spent = 300_000n - (await balanceOf(account.address.bech32, DENOMS.QOR.denom));
  expect(spent).toBeGreaterThan(0n);
  expect(spent).toBeLessThan(80_000n);
  const pageRes = (await (await fetch(`${API}/pages/${name}`)).json()) as {
    record: { body: { displayName: string; blocks: { type: string }[] } };
    card: unknown;
  };
  expect(pageRes.record.body.displayName).toBe("E2E Studio");
  expect(pageRes.record.body.blocks.map((b) => b.type)).toEqual(["pay", "message"]);
  expect(pageRes.card).not.toBeNull();
});

/**
 * The relay holds a new account's name claim back (ARCHITECTURE 8l). After 15 seconds the browser asks the person to
 * send it themselves; on a yes it goes from the account's own window, with the starter test QOR, and lands before a
 * relay that reserved the name only now could claim it.
 */
test("sign up while the relay holds the name claim back: the person sends it and gets the name", async ({
  page,
}, info) => {
  test.skip(info.project.name !== "desktop", "the chain flow runs once");
  test.setTimeout(600_000);
  const name = `e2ehold${Date.now().toString(36)}`;
  let held = 0;
  await page.route(/\/relay$/, (route) => {
    const { to = "", data = "" } = JSON.parse(route.request().postData() ?? "{}") as { to?: string; data?: string };
    let fn = "";
    try {
      fn = parseRelayCall(to, data).functionName;
    } catch {
      // not one of our calls: let the relay answer it
    }
    if (route.request().method() === "POST" && (fn === "register" || fn === "claimName")) {
      held++;
      return; // never answered: the relay keeps the signed claim
    }
    return route.continue();
  });

  await page.goto(`/signup?name=${name}`);
  await expect(page.getByText("It's available")).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("radio", { name: /Personal/ }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("radio", { name: /Kinari/ }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByLabel("Display name").fill("Held Claim");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.locator("ol[aria-label='Your 24 recovery words'] b")).toHaveCount(24);
  const words = await page.locator("ol[aria-label='Your 24 recovery words'] b").allInnerTexts();
  const account = deriveAccount(words.join(" "));
  await page.getByLabel("I saved my 24 words somewhere safe").check();
  await page.getByRole("button", { name: "I saved it" }).click();
  const labels = await page
    .getByLabel(/^Word \d+$/)
    .evaluateAll((els) => els.map((e) => (e as HTMLInputElement).labels?.[0]?.textContent ?? ""));
  for (const l of labels)
    await page.getByLabel(l, { exact: true }).fill(words[Number(l.replace("Word ", "")) - 1] ?? "");
  await page.getByRole("button", { name: "Check" }).click();
  await page.getByLabel("Device passphrase").fill("lantern river maple tea");
  await page.getByLabel("Type it again").fill("lantern river maple tea");
  await page.getByRole("button", { name: "Lock and continue" }).click();

  const ask = page.getByRole("dialog", { name: "Send this step yourself?" });
  await expect(ask).toBeVisible({ timeout: 360_000 });
  expect(held).toBeGreaterThan(0);
  await expect(ask.getByText(/You can send this same signed step from your own account/)).toBeVisible();
  await ask.screenshot({ path: info.outputPath("held-claim-question.png") });
  await ask.getByRole("button", { name: "Send it myself" }).click();
  await expect(page.getByRole("heading", { name: "Your page is live" })).toBeVisible({ timeout: 240_000 });
  await page.screenshot({ path: info.outputPath("held-claim-live.png") });

  // Source of truth: QoreChain holds the name for this account, claimed by the account itself in a hybrid-signed
  // native transaction (ARCHITECTURE 8s, W7.1): no EVM window was ever opened for it.
  const reg = await resolveOnChain(name);
  expect(reg.owner?.toLowerCase()).toBe(account.address.hex.toLowerCase());
  const w = await readWindow(account.address.bech32);
  expect(!w.found || !w.live || w.remainingTxs === 0n).toBe(true);
  const left = await balanceOf(account.address.bech32, DENOMS.QOR.denom);
  expect(left).toBeGreaterThan(0n); // the starter test QOR covered setup and the claim
});

test("sign up on a phone: steps fit, no sideways scroll", async ({ page }, info) => {
  test.skip(info.project.name !== "phone", "phone layout");
  await page.goto("/signup?name=phonecheck");
  await expect(page.getByRole("heading", { name: "Choose your page name" })).toBeVisible();
  const [sw, iw] = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
  expect(sw).toBeLessThanOrEqual(iw);
  await page.screenshot({ path: info.outputPath("name-phone.png") });
  // Every step before the account exists, on a phone: each fits with no sideways scroll.
  const fits = async (shot: string) => {
    const [w, i] = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
    expect(w, shot).toBeLessThanOrEqual(i);
    await page.screenshot({ path: info.outputPath(`${shot}.png`), fullPage: true });
  };
  await expect(page.getByText("It's available")).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: "What is your page for?" })).toBeVisible();
  await page.getByRole("radio", { name: /Business/ }).click();
  await fits("goal-phone");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("radio", { name: /Kinari/ }).click();
  await fits("look-phone");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: "What should your page do?" })).toBeVisible();
  await fits("blocks-phone");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByLabel("Display name").fill("Phone Studio");
  await fits("profile-phone");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: "Create your key" })).toBeVisible();
  await expect(page.locator("ol[aria-label='Your 24 recovery words'] b")).toHaveCount(24);
  await fits("key-phone");
});
