import { describe, expect, it } from "vitest";
import { domainToUnicode } from "node:url";
import { displayUrl, linkFromPaste, titleFromUrl } from "../../src/editor/blocks";
import { decodePunycode, hostToUnicode } from "../../src/lib/punycode";

// A pasted link becomes a Link block titled after its host (editor/blocks.ts). URL() gives the ASCII form of an
// internationalised host, so a Japanese domain used to be titled "Xn--wgv71a119e".
describe("titleFromUrl: the button title made from a pasted link", () => {
  const title = (text: string) => {
    const u = linkFromPaste(text);
    if (!u) throw new Error(`not a link: ${text}`);
    return titleFromUrl(u);
  };

  it("a Japanese domain is titled in Japanese, never with its xn-- form", () => {
    expect(title("https://日本語.example/パス?q=<b>x</b>")).toBe("日本語");
  });

  it("known sites keep their own spelling", () => {
    expect(title("https://github.com/aria")).toBe("GitHub");
    expect(title("youtube.com/@aria")).toBe("YouTube");
    expect(title("https://www.linkedin.com/in/aria")).toBe("LinkedIn");
    expect(title("https://ko-fi.com/aria")).toBe("Ko-fi");
  });

  it("other scripts and an accented label read as typed", () => {
    expect(title("https://bücher.example")).toBe("Bücher");
    expect(title("пример.рф")).toBe("Пример");
    expect(title("https://www.münchen.de/")).toBe("München");
  });

  it("plain hosts keep the old behaviour", () => {
    expect(title("https://www.youtube.com/@x")).toBe("YouTube");
    expect(title("example.com")).toBe("Example");
  });
});

describe("hostToUnicode", () => {
  it("matches Node's own domainToUnicode on real internationalised hosts", () => {
    for (const host of [
      "xn--wgv71a119e.example",
      "xn--bcher-kva.example",
      "xn--e1afmkfd.xn--p1ai",
      "xn--mnchen-3ya.de",
      "xn--ls8h.la",
      "mail.xn--fiqs8s",
      "example.com",
    ])
      expect(hostToUnicode(host)).toBe(domainToUnicode(host));
  });

  it("a label that is not valid Punycode is kept as it was", () => {
    expect(decodePunycode("99999999999")).toBeUndefined();
    expect(hostToUnicode("xn--99999999999.example")).toBe("xn--99999999999.example");
  });
});

describe("displayUrl: the address shown under “Add a link to …”", () => {
  it("shows the host and path in their own script", () => {
    const u = linkFromPaste("https://日本語.example/パス?q=1");
    expect(u && displayUrl(u)).toBe("https://日本語.example/パス?q=1");
  });
  it("keeps a malformed escape as it is", () => {
    const u = linkFromPaste("https://example.com/%E3%83");
    expect(u && displayUrl(u)).toBe("https://example.com/%E3%83");
  });
  it("a bare host has no trailing slash", () => {
    const u = linkFromPaste("example.com");
    expect(u && displayUrl(u)).toBe("https://example.com");
  });
});
