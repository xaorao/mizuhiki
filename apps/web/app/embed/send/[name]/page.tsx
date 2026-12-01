import type { Metadata } from "next";
import { SendError, parseName } from "@mizuhiki/send";
import { EmbedSend, type Lookup } from "@/embed/EmbedSend";
import { lookupPage } from "@/lib/server-api";

type Props = { params: Promise<{ name: string }> };

/** The sealed-send frame other websites open with `embed/send.js`. Never indexed: it is a form, not a page. */
export const metadata: Metadata = { title: "Send something private", robots: { index: false, follow: false } };

export default async function Page({ params }: Props) {
  const { name: raw } = await params;
  let name = raw;
  let lookup: Lookup;
  try {
    name = parseName(decodeURIComponent(raw));
    // Looked up here, as the public page does, so a missing page is an answer and not a failed request in the
    // browser. The browser checks what comes back against QoreChain before anything can be sealed.
    const page = await lookupPage(name);
    lookup =
      page.state === "ok"
        ? { state: "ok", served: { record: page.record, card: page.card, registry: page.registry } }
        : { state: page.state, message: page.message };
  } catch (e) {
    lookup = {
      state: "invalid",
      message:
        e instanceof SendError ? e.message.replace(/ Nothing was sent\.$/, "") : `“${raw}” cannot be a Mizuhiki name.`,
    };
  }
  return <EmbedSend name={name} lookup={lookup} />;
}
