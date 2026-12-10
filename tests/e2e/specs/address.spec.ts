/**
 * Sealing to any QoreChain address, and opening QoreSeal files from other apps (ARCHITECTURE 8s, W7.3).
 * A Mizuhiki owner writes a new sealed message to the QoreX test wallet's address, which has no Mizuhiki card but
 * registered an ML-KEM-1024 key with QoreSeal's standard derivation (qa-evidence/2026-12-09/w73/qx-register-kem.ts):
 * it is sealed with ML-KEM-1024 alone and stored under that address. Wrong input first: not an address, an address
 * with no keys, the owner's own address. Then the other direction: a file sealed to the owner by the QoreSeal library
 * (not by Mizuhiki) opens in the inbox's "Open a sealed file", and a wrong purpose or a file that is not sealed is
 * refused with nothing opened.
 * Source of truth: the envelope stored under the address (the API's own copy, parsed and opened with the QoreSeal
 * library and the wallet's derived key), not the screen. The QoreX sign-in at /open is driven separately, in the real
 * extension (qa-evidence/2026-12-09/w73/qx-open.ts).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { parseEnvelope, open as qsOpen, deriveSealKeys, seal as qsSeal, recipientOf } from "@qorechain/qoreseal";
import { Purpose, deriveAccount, fromUtf8, newPhrase, utf8 } from "@mizuhiki/core";
import { NETWORK } from "@mizuhiki/chain";
import { test, expect } from "./fixtures";
import { PSQL } from "./pg";
import { execFileSync } from "node:child_process";
import { API, ensureOwner, gotoUnlocked, restoreInBrowser } from "./owner";

const OWNER = "mzk-e2e-addr";
const QX = "qor1y5k4e38yjaw962h84tuxlmeud6hv5gq3h35wkh";
const DEV_DB = process.env.DATABASE_URL ?? "postgres://mizuhiki:mizuhiki-local-dev@127.0.0.1:5432/mizuhiki";
const sqlRun = (q: string) => execFileSync(PSQL, [DEV_DB, "-At", "-c", q], { encoding: "utf8" }).trim();

/** The QoreX test wallet's phrase (QA store, testnet only), for its QoreSeal keys. */
function qxSeal() {
  const all = JSON.parse(readFileSync(`${homedir()}/.secrets/qorechain/qa-money-personas.json`, "utf8")) as Record<
    string,
    { phrase: string }
  >;
  return deriveSealKeys({ mnemonic: all["qm-qorex"]?.phrase ?? "" });
}

