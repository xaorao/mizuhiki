/**
 * Break the classical key, from your own machine (ARCHITECTURE 8s, W7.2). It repeats what /judge section 3, step 4
 * shows, with nothing of ours in between but the published file and the stored bytes:
 *  1. reads the published X25519 secret of the throwaway account (apps/web/public/evidence/stolen-key.json),
 *  2. checks that the account's ML-KEM-1024 key on QoreChain (both public nodes) is the one the file names,
 *  3. seals a line to it classically (X25519 + AES-256-GCM) and opens it with the stolen secret: it opens,
 *  4. seals the same line as Mizuhiki does (QoreSeal hybrid) and runs QoreSeal's own `open` with the stolen secret
 *     and an ML-KEM-1024 key of its own: refused,
 *  5. fetches the envelope the API has held for the account (found through the site's /deployment.json) and does the
 *     same: refused.
 * Exit code 0 when every Mizuhiki envelope stayed closed; 1 if any opened.
 *
 *   pnpm qday:check [--site https://mizuhiki-app.vercel.app]
 */
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { NETWORK, kemKeyChecked } from "@mizuhiki/chain";
import { generateSealKeys, open as qsOpen, recipientOf } from "@qorechain/qoreseal";
import {
  Purpose,
  breakWithClassicalHalf,
  bytesOfHex,
  classicalOpen,
  classicalSeal,
  fromUtf8,
  sealItem,
  utf8,
} from "@mizuhiki/core";
import { discoverApi } from "@mizuhiki/send";

const stolen = JSON.parse(
  readFileSync(new URL("../../../apps/web/public/evidence/stolen-key.json", import.meta.url), "utf8"),
) as {
  address: string;
  sealing: {
    x25519SecretKey: string;
    x25519PublicKey: string;
    mlKem1024PublicKeySha256: string;
    harvest: { envelope: string };
  };
};
const siteArg = process.argv.indexOf("--site");
const site = siteArg > 0 ? process.argv[siteArg + 1] : undefined;
const secret = bytesOfHex(stolen.sealing.x25519SecretKey);
const x25519PublicKey = bytesOfHex(stolen.sealing.x25519PublicKey);
let closed = true;
const say = (s: string) => console.log(s);

say(`Account ${stolen.address}: X25519 secret published, ML-KEM-1024 secret not.`);
const { value: kem, check } = await kemKeyChecked(stolen.address);
const kemHash = kem.publicKey ? createHash("sha256").update(kem.publicKey).digest("hex") : null;
if (!kem.publicKey || kemHash !== stolen.sealing.mlKem1024PublicKeySha256)
  throw new Error("QoreChain holds another ML-KEM-1024 key for this account than the file names");
say(
  `  its ML-KEM-1024 key on QoreChain matches the file (${String(check.nodes)} nodes, block ${check.height.toString()})`,
);

const line = `Sealed on ${new Date().toISOString()} by qday-check`;
const classical = await classicalSeal(line, x25519PublicKey);
say(`1. classical copy, opened with the stolen secret: "${await classicalOpen(classical, secret)}"`);

const env = sealItem({
  purpose: Purpose.message,
  readers: [{ mlkemPublicKey: kem.publicKey, x25519PublicKey }],
  plaintext: utf8(line),
});
const fresh = breakWithClassicalHalf({
  envelope: env.envelope,
  purpose: Purpose.message,
  x25519SecretKey: secret,
  mlkemPublicKey: kem.publicKey,
});
closed &&= !fresh.opened;
say(
  `2. Mizuhiki envelope of the same line: ${fresh.opened ? "OPENED (a bug)" : `refused by QoreSeal, ${String(fresh.code)}: ${String(fresh.message)}`}`,
);

// Control: a throwaway key pair whose both halves this script holds. Its envelope opens with both halves and is
// refused with the X25519 half alone, so the refusals above are the missing ML-KEM-1024 secret, not a broken envelope.
const control = generateSealKeys();
const cEnv = sealItem({ purpose: Purpose.message, readers: [recipientOf(control)], plaintext: utf8(line) });
const both = fromUtf8(
  qsOpen({ chainId: NETWORK.chainId, purpose: Purpose.message, envelope: cEnv.envelope, keys: control }),
);
const half = breakWithClassicalHalf({
  envelope: cEnv.envelope,
  purpose: Purpose.message,
  x25519SecretKey: control.x25519SecretKey,
  mlkemPublicKey: control.mlkemPublicKey,
});
if (both !== line || half.opened) throw new Error("the control did not behave: this check proves nothing");
say(`   control: a throwaway key's envelope opens with both halves and is refused with the X25519 half alone`);

const api = await discoverApi(site);
const res = await fetch(`${api}/blobs/${stolen.sealing.harvest.envelope}`);
if (res.ok) {
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (createHash("sha256").update(bytes).digest("hex") !== stolen.sealing.harvest.envelope)
    throw new Error("the API sent other bytes than the envelope asked for");
  const stored = breakWithClassicalHalf({
    envelope: bytes,
    purpose: Purpose.message,
    x25519SecretKey: secret,
    mlkemPublicKey: kem.publicKey,
  });
  closed &&= !stored.opened;
  say(
    `3. the envelope the API has stored for it: ${stored.opened ? "OPENED (a bug)" : `refused by QoreSeal, ${String(stored.code)}`}`,
  );
} else {
  say(`3. the stored envelope is no longer on the API (HTTP ${String(res.status)}): it is kept 30 days`);
}
say(closed ? "Every Mizuhiki envelope stayed closed to the stolen classical key." : "A Mizuhiki envelope opened.");
process.exit(closed ? 0 : 1);
