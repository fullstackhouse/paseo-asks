/**
 * Refuses asks that name their subject by number: "#2516 (Phase 7) waits on #2524: merge #2524 so #2516's CI can
 * pass?" with a "Merge #2524, then #…" button. The human has to open each PR to learn what they're approving, and a
 * narrow card truncates the button before its last number. The instructions already said "no ticket ids" in titles and
 * "no PR number" in labels; agents wrote them anyway. One number stays allowed ("Start once #12 is merged", which the
 * instructions model); the rest belong in links, which the card shows with live state.
 */
const NUMBER = /#\d+/g;

/** Why the ask is hard to read, or null: the title or an action label names more than one PR or issue by number. */
export function unreadableReason(title: string, actionLabels: string[]): string | null {
  for (const [what, text] of [["title", title], ...actionLabels.map((label) => ["action", label])] as const) {
    const numbers = new Set(text.match(NUMBER));
    if (numbers.size > 1) return `the ${what} "${text}" names ${[...numbers].join(", ")} by number`;
  }
  return null;
}

export function checkReadable(title: string, actionLabels: string[]): void {
  const reason = unreadableReason(title, actionLabels);
  if (!reason) return;
  throw new Error(
    `This ask names things by number: ${reason}. Name each PR or issue by what it does ("the tenant schedule-limit fix"), so the human can decide without opening it; the numbers go in links. A title or label names at most one #N. Nothing was saved.`,
  );
}
