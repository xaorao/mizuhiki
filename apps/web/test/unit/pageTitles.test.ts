import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Every page's own title goes through the root layout's template ("%s · Mizuhiki"), so a title that names the brand
 * itself shows it twice ("Check it yourself · Mizuhiki · Mizuhiki"), in the tab and in the link preview.
 */
const APP = new URL("../../app/", import.meta.url).pathname;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return f === "node_modules" ? [] : files(p);
    return /\.tsx?$/.test(f) ? [p] : [];
  });
}

const layout = readFileSync(join(APP, "layout.tsx"), "utf8");
const template = /template:\s*"([^"]+)"/.exec(layout)?.[1] ?? "";

/** The string titles the app gives its pages: `title: "..."` and `title: `...``, which the template wraps. */
function pageTitles(): { file: string; title: string }[] {
  const out: { file: string; title: string }[] = [];
  for (const f of files(APP)) {
    const src = readFileSync(f, "utf8");
    for (const m of src.matchAll(/\btitle:\s*(["`])((?:(?!\1)[^\\\n])*)\1/g)) {
      const quote = m[1];
      const text = m[2] ?? "";
      // Titles of design-system demos and visible UI copy are not metadata: only page.tsx and layout.tsx files count.
      if (!/(page|layout)\.tsx$/.test(f)) continue;
      out.push({ file: relative(APP, f), title: quote === "`" ? text.replace(/\$\{[^}]*\}/g, "x") : text });
    }
  }
  return out;
}

describe("page titles", () => {
  it("the root layout wraps every page title in the brand once", () => {
    expect(template).toBe("%s · Mizuhiki");
  });

  it("finds the titles of the pages (so this test cannot pass by looking at nothing)", () => {
    const t = pageTitles().map((x) => x.file);
    for (const page of [
      "judge/page.tsx",
      "onchain/page.tsx",
      "tour/page.tsx",
      "proof/page.tsx",
      "proof/[hash]/page.tsx",
      "i/[id]/page.tsx",
      "status/[id]/page.tsx",
      "signup/page.tsx",
    ])
      expect(
        t.some((f) => f === page),
        page,
      ).toBe(true);
  });

  it("no page title names the brand, because the template adds it", () => {
    const named = pageTitles().filter((x) => /mizuhiki/i.test(x.title));
    expect(named.map((x) => `${x.file}: ${x.title}`)).toEqual([]);
  });

  it("no title, once the template is applied, says the brand twice", () => {
    for (const { file, title } of pageTitles()) {
      const shown = template.replace("%s", title);
      expect(shown, file).not.toMatch(/Mizuhiki · Mizuhiki/);
      expect((shown.match(/mizuhiki/gi) ?? []).length, file).toBe(1);
    }
  });
});
