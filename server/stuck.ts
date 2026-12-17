import type { Ask } from "../shared/asks";

/**
 * in_progress hides an ask's buttons and keeps it out of "waiting on you", so it is only true while the owner is
 * working on it or someone other than the human holds it. These rules catch the asks where neither holds.
 */

/** An in-progress ask the owner has not touched for this long while not running is waiting on the human, or on nobody. */
export const STALE_MS = 24 * 60 * 60 * 1000;

/** Pending checks on a subscribed PR: the watcher wakes the owner when they finish, so nobody needs reminding. */
export function waitsOnChecks(ask: Pick<Ask, "subscribe" | "pr">): boolean {
  return Boolean(ask.subscribe && ask.pr?.state === "OPEN" && ask.pr.checks === "pending");
}

/**
 * The owner said what the ask waits on (`ask_update` `waitingOn`, cleared whenever the ask leaves in progress). That is
 * the answer the reminder asks for, so reminding again only costs the owner a turn that ends in no update. The watcher
 * clears it when the ask's PR changes, since that may be what it waited on; the owner sets it again if it still holds.
 * An ask left waiting too long still goes back to the human through `isStale`.
 */
export function waitsOnNamedParty(ask: Pick<Ask, "waitingOn">): boolean {
  return Boolean(ask.waitingOn?.trim());
}

/** Owner ended a turn holding this ask in progress: remind once per change of the ask. */
export function needsReminder(ask: Ask): boolean {
  if (ask.status !== "in_progress" || ask.orphaned || waitsOnChecks(ask) || waitsOnNamedParty(ask)) return false;
  return !ask.remindedAt || ask.remindedAt < ask.updatedAt;
}

/** Reminders the owner may let pass before the ask goes back to the human. */
export const IGNORED_REMINDERS_LIMIT = 2;

/**
 * Owner ended a turn after a reminder it already got, and the ask has not changed since: it let the reminder pass.
 * Counted once per reminder.
 */
export function ignoredReminder(ask: Ask): boolean {
  if (ask.status !== "in_progress" || ask.orphaned || waitsOnChecks(ask)) return false;
  if (!ask.remindedAt || ask.remindedAt < ask.updatedAt) return false;
  return !ask.remindAnsweredAt || ask.remindAnsweredAt < ask.remindedAt;
}

/** In progress, owner not running, untouched for STALE_MS. */
export function isStale(ask: Ask, now: Date, ownerRunning: boolean): boolean {
  return ask.status === "in_progress" && !ownerRunning && now.getTime() - Date.parse(ask.updatedAt) >= STALE_MS;
}
