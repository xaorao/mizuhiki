/** /judge, section 6: the five criteria are the README's "For judges" table, word for word, and every link resolves. */
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CRITERIA, plain } from "../../src/judge/criteria";

const readme = readFileSync(new URL("../../../../README.md", import.meta.url), "utf8");

/** Markdown to the words a reader sees: links keep their text, code and bold lose their marks. */
const words = (md: string) =>
  md
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[`*]/g, "")
    .replace(/\s+/g, " ")
    .trim();

function tableRows(): { name: string; weight: number; check: string; limit: string }[] {
  const start = readme.indexOf("## For judges");
  const end = readme.indexOf("\n\n", readme.indexOf("| Clarity", start));
  return readme
    .slice(start, end)
    .split("\n")
    .filter((l) => l.startsWith("|") && !/^\|\s*-/.test(l) && !l.includes("Criterion"))
    .map((l) => {
      const cells = l
        .split("|")
        .slice(1, -1)
        .map((c) => c.trim());
      const head = /^(.*) \((\d+)\)$/.exec(cells[0] ?? "");
      return {
        name: head?.[1] ?? "",
        weight: Number(head?.[2]),
        check: words(cells[1] ?? ""),
        limit: words(cells[2] ?? ""),
      };
    });
}

describe("the five criteria on /judge", () => {
  const rows = tableRows();

  it("are the five rows of the README table", () => {
    expect(rows).toHaveLength(5);
    expect(CRITERIA).toHaveLength(5);
    expect(CRITERIA.map((c) => c.weight).reduce((a, b) => a + b, 0)).toBe(100);
  });

  it("say what the README says, criterion by criterion: name, points, where to check, the honest limit", () => {
    rows.forEach((r, i) => {
      const c = CRITERIA[i]!;
      expect(c.name, `name ${i}`).toBe(r.name);
      expect(c.weight, `weight ${i}`).toBe(r.weight);
      expect(words(plain(c.check)), `check ${i}`).toBe(r.check);
      expect(words(plain(c.limit)), `limit ${i}`).toBe(r.limit);
    });
  });

  it("every link to a file in the repository points at a file that exists, and every on-page link at a part of this page", () => {
    const here = new Set(["send", "lie", "thief", "tamper", "rooms", "criteria"]);
    for (const c of CRITERIA) {
      for (const p of [...c.check, ...c.limit]) {
        if (typeof p === "string") continue;
        const repo = /github\.com\/xaorao\/mizuhiki\/blob\/main\/([^#]+)/.exec(p.href);
        if (repo) expect(existsSync(new URL(`../../../../${repo[1] ?? ""}`, import.meta.url)), p.href).toBe(true);
        if (p.href.startsWith("/evidence/"))
          expect(existsSync(new URL(`../../public${p.href}`, import.meta.url)), p.href).toBe(true);
      }
      for (const h of c.here) expect(here.has(h.href.slice(1)), h.href).toBe(true);
    }
  });
});
