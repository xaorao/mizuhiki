/**
 * No server of ours in the trust path (ARCHITECTURE 8k). A visitor seals to @aria: who owns the name, her ML-DSA-87
 * key and her ML-KEM-1024 key are read by the browser from both QoreChain nodes at one block. Then node 2 is made to
 * lie (its answers changed in flight, the way a tampered node would answer): about the signing key, the owner, the
 * sealing key, or where the chain is. Every lie refuses, with nothing uploaded. Node 2 down: the person is asked;
 * "Wait" sends nothing, "Go on with one node" sends and the receipt says so.
 */
import type { Page, Request, Route } from "@playwright/test";
import { test, expect } from "./fixtures";

const NODE2 = /rpc-testnet-2\.qore\.host/;

type Lie = "pq" | "owner" | "kem" | "head";

/** Change one byte of a base64 abci_query answer. */
function flipB64(v: string, at: number): string {
  const b = Buffer.from(v, "base64");
  const i = Math.min(b.length - 1, at);
  b[i] = (b[i] ?? 0) ^ 0x01;
  return b.toString("base64");
}

interface Asked {
  id: number;
  method: string;
  params: { path?: string };
}
interface Answer {
  id?: number;
  result?: { response?: { value?: string | null }; sync_info?: { latest_block_height: string } };
}

/** Make node 2 answer one kind of read differently. Reads go as JSON-RPC batch POSTs; each answer is changed alone. */
async function lie(page: Page, kind: Lie) {
  await page.route(NODE2, async (route: Route) => {
    const req = route.request();
    if (req.method() !== "POST") return route.continue();
    let res;
    let text;
    try {
      res = await route.fetch();
      text = await res.text();
    } catch {
      return; // the test ended or the route was removed while this request was in flight
    }
    const asked = [req.postDataJSON() as Asked | Asked[]].flat();
    const raw = JSON.parse(text) as Answer | Answer[];
    const answers = [raw].flat();
    for (const a of answers) {
      const q = asked.find((x) => x.id === a.id);
      if (!q) continue;
      if (kind === "head" && q.method === "status" && a.result?.sync_info) {
        a.result.sync_info.latest_block_height = "10000000"; // before the registry existed
      } else if (q.method === "abci_query" && a.result?.response?.value) {
        const path = q.params.path ?? "";
        const v = a.result.response.value;
        if (kind === "pq" && path.includes("Query/Account")) a.result.response.value = flipB64(v, 120);
        if (kind === "kem" && path.includes("Query/KEMKey")) a.result.response.value = flipB64(v, 120);
        if (kind === "owner" && path.includes("Query/Storage")) {
          // the storage word is a 0x string inside the answer: change one hex digit of it
          const b = Buffer.from(v, "base64");
          const last = b.length - 1;
          b[last] = b[last] === 0x30 ? 0x31 : 0x30;
          a.result.response.value = b.toString("base64");
        }
      }
    }
    const out = JSON.stringify(Array.isArray(raw) ? answers : answers[0]);
    await route.fulfill({ response: res, body: out }).catch(() => undefined);
  });
}

/** Every upload of a sealed copy, to prove none happened. */
function drops(page: Page): Request[] {
  const seen: Request[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && /\/drop\//.test(r.url())) seen.push(r);
  });
  return seen;
}

