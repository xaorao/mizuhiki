import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Avatar } from "../src";

// The initials an Avatar shows when there is no photo. They used to be the first character of the first two words,
// so "Kinari <b>Studio</b>" showed "K<".
const badge = (name: string) => {
  const html = renderToStaticMarkup(createElement(Avatar, { name }));
  return /<span aria-hidden="true">([^<]*)<\/span>/.exec(html)?.[1] ?? null;
};

describe("Avatar initials", () => {
  it("come from letters, skipping markup and punctuation", () => {
    expect(badge("Kinari <b>Studio</b> 🌸 木綿")).toBe("KS");
    expect(badge("(Dr.) Ada Lovelace")).toBe("DA");
    expect(badge("«Café» crème")).toBe("CC");
    expect(badge("— Kinari")).toBe("K");
  });

  it("work in any script", () => {
    expect(badge("木綿 花子")).toBe("木花");
    expect(badge("ñandú élan")).toBe("ÑÉ");
    expect(badge("Мария Иванова")).toBe("МИ");
  });

  it("a name with no letters falls back to its first emoji, then to a question mark", () => {
    expect(badge("🌸 ✨")).toBe("🌸");
    expect(badge("<<< >>>")).toBe("?");
    expect(badge("")).toBe("?");
  });
});
