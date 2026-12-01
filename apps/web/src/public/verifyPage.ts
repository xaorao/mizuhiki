/**
 * The check a visitor's browser makes on a public page before anything can be sent from it (spec 5.4). It lives in
 * `@mizuhiki/send`, so that this page, /judge, the command line and the embeddable send button run one copy of it:
 * the page names the account our server says owns it, QoreChain says that account owns the name, and the page's
 * ML-DSA-87 signature checks against the key QoreChain has registered for that account.
 */
export { CHAIN_READS, verifyPage, type PageChainReads, type ServedPage } from "@mizuhiki/send";
