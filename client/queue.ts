import { awaitsYou, overviewOrder, type Ask } from "../shared/asks";
import { askKey, snoozeKey } from "./hosted";

export type QueueFilter = "needs_you" | "in_progress" | "other";

/**
 * The order of every view of the main queue (Needs you, the split view, the cards): each workspace's asks stay
 * together, so answering one leads to the next in the same workspace instead of switching back and forth. Workspaces
 * go by their oldest ask, so the one waiting longest is still reached first; inside one, asks go in `overviewOrder`,
 * as the workspace's Overview lists them. On the every-host screen a workspace is a host's workspace (`snoozeKey`).
 */
function byWorkspace<A extends Ask>(rows: A[]): A[] {
  const oldest = new Map<string, string>();
  for (const ask of rows) {
    const key = snoozeKey(ask);
    const seen = oldest.get(key);
    if (seen === undefined || ask.createdAt < seen) oldest.set(key, ask.createdAt);
  }
  const start = (key: string): string => oldest.get(key) ?? "";
  return rows.sort((a, b) => {
    const keyA = snoozeKey(a);
    const keyB = snoozeKey(b);
    if (keyA === keyB) return overviewOrder(a, b);
    return start(keyA).localeCompare(start(keyB)) || keyA.localeCompare(keyB);
  });
}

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
  for (const rows of Object.values(queue)) byWorkspace(rows);
  return queue;
}

/**
 * The ask to open once `answered` is answered: the next one below it that waits on you, else the first above it. One
 * in the same workspace comes first, so you finish a workspace before moving to the next.
 */
export function nextWaitingAsk(rows: readonly Ask[], answered: Pick<Ask, "workspaceId" | "id">): Ask | undefined {
  const index = rows.findIndex((ask) => askKey(ask) === askKey(answered));
  const after = index === -1 ? rows : rows.slice(index + 1);
  const before = index === -1 ? [] : rows.slice(0, index);
  const workspace = snoozeKey(answered);
  const here = (ask: Ask): boolean => awaitsYou(ask) && snoozeKey(ask) === workspace;
  return after.find(here) ?? before.find(here) ?? after.find(awaitsYou) ?? before.find(awaitsYou);
}
