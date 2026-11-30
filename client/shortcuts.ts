/** The split view's keyboard: which key does what, and the hint that lists them. */

export function shortcutHint(actionCount: number, canPutOff: boolean): string {
  const parts = ["J/K move"];
  if (actionCount === 1) parts.push("1 press");
  if (actionCount > 1) parts.push(`1–${Math.min(actionCount, 9)} press`);
  parts.push("R reply");
  if (canPutOff) parts.push("L later");
  return parts.join(" · ");
}

export interface Shortcuts {
  move(step: 1 | -1): void;
  later?(): void;
  reply(): void;
  /** Zero-based button index. */
  press(index: number): void;
}

/** The shortcut a key press triggers, if any. Typing in a field, and chords with modifiers, trigger none. */
export function shortcutFor(event: {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  editing: boolean;
}): ((shortcuts: Shortcuts) => void) | undefined {
  if (event.editing || event.metaKey || event.ctrlKey || event.altKey) return undefined;
  switch (event.key) {
    case "j":
    case "ArrowDown":
      return (shortcuts) => shortcuts.move(1);
    case "k":
    case "ArrowUp":
      return (shortcuts) => shortcuts.move(-1);
    case "r":
      return (shortcuts) => shortcuts.reply();
    case "l":
      return (shortcuts) => shortcuts.later?.();
  }
  if (/^[1-9]$/.test(event.key)) return (shortcuts) => shortcuts.press(Number(event.key) - 1);
  return undefined;
}
