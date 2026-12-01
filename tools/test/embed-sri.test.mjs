// The fixed button script (embed/send.v1.js) is pinned by sites with the Subresource Integrity hash the READMEs print.
// A change to that file would break every site that pinned it, so the hash in the docs must always be the file's.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const root = new URL("../../", import.meta.url);
const file = readFileSync(new URL("apps/web/public/embed/send.v1.js", root));
const hash = `sha384-${createHash("sha384").update(file).digest("base64")}`;

describe("the fixed embed script", () => {
  for (const doc of ["README.md", "packages/send/README.md"]) {
    it(`is pinned in ${doc} by its own hash`, () => {
      const text = readFileSync(new URL(doc, root), "utf8");
      const shown = [...text.matchAll(/send\.v1\.js"\s+integrity="(sha384-[A-Za-z0-9+/=]+)"/g)].map((m) => m[1]);
      expect(shown.length).toBeGreaterThan(0);
      for (const h of shown) expect(h).toBe(hash);
    });
  }
});
