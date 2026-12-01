import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Purpose,
  deriveAccount,
  fromBase64Url,
  fromUtf8,
  newPhrase,
  openItem,
  publicRecipient,
  recipientOfAddress,
  replyAddress,
  replyKeys,
  sha256Hex,
  toBase64Url,
  type FormDef,
  type RecipientCard,
} from "@mizuhiki/core";
import { parseOpened, type InboxRow } from "@/inbox/model";
import { parsePayload } from "@/forms/results/open";
import { newStatusLink, replyAddressOf, statusWhat } from "@/replies/model";

// Replies for file request uploads and form answers (ARCHITECTURE 8n): the visitor's side of a form (what its browser
// seals and sends), and how the owner's device reads the reply address back out of an upload or an answer.
const keys = deriveAccount(newPhrase());
const OWNER = keys.address.bech32;

vi.mock("@mizuhiki/chain", async (orig) => ({
  ...(await orig<typeof import("@mizuhiki/chain")>()),
  // The owner's sealing key, as QoreChain would give it (the real read needs the network).
  resolveOwner: vi.fn(() => Promise.resolve(publicRecipient(keys.seal))),
}));
vi.mock("@/lib/passKeys", () => ({ passRecipients: vi.fn(() => Promise.resolve([])) }));

afterEach(() => vi.unstubAllGlobals());

interface Posted {
  url: string;
  body: Record<string, unknown>;
}
/** A server that takes a drop: the hash it answers is the hash of the envelope it was sent, as the real one's is. */
function stubServer(status?: boolean): Posted[] {
  const posted: Posted[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      const json = (b: unknown) =>
        Promise.resolve(
          new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } }),
        );
      if (url.endsWith("/drop/config")) return json({ powBits: 0, chunkBytes: 1, maxChunks: 1 });
      if (typeof init?.body !== "string") throw new Error("expected a JSON body");
      const body = JSON.parse(init.body) as { envelope: string } & Record<string, unknown>;
      posted.push({ url, body });
      return json({
        hash: sha256Hex(fromBase64Url(body.envelope)),
        expiresAt: new Date().toISOString(),
        readers: 1,
        ...(status === undefined ? {} : { status }),
      });
    }),
  );
  return posted;
}

// The card is handed over so the form's code does not fetch it; the (mocked) key read ignores it.
const ownerCard = {} as RecipientCard;
const def = {
  v: 1,
  id: "frmuploads01",
  owner: OWNER,
  name: "kinari",
  slug: "intake",
  title: "Intake",
  description: "",
  blocks: [],
  endings: [{ id: "end", title: "Thanks", body: "" }],
  logic: [],
  readers: [],
  version: 1,
} as unknown as FormDef;
const payload = {
  v: 1 as const,
  formId: def.id,
  formVersion: 1,
  answers: { name: "Hana" },
  hidden: {},
  ending: "end",
  startedAt: new Date().toISOString(),
  submittedAt: new Date().toISOString(),
};

describe("what a form respondent's browser sends", () => {
  it("seals the reply address inside the answers and sends only the status id beside them", async () => {
    const { submitAnswers } = await import("@/forms/submit");
    const posted = stubServer(true);
    const link = newStatusLink(OWNER);
    const r = await submitAnswers({
      def,
      ownerCard,
      payload,
      files: {},
      reply: link.address,
      onStep: () => undefined,
    });
    expect(r.status).toBe(true);
    expect(posted).toHaveLength(1);
    const body = posted[0]?.body ?? {};
    expect(body).toMatchObject({ kind: "form", ref: `form:${def.id}`, status: { id: link.address.id } });
    // The id is all the server is told: no seed, no key, not even the reply key's public half, outside the envelope.
    const outside = JSON.stringify({ ...body, envelope: undefined });
    expect(outside).not.toContain(toBase64Url(link.seed));
    expect(outside).not.toContain(link.address.mlkem);
    expect(outside).not.toContain(link.address.x25519);
    // The address is in the envelope, readable only with the owner's key, and it names a key only the link's seed holds.
    const sealed = fromBase64Url(String(body.envelope));
    expect(Buffer.from(sealed).includes(Buffer.from(link.address.id))).toBe(false);
    const opened = JSON.parse(
      fromUtf8(openItem({ purpose: Purpose.form(def.id), envelope: sealed, keys: keys.seal })),
    ) as { answers: Record<string, string>; replyTo: unknown };
    expect(opened.answers).toEqual({ name: "Hana" });
    expect(opened.replyTo).toEqual(link.address);
    expect(opened.replyTo).toEqual(replyAddress(link.seed));
    expect(recipientOfAddress(opened.replyTo).id).toBe(link.address.id);
    // The reply key is not the owner's, and the owner's key is not the reply key.
    expect(() => openItem({ purpose: Purpose.form(def.id), envelope: sealed, keys: replyKeys(link.seed) })).toThrow();
  });

  it("reports that the server could not set the status up, so the ending never shows a link that goes nowhere", async () => {
    const { submitAnswers } = await import("@/forms/submit");
    stubServer(false);
    const link = newStatusLink(OWNER);
    const r = await submitAnswers({
      def,
      ownerCard,
      payload,
      files: {},
      reply: link.address,
      onStep: () => undefined,
    });
    expect(r.status).toBe(false);
  });

  it("sends no status and no reply address when the respondent turned the link off", async () => {
    const { submitAnswers } = await import("@/forms/submit");
    const posted = stubServer();
    const r = await submitAnswers({ def, ownerCard, payload, files: {}, onStep: () => undefined });
    expect(r).not.toHaveProperty("status");
    const body = posted[0]?.body ?? {};
    expect("status" in body).toBe(false);
    const opened = JSON.parse(
      fromUtf8(
        openItem({ purpose: Purpose.form(def.id), envelope: fromBase64Url(String(body.envelope)), keys: keys.seal }),
      ),
    ) as Record<string, unknown>;
    expect("replyTo" in opened).toBe(false);
  });
});

