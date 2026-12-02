import type { Action, Ask } from "../shared/asks";
import { askKey } from "./hosted";

export { askKey };

/**
 * Asks swiped away as "later", oldest swipe first. Kept for the plugin's lifetime like reply drafts, so leaving the
 * deck and coming back keeps them at the back; nothing is stored on the server, the ask still waits on you.
 */
let later: string[] = [];

export function laterKeys(): readonly string[] {
  return later;
}

/** Sends the ask to the back of the deck, behind every ask already put off. */
export function putOff(ask: Pick<Ask, "workspaceId" | "id">): void {
  const key = askKey(ask);
  later = [...later.filter((item) => item !== key), key];
}

/** Puts the put-off order back as it was, for Undo after a Later. */
export function restoreLater(keys: readonly string[]): void {
  later = [...keys];
}

/** For tests. */
export function resetLater(): void {
  later = [];
}

/**
 * The deck: `queue` (asks waiting on you, oldest first) with the put-off ones moved to the back in the order they
 * were put off, and `hidden` (answered, waiting for the refetch to move them out) left out.
 */
export function deckOrder(queue: readonly Ask[], putOffKeys: readonly string[], hidden: ReadonlySet<string> = new Set()): Ask[] {
  const shown = queue.filter((ask) => !hidden.has(askKey(ask)));
  const rank = new Map(putOffKeys.map((key, index) => [key, index]));
  const fresh = shown.filter((ask) => !rank.has(askKey(ask)));
  const deferred = shown.filter((ask) => rank.has(askKey(ask))).sort((a, b) => rank.get(askKey(a))! - rank.get(askKey(b))!);
  return [...fresh, ...deferred];
}

/**
 * Answered asks leave the queue at once and stay out until their own host is read again, which moves them out for good
 * (or Undo brings them back). `answered` maps `askKey` to that host's read time when the ask was answered; with several
 * hosts, another host's read must not bring it back.
 */
export function stillHidden(
  answered: ReadonlyMap<string, number>,
  asks: readonly Ask[],
  readAtOf: (ask: Ask) => number,
): ReadonlySet<string> {
  const hidden = new Set<string>();
  for (const ask of asks) {
    const key = askKey(ask);
    if (answered.get(key) === readAtOf(ask)) hidden.add(key);
  }
  return hidden;
}

/** What swiping right presses: the ask's recommended button, unless that only opens a link. */
export function swipeAction(ask: Pick<Ask, "status" | "actions">): Action | undefined {
  if (ask.status !== "open") return undefined;
  return ask.actions.find((action) => action.recommended && action.kind !== "open");
}

/** How far a card has to travel, as a share of its width, for a release to count as a swipe. */
export const SWIPE_SHARE = 0.3;
/** A quick flick counts as a swipe even when short (px/ms). */
export const FLICK_VELOCITY = 0.5;

export type SwipeDirection = "left" | "right";

/** The swipe a released drag makes, if any: far enough or fast enough, and right only when there is something to press. */
export function releasedSwipe(
  dx: number,
  vx: number,
  width: number,
  canSwipeRight: boolean,
): SwipeDirection | undefined {
  const far = Math.abs(dx) > width * SWIPE_SHARE;
  const flick = Math.abs(vx) > FLICK_VELOCITY && Math.abs(dx) > 24;
  if (!far && !flick) return undefined;
  if (dx < 0) return "left";
  return canSwipeRight ? "right" : undefined;
}

/**
 * The deck with the ask you're talking to first: after a dictated reply the ask goes in progress, which takes it out
 * of the queue, but the card stays up so you hear the agent's answer. Gone once the ask closes.
 */
export function withHeld(deck: readonly Ask[], all: readonly Ask[], held: string | null): Ask[] {
  const ask = held ? all.find((candidate) => askKey(candidate) === held) : undefined;
  if (!ask || (ask.status !== "open" && ask.status !== "in_progress")) return [...deck];
  return [ask, ...deck.filter((candidate) => askKey(candidate) !== held)];
}

/** What a read aloud is keyed on: a card is read again only when the words or buttons change, not its status. */
export function readKey(ask: Pick<Ask, "workspaceId" | "id" | "title" | "body" | "actions">): string {
  return JSON.stringify([askKey(ask), ask.title, ask.body ?? "", ask.actions.map((action) => action.label)]);
}