async function startSend(page: Page, text: string) {
  await page.getByRole("button", { name: "Message" }).first().click();
  const sheet = page.getByRole("dialog", { name: "Send Aria something private" });
  await sheet.getByRole("button", { name: "Next" }).click();
  await sheet.getByLabel("Message").fill(text);
  await sheet.getByRole("button", { name: "Next" }).click();
  await sheet.getByRole("button", { name: "Seal and send" }).click();
}
const pageChecked = (page: Page) =>
  expect(page.getByText(/This page really is @aria's, checked on QoreChain/)).toBeVisible({ timeout: 60_000 });
const disagreeAlert = (page: Page) =>
  page.getByRole("alert").filter({ hasText: "QoreChain's nodes disagree about this page" });

test("both nodes, read by the browser at one block: the receipt says so, our API is never asked", async ({
  page,
}, info) => {
  const viaApi: string[] = [];
  const nodes = new Set<string>();
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (/\/chain\/qorechain\/pqc\//.test(u.pathname)) viaApi.push(u.pathname);
    if (/^rpc-testnet(-2)?\.qore\.host$/.test(u.host) && r.method() === "POST" && r.postData()?.includes("abci_query"))
      nodes.add(u.host);
  });
  await page.goto("/@aria");
  await pageChecked(page);
  await startSend(page, `Two nodes, one answer. ${Date.now()}`);
  const done = page.getByRole("dialog", { name: "Sealed for Aria" });
  await expect(done).toBeVisible({ timeout: 120_000 });
  await expect(done.getByText(/^On both QoreChain nodes at block [\d,]+, read by this browser$/)).toBeVisible();
  await done.screenshot({ path: info.outputPath("receipt-both-nodes.png") });
  expect(viaApi).toEqual([]);
  expect(nodes).toEqual(new Set(["rpc-testnet.qore.host", "rpc-testnet-2.qore.host"]));
});

for (const [kind, what] of [
  ["pq", "the owner's signing key"],
  ["owner", "who owns the name"],
  ["head", "where the chain is (a block from before the registry existed)"],
] as const) {
  test(`a node that lies about ${what}: the page refuses, nothing is sent`, async ({ page }, info) => {
    test.skip(kind !== "pq" && info.project.name !== "desktop", "one phone run is enough");
    const sent = drops(page);
    await lie(page, kind);
    await page.goto("/@aria");
    const alert = disagreeAlert(page);
    await expect(alert).toBeVisible({ timeout: 120_000 });
    await expect(
      alert.getByText(/gave different answers\. Nothing can be sent from here until they agree/),
    ).toBeVisible();
    if (kind === "pq") await page.screenshot({ path: info.outputPath("disagree-page.png") });
    await expect(page.getByRole("button", { name: "Message" })).toHaveCount(0);
    expect(sent).toHaveLength(0);
    // Once the node tells the truth again, "Check again" verifies the page.
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await alert.getByRole("button", { name: "Check again" }).click();
    await pageChecked(page);
  });
}

test("a node that lies about the sealing key: the send is refused before anything is sealed or uploaded", async ({
  page,
}, info) => {
  test.skip(info.project.name !== "desktop", "one chain run is enough");
  test.setTimeout(240_000);
  const sent = drops(page);
  await lie(page, "kem");
  await page.goto("/@aria");
  await pageChecked(page); // the page itself does not read the sealing key
  await startSend(page, `This should not leave. ${Date.now()}`);
  await expect(page.getByText("Not sent.")).toBeVisible({ timeout: 120_000 });
  await expect(
    page.getByText(/two public nodes give different answers about this account, so nothing was sealed/),
  ).toBeVisible();
  await page.screenshot({ path: info.outputPath("send-refused.png") });
  expect(sent).toHaveLength(0);
});

test.describe("node 2 down", () => {
  // Node 2 is made unreachable on purpose; its failed requests are expected.
  test.use({ allowFailedUrls: NODE2 });

  test("the person is asked: Wait checks nothing and sends nothing", async ({ page }, info) => {
    // Runs on the phone too: the question is a sheet, and it must read well there.
    await page.route(NODE2, (route) => route.abort("connectionrefused"));
    await page.goto("/@aria");
    const ask = page.getByRole("dialog", { name: "Only one QoreChain node answered" });
    await expect(ask).toBeVisible({ timeout: 120_000 });
    await expect(ask.getByText(/Node 2 did not answer just now/)).toBeVisible();
    await ask.screenshot({ path: info.outputPath("one-node-question.png") });
    await ask.getByRole("button", { name: "Wait" }).click();
    await expect(page.getByRole("button", { name: "Message" })).toHaveCount(0);
    await expect(page.getByText(/This page really is @aria's/)).toHaveCount(0);
  });

  test("Go on with one node: the page is checked on node 1, the message sent, and the receipt says so", async ({
    page,
  }, info) => {
    test.skip(info.project.name !== "desktop", "one chain run is enough");
    test.setTimeout(240_000);
    await page.route(NODE2, (route) => route.abort("connectionrefused"));
    await page.goto("/@aria");
    const ask = page.getByRole("dialog", { name: "Only one QoreChain node answered" });
    await expect(ask).toBeVisible({ timeout: 120_000 });
    await ask.getByRole("button", { name: "Go on with one node" }).click();
    await pageChecked(page);
    await startSend(page, `One node, by the sender's choice. ${Date.now()}`);
    const done = page.getByRole("dialog", { name: "Sealed for Aria" });
    await expect(done).toBeVisible({ timeout: 180_000 });
    await expect(
      done.getByText(
        /^On one QoreChain node at block [\d,]+, read by this browser: the other did not answer and you chose to go on$/,
      ),
    ).toBeVisible();
    await done.screenshot({ path: info.outputPath("receipt-one-node.png") });
  });
});
