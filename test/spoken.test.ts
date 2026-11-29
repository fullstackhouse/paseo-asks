import { describe, expect, it } from "vitest";
import { SPOKEN_MAX, spokenText } from "../shared/spoken";
import type { Action } from "../shared/asks";

const action = (label: string, fields: Partial<Action> = {}): Action => ({ id: label, label, kind: "resolve", ...fields });

describe("spokenText", () => {
  it("reads the title, the body's first paragraph as plain words, and the options", () => {
    expect(
      spokenText({
        title: "Keep carts in Redis or Postgres?",
        status: "open",
        body: "**Carts** need a home before `CartStore` is fixed; see [the spike](https://x.dev/pr/1).\n\n| a | b |\n|---|---|\n\nMore detail.",
        actions: [action("Postgres", { recommended: true }), action("Redis"), action("Docs", { kind: "open", url: "https://x.dev" })],
      }),
    ).toBe(
      "Keep carts in Redis or Postgres? Carts need a home before CartStore is fixed; see the spike. Options: Postgres, recommended; Redis.",
    );
  });

  it("skips code, tables and headings to find the first readable paragraph", () => {
    expect(
      spokenText({
        title: "Merge PR #30",
        status: "in_progress",
        body: "## Context\n```ts\nconst a = 1;\n```\n\n| x |\n|---|\n\n- Checks are green\n- One approval",
        actions: [action("Merge", { kind: "send" })],
      }),
    ).toBe("Merge PR #30. Checks are green; One approval.");
  });

  it("caps long text at a word boundary", () => {
    const text = spokenText({ title: "T", status: "done", body: "word ".repeat(400), actions: [] });
    expect(text.length).toBeLessThanOrEqual(SPOKEN_MAX + 1);
    expect(text.endsWith("word…")).toBe(true);
  });
});
