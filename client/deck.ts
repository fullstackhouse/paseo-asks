import type { Action, Ask } from "../shared/asks";
import { askKey } from "./hosted";

export { askKey };

/**
 * Later and Undo made on this device that its asks may not show yet: `askKey` to put off or not. The server's
 * `putOffAt` decides once it agrees; until then this keeps the card from coming back between the call and the read.
 */
let pending: ReadonlyMap<string, boolean> = new Map();

/** Records a Later (`true`) or its Undo (`false`) before the server's answer. */
export function markPutOff(ask: Pick<Ask, "workspaceId" | "id">, putOff: boolean): void {
  pending = new Map(pending).set(askKey(ask), putOff);
}

/** For tests. */
export function resetPutOff(): void {
  pending = new Map();
}

/** Put off with a swipe left or Later, here or on another device, and not taken back. */
export function isPutOff(ask: Pick<Ask, "workspaceId" | "id" | "putOffAt">): boolean {
  return pending.get(askKey(ask)) ?? Boolean(ask.putOffAt);
}

/** The deck: `queue` (asks waiting on you, in `askQueue` order) without put-off asks or `hidden` (answered, waiting for the refetch to move them out). */
export function deckCards(queue: readonly Ask[], hidden: ReadonlySet<string> = new Set()): Ask[] {
  return queue.filter((ask) => !hidden.has(askKey(ask)) && !isPutOff(ask));
}

/** Put-off asks in `queue`, the ones the deck leaves out. */
export function putOffCount(queue: readonly Ask[], hidden: ReadonlySet<string> = new Set()): number {
  return queue.filter((ask) => !hidden.has(askKey(ask)) && isPutOff(ask)).length;
}

/** Needs you in the list: `queue` with put-off asks at the back in the order they were put off, and `hidden` left out. */
export function queueOrder(queue: readonly Ask[], hidden: ReadonlySet<string> = new Set()): Ask[] {
  const shown = queue.filter((ask) => !hidden.has(askKey(ask)));
  // One put off here that the server doesn't show yet is the latest.
  const at = (ask: Ask) => ask.putOffAt ?? "\uffff";
  const deferred = shown.filter(isPutOff).sort((a, b) => (at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : 0));
  return [...shown.filter((ask) => !isPutOff(ask)), ...deferred];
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

/**
 * The deck with the card you're reading kept on top: an ask that arrives or moves ahead while you read goes under it.
 * Once that card leaves the deck (answered, put off, closed), the queue's order takes over again.
 */
export function keepCurrent(deck: readonly Ask[], current: string | null): Ask[] {
  const ask = current ? deck.find((candidate) => askKey(candidate) === current) : undefined;
  if (!ask) return [...deck];
  return [ask, ...deck.filter((candidate) => candidate !== ask)];
}

/** What a read aloud is keyed on: a card is read again only when the words or buttons change, not its status. */
export function readKey(ask: Pick<Ask, "workspaceId" | "id" | "title" | "body" | "actions">): string {
  return JSON.stringify([askKey(ask), ask.title, ask.body ?? "", ask.actions.map((action) => action.label)]);
}
