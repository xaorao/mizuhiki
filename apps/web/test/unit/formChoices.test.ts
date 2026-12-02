import { describe, expect, it } from "vitest";
import { formProblems, type FormDef, type Question } from "@mizuhiki/core";
import { blankBlock, turnInto } from "@/forms/model";

const def = (blocks: FormDef["blocks"]): FormDef =>
  ({
    v: 1,
    id: "ftest",
    owner: "qor1test",
    name: "test",
    slug: "form-test",
    title: "Studio intake",
    description: "",
    welcome: { enabled: true, button: "Start", showTime: true },
    blocks,
    endings: [{ id: "e1", title: "Thanks", body: "" }],
    logic: [],
    settings: { progress: true, numbers: true, closed: false, notify: true, language: "en" },
    readers: [],
  }) as unknown as FormDef;

describe("new choice questions", () => {
  it("start with empty choices, so untouched examples can never be published as answers", () => {
    for (const kind of ["choice", "checkboxes", "dropdown"] as const) {
      const q = blankBlock(kind) as Extract<Question, { choices: unknown }>;
      expect(q.choices.length).toBeGreaterThan(1);
      for (const c of q.choices) expect(c.label).toBe("");
      expect(formProblems(def([{ ...q, title: "Budget?" }]))).toEqual([
        "Question 1 has an empty choice. Type it, or remove it.",
      ]);
    }
  });
  it("publish once every choice is typed", () => {
    const q = blankBlock("choice") as Extract<Question, { kind: "choice" }>;
    const typed = {
      ...q,
      title: "Budget?",
      choices: q.choices.map((c, i) => ({ ...c, label: ["Small", "Large"][i] ?? "Medium" })),
    };
    expect(formProblems(def([typed]))).toEqual([]);
  });
  it("keep typed choices when the question is turned into another choice kind", () => {
    const q = { ...(blankBlock("choice") as Extract<Question, { kind: "choice" }>), title: "Budget?" };
    const typed = { ...q, choices: q.choices.map((c, i) => ({ ...c, label: `Size ${i}` })) };
    const asDropdown = turnInto(typed, "dropdown") as Extract<Question, { kind: "dropdown" }>;
    expect(asDropdown.choices.map((c) => c.label)).toEqual(["Size 0", "Size 1"]);
  });
});
