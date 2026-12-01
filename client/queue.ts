import { awaitsYou, oldestFirst, type Ask } from "../shared/asks";
import { askKey, snoozeKey } from "./hosted";

export type QueueFilter = "needs_you" | "in_progress" | "other";

/**
 * Keep the main queue's attention count consistent with the sidebar. `snoozed` holds `snoozeKey`s (workspace ids on
 * one host). Out-of-date asks (`stale`, from a host that can't be read now) go to Other, as the count leaves them out.
 * Answered ones (`awaiting`, `askKey`s) leave Needs you at once; their host's next read says where they went.
 */
export function askQueue<A extends Ask>(
  asks: readonly A[],
  snoozed: ReadonlySet<string>,
  stale: (ask: A) => boolean = () => false,
  awaiting: ReadonlySet<string> = new Set(),
): Record<QueueFilter, A[]> {
  const queue: Record<QueueFilter, A[]> = { needs_you: [], in_progress: [], other: [] };
  for (const ask of asks) {
    if (ask.status !== "open" && ask.status !== "in_progress") continue;
    const filter = snoozed.has(snoozeKey(ask)) || stale(ask) ? "other" : awaitsYou(ask) ? "needs_you" : "in_progress";
    if (filter !== "needs_you" || !awaiting.has(askKey(ask))) queue[filter].push(ask);
  }
  for (const rows of Object.values(queue)) rows.sort(oldestFirst);
  return queue;
}

/** The ask to open once `answered` is answered: the next one below it that waits on you, else the first above it. */
export function nextWaitingAsk(rows: readonly Ask[], answered: Pick<Ask, "workspaceId" | "id">): Ask | undefined {
  const index = rows.findIndex((ask) => askKey(ask) === askKey(answered));
  const after = index === -1 ? rows : rows.slice(index + 1);
  const before = index === -1 ? [] : rows.slice(0, index);
  return after.find(awaitsYou) ?? before.find(awaitsYou);
}
