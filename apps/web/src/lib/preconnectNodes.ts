import "server-only";
import { preconnect } from "react-dom";
import { NODES } from "@mizuhiki/chain";

/**
 * Open the connections to QoreChain's two public nodes while the page is still loading. A page that checks something
 * on chain (a public page, sign-up, the proof pages) otherwise starts that connection only when its scripts have
 * run, and the first round of reads pays the DNS lookup and the TLS handshake on top of its own round trip. Called
 * from a server component of a page that reads the chain, never from one that only shows text: asking the nodes
 * on a legal page would tell their operators about a visit that needed nothing from them.
 */
export function preconnectNodes(): void {
  for (const n of NODES) preconnect(n.rpc, { crossOrigin: "anonymous" });
}
