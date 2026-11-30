import { describe, expect, it } from "vitest";
import { shortcutFor, shortcutHint, type Shortcuts } from "../client/shortcuts";

const press = (key: string, fields: Partial<Parameters<typeof shortcutFor>[0]> = {}) => {
  const calls: string[] = [];
  const shortcuts: Shortcuts = {
    move: (step) => calls.push(`move ${step}`),
    later: () => calls.push("later"),
    reply: () => calls.push("reply"),
    press: (index) => calls.push(`press ${index}`),
  };
  const shortcut = shortcutFor({ key, metaKey: false, ctrlKey: false, altKey: false, editing: false, ...fields });
  shortcut?.(shortcuts);
  return shortcut ? calls : undefined;
};

describe("split view shortcuts", () => {
  it("moves with j/k and the arrows", () => {
    expect(press("j")).toEqual(["move 1"]);
    expect(press("ArrowDown")).toEqual(["move 1"]);
    expect(press("k")).toEqual(["move -1"]);
    expect(press("ArrowUp")).toEqual(["move -1"]);
  });

  it("presses the nth button on 1-9", () => {
    expect(press("1")).toEqual(["press 0"]);
    expect(press("9")).toEqual(["press 8"]);
    expect(press("0")).toBeUndefined();
  });

  it("replies on r and puts off on l", () => {
    expect(press("r")).toEqual(["reply"]);
    expect(press("l")).toEqual(["later"]);
  });

  it("leaves typing and modifier chords alone", () => {
    expect(press("j", { editing: true })).toBeUndefined();
    expect(press("1", { metaKey: true })).toBeUndefined();
    expect(press("r", { ctrlKey: true })).toBeUndefined();
    expect(press("x")).toBeUndefined();
  });

  it("lists only the keys that do something", () => {
    expect(shortcutHint(0, false)).toBe("J/K move · R reply");
    expect(shortcutHint(1, true)).toBe("J/K move · 1 press · R reply · L later");
    expect(shortcutHint(3, true)).toBe("J/K move · 1–3 press · R reply · L later");
    expect(shortcutHint(12, false)).toBe("J/K move · 1–9 press · R reply");
  });
});