test("seal to a bare QoreChain address with ML-KEM-1024 alone; open a QoreSeal file from another app", async ({
  page,
}, info) => {
  test.skip(info.project.name !== "desktop", "one account's flow, once, on desktop");
  test.setTimeout(600_000);
  // The ML-KEM-only path is for an address with no reader card (W8.2): the QoreX test wallet may have made one at /open,
  // and a sender rightly prefers it, so it is cleared first (the reader-key run makes a new one when it needs it).
  sqlRun(`delete from reader_cards where address = '${QX}'`);
  const owner = await ensureOwner("e2e-addr-owner", OWNER);
  await restoreInBrowser(page, owner.phrase);
  await gotoUnlocked(page, "/app/inbox");

  // ---- a new sealed message: wrong input first
  await page.getByRole("button", { name: "New sealed message" }).click();
  const sheet = page.getByRole("dialog", { name: "New sealed message" });
  await expect(sheet).toBeVisible();
  await sheet.getByLabel("Message").fill("Your lease renewal is signed; the copy is in your Mizuhiki folder.");
  const to = sheet.getByLabel("To");
  await to.fill(`${owner.address.slice(0, -1)}${owner.address.endsWith("q") ? "p" : "q"}`);
  await sheet.getByRole("button", { name: "Seal and send" }).click();
  await expect(sheet.getByText("That is not a QoreChain address. Check it and try again.")).toBeVisible();
  await to.fill(owner.address);
  await sheet.getByRole("button", { name: "Seal and send" }).click();
  await expect(sheet.getByText("That is you. Pick someone else.")).toBeVisible();
  const nobody = deriveAccount(newPhrase()).address.bech32;
  await to.fill(nobody);
  await sheet.getByRole("button", { name: "Seal and send" }).click();
  await expect(page.getByText(/no post-quantum key on QoreChain yet/)).toBeVisible({ timeout: 60_000 });
  await page.screenshot({ path: info.outputPath("01-no-keys.png"), fullPage: true });
  await page.getByRole("button", { name: "Back to editing" }).click();

  // ---- the QoreX wallet's address: sealed to its ML-KEM-1024 key alone
  const before = Number(sqlRun(`select count(*) from envelopes where owner = '${QX}'`));
  await sheet.getByLabel("To").fill(QX);
  await sheet.getByRole("button", { name: "Seal and send" }).click();
  await expect(page.getByText("Sealed and sent")).toBeVisible({ timeout: 120_000 });
  await expect(page.getByText(/They collect it at .*\/open with their wallet\./)).toBeVisible();
  await expect(page.getByText("ML-KEM-1024 alone, to the key this address registered on QoreChain")).toBeVisible();
  await page.screenshot({ path: info.outputPath("02-sealed-to-address.png") });
  // Source of truth: the API holds one more envelope for the address; it is ML-KEM-only and opens with the wallet's key.
  const hash = sqlRun(`select hash from envelopes where owner = '${QX}' order by created_at desc limit 1`);
  expect(Number(sqlRun(`select count(*) from envelopes where owner = '${QX}'`))).toBe(before + 1);
  const bytes = new Uint8Array(await (await fetch(`${API}/blobs/${hash}`)).arrayBuffer());
  expect(parseEnvelope(bytes).mode).toBe("mlkem");
  const opened = JSON.parse(
    fromUtf8(qsOpen({ chainId: NETWORK.chainId, purpose: Purpose.message, envelope: bytes, keys: qxSeal() })),
  ) as { text: string; from?: string };
  expect(opened.text).toBe("Your lease renewal is signed; the copy is in your Mizuhiki folder.");
  expect(opened.from).toBe(owner.address);
  writeFileSync(info.outputPath("sealed-to-qorex.hash"), hash);
  await page.getByRole("button", { name: "Done" }).click();

  // ---- the other direction: a QoreSeal file made by another app, sealed to this account
  const other = qsSeal({
    chainId: NETWORK.chainId,
    purpose: "acme:notes/v2",
    recipients: [recipientOf(owner.seal)],
    plaintext: utf8("Board notes, Thursday: approve the Q3 plan."),
  });
  const file = info.outputPath("board-notes.qseal");
  writeFileSync(file, other);
  writeFileSync(info.outputPath("not-sealed.txt"), "just text");
  await page.getByRole("button", { name: "Open a sealed file" }).click();
  const opener = page.getByRole("dialog", { name: "Open a sealed file" });
  await opener.getByLabel("Sealed file").setInputFiles(info.outputPath("not-sealed.txt"));
  await expect(opener.getByText("not-sealed.txt is not a QoreSeal envelope.")).toBeVisible();
  await expect(opener.getByRole("button", { name: "Open with my key" })).toBeDisabled();
  await opener.getByLabel("Sealed file").setInputFiles(file);
  await expect(opener.getByText(/Sealed with ML-KEM-1024 and X25519\. One reader\./)).toBeVisible();
  // The wrong purpose: not opened.
  await opener.getByRole("button", { name: "Open with my key" }).click();
  await expect(opener.getByText("Not opened")).toBeVisible();
  await opener.getByLabel("Purpose").fill("acme:notes/v2");
  await opener.getByRole("button", { name: "Open with my key" }).click();
  await expect(opener.getByLabel("Opened text")).toHaveText("Board notes, Thursday: approve the Q3 plan.");
  await page.screenshot({ path: info.outputPath("03-opened-foreign.png") });
});

test("the new message sheet and the open-a-file sheet fit a phone", async ({ page }, info) => {
  test.skip(info.project.name !== "phone", "phone layout");
  const owner = await ensureOwner("e2e-addr-owner", OWNER);
  await restoreInBrowser(page, owner.phrase);
  await gotoUnlocked(page, "/app/inbox");
  for (const [button, title] of [
    ["New sealed message", "New sealed message"],
    ["Open a sealed file", "Open a sealed file"],
  ] as const) {
    await page.getByRole("button", { name: button }).click();
    const d = page.getByRole("dialog", { name: title });
    await expect(d).toBeVisible();
    const w = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(w).toBeLessThanOrEqual(0);
    await page.screenshot({ path: info.outputPath(`phone-${button.replace(/ /g, "-").toLowerCase()}.png`) });
    await d.getByRole("button", { name: /close/i }).first().click();
  }
});
