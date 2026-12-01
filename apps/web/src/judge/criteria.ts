/**
 * The five judging criteria with where to check each in about a minute and its honest limit: the table in README.md
 * ("For judges"), word for word. A unit test reads the README and fails if the two drift apart.
 */
export type Piece = string | { text: string; href: string; code?: boolean };

export interface Criterion {
  name: string;
  weight: number;
  check: Piece[];
  limit: Piece[];
  /** Parts of this page that bear on it, with the part's number as the page shows it. */
  here: { href: string; text: string }[];
}

const REPO = "https://github.com/xaorao/mizuhiki/blob/main";

export const CRITERIA: readonly Criterion[] = [
  {
    name: "Works as described",
    weight: 25,
    check: [
      "Open ",
      { text: "/@aria", href: "/@aria", code: true },
      ", press ",
      "Message",
      ", seal and send: the receipt says what was sealed and for whom. The whole ",
      { text: "two-minute guide", href: "https://github.com/xaorao/mizuhiki#try-it-in-two-minutes" },
      " is an end-to-end test (",
      { text: "judge.spec.ts", href: `${REPO}/tests/e2e/specs/judge.spec.ts`, code: true },
      ").",
    ],
    limit: ["The API runs on our own machine behind a tunnel, not on managed hosting."],
    here: [
      { href: "#send", text: "1. Send Aria a message" },
      { href: "#rooms", text: "5. Remove a member" },
    ],
  },
  {
    name: "QoreChain tech, in repo and on chain",
    weight: 25,
    check: [
      { text: "/onchain", href: "/onchain", code: true },
      " reads our three contracts from both QoreChain nodes and compares their code with this build; ",
      { text: "pnpm verify", href: `${REPO}/tests/testnet/src/verify.ts`, code: true },
      " re-checks it all from a terminal with no wallet. Kits: QoreSeal, QoreSign, QoreChain SDK, QoreX (",
      {
        text: "where each is used",
        href: "https://github.com/xaorao/mizuhiki#encrypted-apps-requirements-and-where-each-is-met",
      },
      ").",
    ],
    limit: ["Testnet only."],
    here: [
      { href: "#lie", text: "2. Make our server lie" },
      { href: "#thief", text: "3. Be the thief" },
      { href: "#rooms", text: "5. Remove a member" },
    ],
  },
  {
    name: "Post-quantum correctness and security",
    weight: 20,
    check: [
      "Every contract write goes through ",
      { text: "_authorise", href: `${REPO}/contracts/src/PqAuth.sol#L68`, code: true },
      ": the key from ",
      { text: "pqcKeyStatus", href: `${REPO}/contracts/src/PqAuth.sol#L57`, code: true },
      ", the signature through ",
      { text: "pqcVerify", href: `${REPO}/contracts/src/PqAuth.sol#L75`, code: true },
      ", a deadline and a nonce. The ",
      { text: "Q-Day Drill record", href: "/evidence/qday-drill.json" },
      ": 136 of 136 attempts refused (110 by the post-quantum rule itself), 0 lost. ",
      { text: "A stolen key we published", href: "/evidence/stolen-key.json" },
      ": try it.",
    ],
    limit: [
      "QoreSeal 0.1.0 awaits external review; web delivery means a server that is taken over could serve changed code.",
    ],
    here: [
      { href: "#thief", text: "3. Be the thief" },
      { href: "#tamper", text: "4. Change one byte" },
      { href: "#rooms", text: "5. Remove a member" },
    ],
  },
  {
    name: "Originality",
    weight: 15,
    check: [
      "A link-in-bio page where everything sent is sealed to the owner's post-quantum key; capsules that open for chosen people if the owner goes quiet; recovery pieces sealed to trusted contacts. ",
      { text: "Product tour", href: "/tour" },
      ".",
    ],
    limit: ["We found no other link-in-bio product that does this; we cannot prove none exists."],
    here: [],
  },
  {
    name: "Clarity, UX and documentation",
    weight: 15,
    check: [
      "The ",
      { text: "tour", href: "/tour" },
      ", ",
      { text: "this README", href: "https://github.com/xaorao/mizuhiki#readme" },
      ", ",
      { text: "ARCHITECTURE", href: `${REPO}/ARCHITECTURE.md` },
      ", ",
      { text: "THREAT_MODEL", href: `${REPO}/THREAT_MODEL.md` },
      ", ",
      { text: "SECURITY_REVIEW", href: `${REPO}/SECURITY_REVIEW.md` },
      ". Every screen is tested on a phone and on desktop, with zero console errors.",
    ],
    limit: ["English only."],
    here: [],
  },
];

/** A criterion's text as plain words, with no link syntax: what the unit test compares against the README. */
export const plain = (pieces: readonly Piece[]): string =>
  pieces.map((p) => (typeof p === "string" ? p : p.text)).join("");
