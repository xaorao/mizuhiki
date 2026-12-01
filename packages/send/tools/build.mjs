// Bundles the command into one file, dist/mizuhiki.mjs, with every dependency inside it: what the `bin` points at.
import { build } from "esbuild";
import { chmodSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const out = `${root}dist/mizuhiki.mjs`;
await build({
  entryPoints: [`${root}src/cli.ts`],
  outfile: out,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  legalComments: "none",
  // Some dependencies are CommonJS and call require() for Node's own modules.
  banner: {
    js: "import { createRequire as __mzkRequire } from 'node:module'; const require = __mzkRequire(import.meta.url);",
  },
});
chmodSync(out, 0o755);
console.log(`built ${out}`);
