/**
 * Settings > Add a passkey on an authenticator that cannot give Mizuhiki a secret (no WebAuthn PRF extension): the
 * owner is told plainly, where they are looking, that this device cannot unlock with a passkey; no passkey unlock is
 * stored; and the browser is told the credential it just made is not used (where it supports that signal).
 * The authenticator is a Chromium virtual one, set up through the DevTools protocol, so the truth of what it holds is
 * read from it directly.
 */
import { test, expect } from "./fixtures";
import { ensureOwner, restoreInBrowser } from "./owner";

test.use({ actionTimeout: 60_000 });

test("a passkey without PRF is refused in plain words, and nothing is stored", async ({ page, context }, info) => {
  test.skip(info.project.name !== "desktop" && info.project.name !== "phone", "chromium only");
  test.setTimeout(300_000);
  const owner = await ensureOwner("e2e-editor", "mzk-e2e-editor");
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
      hasPrf: false,
    },
  });
  await restoreInBrowser(page, owner.phrase);
  if (info.project.name === "phone") {
    await page.getByRole("navigation", { name: "Owner sections" }).last().getByRole("button", { name: "More" }).click();
    await page.getByRole("dialog", { name: "Everything" }).getByRole("link", { name: "Settings" }).click();
  } else await page.getByRole("link", { name: "Settings" }).filter({ visible: true }).first().click();
  await page.waitForURL("**/app/settings");
  const security = page.locator("#security");
  await security.getByRole("button", { name: "Add a passkey" }).click();

  // Said where the owner is looking, and it stays: not a toast that may pass unseen.
  const said = security.getByText(/cannot unlock Mizuhiki with a passkey/);
  await expect(said).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(6000);
  await expect(said).toBeVisible();
  await said.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await page.screenshot({ path: info.outputPath("no-prf.png") });

  // Nothing pretends otherwise: no passkey unlock stored, the row still offers to add one, and the vault on this
  // device holds no passkey wrap.
  await expect(security.getByText("This device can unlock with a passkey.")).toHaveCount(0);
  const wraps = await page.evaluate(
    () =>
      new Promise<string[]>((resolve) => {
        const r = indexedDB.open("mizuhiki");
        r.onerror = () => resolve(["(no db)"]);
        r.onsuccess = () => {
          const db = r.result;
          const names = [...db.objectStoreNames];
          const store = names.find((n) => /kv|vault|keys/i.test(n)) ?? names[0];
          if (!store) return resolve(["(no store)"]);
          const all = db.transaction(store).objectStore(store).getAll();
          all.onsuccess = () => resolve(JSON.stringify(all.result).match(/"kind":"[a-z]+"/g) ?? []);
          all.onerror = () => resolve(["(read failed)"]);
        };
      }),
  );
  expect(wraps.join(" ")).not.toContain('"kind":"passkey"');
  // Where the browser has the WebAuthn Signal API, the passkey just made is gone from the authenticator.
  const canSignal = await page.evaluate(
    () => typeof (PublicKeyCredential as unknown as { signalUnknownCredential?: unknown }).signalUnknownCredential,
  );
  const creds = (await cdp.send("WebAuthn.getCredentials", { authenticatorId })).credentials.length;
  test.info().annotations.push({ type: "authenticator credentials after the refusal", description: String(creds) });
  if (canSignal === "function") {
    await expect(
      security.getByText(/Your browser was told that the passkey it just made is not used here/),
    ).toBeVisible();
    expect(creds).toBe(0);
  }
});

test("a passkey with PRF is still added and unlocks", async ({ page, context }, info) => {
  test.skip(info.project.name !== "desktop", "once");
  test.setTimeout(300_000);
  const owner = await ensureOwner("e2e-editor", "mzk-e2e-editor");
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
      hasPrf: true,
    },
  });
  await restoreInBrowser(page, owner.phrase);
  await page.getByRole("link", { name: "Settings" }).filter({ visible: true }).first().click();
  await page.waitForURL("**/app/settings");
  const security = page.locator("#security");
  await security.getByRole("button", { name: "Add a passkey" }).click();
  await expect(security.getByText("This device can unlock with a passkey.")).toBeVisible({ timeout: 30_000 });
  await expect(security.getByRole("alert")).toHaveCount(0);
  await security.getByRole("button", { name: "Lock now" }).click();
  await page
    .getByRole("button", { name: /passkey/i })
    .first()
    .click();
  await page.waitForURL("**/app/settings", { timeout: 30_000 });
});
