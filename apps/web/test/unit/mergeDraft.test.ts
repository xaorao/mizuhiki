import { describe, expect, it } from "vitest";
import { DEFAULT_THEME, type Block, type Manifest } from "@mizuhiki/core";
import { draftFromManifest, type Draft } from "../../src/editor/state";
import { mergeDrafts } from "../../src/editor/mergeDraft";

const link = (id: string, title: string): Block => ({
  id,
  type: "link",
  on: true,
  archived: false,
  title,
  subtitle: "",
  url: "https://example.org/",
});

const manifest = (blocks: Block[], over: Partial<Manifest> = {}): Manifest => ({
  v: 1,
  name: "aria",
  address: "qor1aria",
  displayName: "Aria",
  bio: "",
  socials: [],
  goal: "business",
  theme: DEFAULT_THEME,
  blocks,
  periodKeys: [],
  version: 1,
  updatedAt: "2026-12-01T10:00:00.000Z",
  ...over,
});

const draft = (blocks: Block[], over: Partial<Manifest> = {}): Draft => draftFromManifest(manifest(blocks, over));
const titles = (d: Draft) => d.manifest.blocks.map((b) => b.title);

describe("two devices editing one draft", () => {
  const A = link("a", "Alpha");
  const base = draft([A]);

  it("keeps a block each device added: nothing is lost", () => {
    const mine = draft([A, link("b", "Device B block")]);
    const theirs = draft([A, link("c", "Device A block")]);
    const r = mergeDrafts(base, mine, theirs);
    expect(r.conflicts).toEqual([]);
    expect(titles(r.merged).sort()).toEqual(["Alpha", "Device A block", "Device B block"]);
  });

  it("puts the other device's new block after the block it followed there", () => {
    const r = mergeDrafts(base, draft([A, link("b", "B")]), draft([A, link("c", "C")]));
    expect(titles(r.merged)).toEqual(["Alpha", "C", "B"]);
  });

  it("takes an edit made on one device only, whichever side it is", () => {
    const edited = { ...A, title: "Alpha 2" };
    expect(titles(mergeDrafts(base, base, draft([edited])).merged)).toEqual(["Alpha 2"]);
    expect(titles(mergeDrafts(base, draft([edited]), base).merged)).toEqual(["Alpha 2"]);
  });

  it("takes a removal made on one device only", () => {
    expect(titles(mergeDrafts(base, base, draft([])).merged)).toEqual([]);
    expect(titles(mergeDrafts(base, draft([]), base).merged)).toEqual([]);
  });

  it("is a conflict when both devices changed the same block, and keeps this device's version", () => {
    const r = mergeDrafts(base, draft([{ ...A, title: "Mine" }]), draft([{ ...A, title: "Theirs" }]));
    expect(r.conflicts).toEqual(["“Mine” was changed on both devices"]);
    expect(titles(r.merged)).toEqual(["Mine"]);
  });

  it("is not a conflict when both devices made the same change", () => {
    const edited = { ...A, title: "Same" };
    expect(mergeDrafts(base, draft([edited]), draft([edited])).conflicts).toEqual([]);
  });

  it("is a conflict when one device removed a block the other changed, and never drops the changed one", () => {
    const edited = { ...A, title: "Alpha 2" };
    const a = mergeDrafts(base, draft([edited]), draft([]));
    expect(a.conflicts).toHaveLength(1);
    expect(titles(a.merged)).toEqual(["Alpha 2"]);
    const b = mergeDrafts(base, draft([]), draft([edited]));
    expect(b.conflicts).toHaveLength(1);
    expect(titles(b.merged)).toEqual(["Alpha 2"]);
  });

  it("merges the page's own fields the same way, and names a field both devices changed", () => {
    const ok = mergeDrafts(base, draft([A], { bio: "My bio" }), draft([A], { displayName: "Aria K" }));
    expect(ok.conflicts).toEqual([]);
    expect(ok.merged.manifest.bio).toBe("My bio");
    expect(ok.merged.manifest.displayName).toBe("Aria K");
    const both = mergeDrafts(base, draft([A], { displayName: "One" }), draft([A], { displayName: "Two" }));
    expect(both.conflicts).toEqual(["The page's name was changed on both devices"]);
    expect(both.merged.manifest.displayName).toBe("One");
  });

  it("carries the newer version and the other device's pass keys, and joins setup progress", () => {
    const mine = { ...draft([A], { version: 3 }), checklist: { done: ["profile" as const], skipped: [] } };
    const theirs = {
      ...draft([A], { version: 5, periodKeys: [] }),
      checklist: { done: ["design" as const], skipped: ["share" as const] },
    };
    const r = mergeDrafts(base, mine, theirs);
    expect(r.merged.manifest.version).toBe(5);
    expect(r.merged.checklist).toEqual({ done: ["profile", "design"], skipped: ["share"] });
  });

  it("is identical when nothing changed anywhere", () => {
    const r = mergeDrafts(base, base, base);
    expect(r.conflicts).toEqual([]);
    expect(titles(r.merged)).toEqual(["Alpha"]);
  });
});
