// Real ML-DSA-87 for the Foundry suite (FOUNDRY_PROFILE=realsig), through vm.ffi, using the same QoreSign functions
// the app signs with (pqKeyFromSeed, pqSign, pqVerify: pure ML-DSA-87, empty context, deterministic signing).
//
//   node mldsa.mjs keygen <seed>               -> abi.encode(bytes publicKey)
//   node mldsa.mjs sign   <seed> <message>     -> abi.encode(bytes signature), checked against its own key first
//   node mldsa.mjs verify <key> <sig> <message> -> abi.encode(bool)
//
// Arguments are 0x hex; a seed is 32 bytes. keygen and sign exit 1 with nothing on stdout on any bad input, so a test
// never receives a key or signature this script did not make and check. verify answers false for anything that does
// not verify, malformed input included, as the pqcVerify precompile does. Seeds here are test fixtures only.
import { ML_DSA_87_SEED_LENGTH, pqKeyFromSeed, pqSign, pqVerify } from "@qorechain/qoresign";
import { encodeAbiParameters, hexToBytes, isHex, toHex } from "viem";

const fail = (why) => {
  process.stderr.write(`mldsa.mjs: ${why}\n`);
  process.exit(1);
};
const bytes = (h, what) => {
  if (!isHex(h, { strict: true }) || h.length % 2 !== 0) fail(`${what} must be 0x hex`);
  return hexToBytes(h);
};
const seedOf = (h) => {
  const s = bytes(h, "seed");
  if (s.length !== ML_DSA_87_SEED_LENGTH) fail(`seed must be ${ML_DSA_87_SEED_LENGTH} bytes`);
  return s;
};
const out = (type, value) => process.stdout.write(encodeAbiParameters([{ type }], [value]));

const [cmd, ...args] = process.argv.slice(2);
if (cmd === "keygen" && args.length === 1) {
  out("bytes", toHex(pqKeyFromSeed(seedOf(args[0])).publicKey));
} else if (cmd === "sign" && args.length === 2) {
  const key = pqKeyFromSeed(seedOf(args[0]));
  const message = bytes(args[1], "message");
  const signature = pqSign(key.secretKey, message);
  if (!pqVerify(key.publicKey, message, signature)) fail("the signature does not verify under its own key");
  out("bytes", toHex(signature));
} else if (cmd === "verify" && args.length === 3) {
  let ok = false;
  try {
    const ok3 = args.every((a) => isHex(a, { strict: true }) && a.length % 2 === 0);
    ok = ok3 && pqVerify(hexToBytes(args[0]), hexToBytes(args[2]), hexToBytes(args[1]));
  } catch {
    ok = false;
  }
  out("bool", ok);
} else {
  fail("usage: keygen <seed> | sign <seed> <message> | verify <key> <sig> <message>");
}
