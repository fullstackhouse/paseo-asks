import { attentionOrder, awaitsYou, oldestFirst, type Ask } from "../shared/asks";
import { askKey, snoozeKey } from "./hosted";

export type QueueFilter = "needs_you" | "in_progress" | "other";

/**
 * Keep the main queue's attention count consistent with the sidebar. `snoozed` holds `snoozeKey`s (workspace ids on
 * one host). Out-of-date asks (`stale`, from a host that can't be read now) go to Other, as the count leaves them out.
 */
export function askQueue<A extends Ask>(
  asks: readonly A[],
  snoozed: ReadonlySet<string>,
  stale: (ask: A) => boolean = () => false,
): Record<QueueFilter, A[]> {
  const queue: Record<QueueFilter, A[]> = { needs_you: [], in_progress: [], other: [] };
  for (const ask of asks) {
    if (ask.status !== "open" && ask.status !== "in_progress") continue;
    const filter = snoozed.has(snoozeKey(ask)) || stale(ask) ? "other" : awaitsYou(ask) ? "needs_you" : "in_progress";
    queue[filter].push(ask);
  }
  // Needs you leads with the asks their owners work on now; the other lists are information, oldest first.
  queue.needs_you.sort(attentionOrder);
  queue.in_progress.sort(oldestFirst);
  queue.other.sort(oldestFirst);
  return queue;
}

/** The ask to open once `answered` is answered: the next one below it that waits on you, else the first above it. */
export function nextWaitingAsk(rows: readonly Ask[], answered: Pick<Ask, "workspaceId" | "id">): Ask | undefined {
  const index = rows.findIndex((ask) => askKey(ask) === askKey(answered));
  const after = index === -1 ? rows : rows.slice(index + 1);
  const before = index === -1 ? [] : rows.slice(0, index);
  return after.find(awaitsYou) ?? before.find(awaitsYou);
}
