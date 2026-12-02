import type { Action, Ask } from "../shared/asks";
import { askKey } from "./hosted";

export { askKey };

/** How long Later keeps an ask out of the deck. */
export const PUT_OFF_MS = 60 * 60 * 1000;

/** Asks put off with Later: `askKey` to when (ms). */
export type PutOff = ReadonlyMap<string, number>;

/**
 * Asks swiped away as "later". Kept for the plugin's lifetime like reply drafts; nothing is stored on the server, the
 * ask still waits on you. Replaced on every change, so a value taken for Undo stays as it was.
 */
let later: PutOff = new Map();

export function putOffAsks(): PutOff {
  return later;
}

/** Takes the ask out of the deck for `PUT_OFF_MS`; the list moves it to the back of Needs you meanwhile. */
export function putOff(ask: Pick<Ask, "workspaceId" | "id">, now = Date.now()): void {
  const next = new Map(later);
  next.set(askKey(ask), now);
  later = next;
}

/** Puts the put-off asks back as they were, for Undo after a Later. */
export function restoreLater(previous: PutOff): void {
  later = previous;
}

/** For tests. */
export function resetLater(): void {
  later = new Map();
}

/** Whether `key` was put off less than `PUT_OFF_MS` ago. */
function isPutOff(putOffs: PutOff, key: string, now: number): boolean {
  const at = putOffs.get(key);
  return at !== undefined && now - at < PUT_OFF_MS;
}

/** The deck: `queue` (asks waiting on you, oldest first) without asks put off in the last hour or `hidden` (answered, waiting for the refetch to move them out). */
export function deckCards(queue: readonly Ask[], putOffs: PutOff, now: number, hidden: ReadonlySet<string> = new Set()): Ask[] {
  return queue.filter((ask) => !hidden.has(askKey(ask)) && !isPutOff(putOffs, askKey(ask), now));
}

/** Asks in `queue` put off in the last hour, the ones the deck leaves out. */
export function putOffCount(queue: readonly Ask[], putOffs: PutOff, now: number, hidden: ReadonlySet<string> = new Set()): number {
  return queue.filter((ask) => !hidden.has(askKey(ask)) && isPutOff(putOffs, askKey(ask), now)).length;
}

/** When the next ask put off in the last hour comes back to the deck. */
export function nextReturn(putOffs: PutOff, now: number): number | undefined {
  const returns = [...putOffs.values()].map((at) => at + PUT_OFF_MS).filter((at) => at > now);
  return returns.length > 0 ? Math.min(...returns) : undefined;
}

/**
 * Needs you in the list: `queue` with asks put off in the last hour moved to the back in the order they were put
 * off, and `hidden` left out.
 */
export function queueOrder(queue: readonly Ask[], putOffs: PutOff, now: number, hidden: ReadonlySet<string> = new Set()): Ask[] {
  const shown = queue.filter((ask) => !hidden.has(askKey(ask)));
  const fresh = shown.filter((ask) => !isPutOff(putOffs, askKey(ask), now));
  const deferred = shown
    .filter((ask) => isPutOff(putOffs, askKey(ask), now))
    .sort((a, b) => putOffs.get(askKey(a))! - putOffs.get(askKey(b))!);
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