describe("the owner's device reads the reply address", () => {
  const link = newStatusLink(OWNER);
  const row = (kind: string, ref: string | null): Pick<InboxRow, "kind" | "ref" | "at"> => ({
    kind,
    ref,
    at: new Date().toISOString(),
  });
  const bytes = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));

  it("from a form answer in the inbox", () => {
    const o = parseOpened(
      row("form", "form:frmuploads01"),
      Purpose.form("frmuploads01"),
      bytes({ ...payload, replyTo: link.address }),
    );
    expect(o.kind).toBe("form");
    expect(o.kind === "form" && replyAddressOf(o)).toEqual(link.address);
  });

  it("from an upload to a file request in the inbox", () => {
    const o = parseOpened(
      row("filedrop", "freq:abc"),
      Purpose.message,
      bytes({
        v: 1,
        kind: "message",
        text: "my W-2",
        files: [],
        request: { id: "abc", title: "Q4" },
        replyTo: link.address,
      }),
    );
    expect(o.kind === "message" && o.request).toEqual({ id: "abc", title: "Q4" });
    expect(o.kind === "message" && replyAddressOf(o)).toEqual(link.address);
  });

  it("and finds nothing when there is none, or when it is damaged, whatever the item", () => {
    const none = parseOpened(row("form", "form:frmuploads01"), Purpose.form("frmuploads01"), bytes(payload));
    expect(none.kind === "form" && "replyTo" in none).toBe(false);
    expect(replyAddressOf(none as { replyTo?: unknown })).toBeNull();
    for (const replyTo of ["text", 7, [1], { ...link.address, mlkem: "AAAA" }, { ...link.address, id: "nope" }]) {
      const o = parseOpened(
        row("form", "form:frmuploads01"),
        Purpose.form("frmuploads01"),
        bytes({ ...payload, replyTo }),
      );
      expect(replyAddressOf(o as { replyTo?: unknown })).toBeNull();
    }
  });
});

describe("form results", () => {
  const link = newStatusLink(OWNER);

  it("keeps a respondent's reply address, and ignores a malformed one without losing the answers", () => {
    const ok = parsePayload(def.id, { ...payload, replyTo: link.address });
    expect(ok.replyTo).toEqual(link.address);
    expect(ok.answers).toEqual({ name: "Hana" });
    for (const replyTo of ["text", 7, [1, 2], true]) {
      const p = parsePayload(def.id, { ...payload, replyTo });
      expect(p.answers).toEqual({ name: "Hana" });
      expect(p.replyTo).toBeUndefined();
    }
    expect(parsePayload(def.id, payload).replyTo).toBeUndefined();
  });

  it("still refuses an answer that belongs to another form", () => {
    expect(() => parsePayload("other", { ...payload, replyTo: link.address })).toThrow();
  });
});

describe("what the status page calls what was sent", () => {
  it("says message, files or answers, and falls back to message for anything it does not know", () => {
    expect(statusWhat("message")).toBe("message");
    expect(statusWhat("filedrop")).toBe("files");
    expect(statusWhat("form")).toBe("answers");
    for (const k of [undefined, "", "paynote", "invoice", "FORM", "<b>form</b>"]) expect(statusWhat(k)).toBe("message");
  });
});
