import { awaitsYou, type ActVerb, type Ask } from "../shared/asks";
import type { HostedAsk } from "./hosted";
import { imagesText } from "../shared/images";

/**
 * The every-host Asks screen and sidebar count, as pure functions: what each host's read left, what the count says,
 * which notices show, and how a later read settles an answer whose outcome is unknown. The store in `host-store.ts`
 * feeds them; nothing here talks to a host.
 */

export type HostConnection = "idle" | "connecting" | "online" | "offline" | "error";

/** Why a host's asks aren't current. Undefined on a host whose last read succeeded while online. */
export type HostProblem =
  | { kind: "loading" }
  | { kind: "offline" }
  /** `plugin_unavailable`: the host's catalog has no running Asks (missing, disabled or failed). */
  | { kind: "unavailable" }
  /** `invalid_response`: the host's Asks answered something this version can't read. */
  | { kind: "version" }
  /** `handler_error` or anything else the host answered with. */
  | { kind: "failed"; message: string }
  /** The read took longer than `HOST_READ_TIMEOUT_MS`. */
  | { kind: "timeout" };

export interface HostAsks {
  readonly serverId: string;
  /** Display only; two hosts can share a label. */
  readonly label: string;
  readonly connection: HostConnection;
  /** The last asks read from this host in this app session; undefined until one read succeeded. */
  readonly asks?: readonly HostedAsk[];
  /** When `asks` was read (epoch ms). */
  readonly readAt?: number;
  readonly workspaceNames: Readonly<Record<string, string>>;
  /** Workspace ids snoozed on this host. */
  readonly snoozed: ReadonlySet<string>;
  readonly problem?: HostProblem;
}

/** A read the screen can act on: it succeeded, and nothing since says it went stale. */
export function isCurrent(host: HostAsks): boolean {
  return host.asks !== undefined && host.problem === undefined;
}

/**
 * Its asks were read before and are being read again (the app was reopened, the connection came back). It lasts a
 * moment and turns into another problem when it doesn't, so nothing on screen mentions it.
 */
export function isCatchingUp(host: HostAsks): boolean {
  return host.asks !== undefined && host.problem?.kind === "loading";
}

/** How long a host may take to list its asks before it shows as not answering. */
export const HOST_READ_TIMEOUT_MS = 10_000;

interface CodedError {
  code?: unknown;
  outcome?: unknown;
  message?: unknown;
}

function codeOf(error: unknown): string | undefined {
  const code = (error as CodedError | null)?.code;
  return typeof code === "string" ? code : undefined;
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  const message = (error as CodedError | null)?.message;
  return typeof message === "string" ? message : String(error);
}

export class HostTimeoutError extends Error {
  readonly code = "timeout";
  constructor(readonly serverId: string) {
    super(`Paseo host did not answer in time: ${serverId}`);
  }
}

/** What a failed read means for the host's notice. */
export function readProblem(error: unknown): HostProblem {
  switch (codeOf(error)) {
    case "host_disconnected":
    case "host_unknown":
    case "DAEMON_CONNECTION_LOST":
      return { kind: "offline" };
    case "connection_changed":
      return { kind: "loading" };
    case "plugin_unavailable":
      return { kind: "unavailable" };
    case "invalid_response":
      return { kind: "version" };
    case "timeout":
      return { kind: "timeout" };
    default:
      return { kind: "failed", message: messageOf(error) };
  }
}

/** "14:02": when a host's kept asks were read. */
export function clock(epochMs: number): string {
  const date = new Date(epochMs);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** The notice a host shows on the Asks screen, or undefined while its asks are current or being read again. */
export function noticeText(host: HostAsks): string | undefined {
  const { problem, label } = host;
  if (!problem) return undefined;
  const kept = host.asks !== undefined && host.readAt !== undefined;
  // That answers wait for the host is said on the ask's card.
  const old = kept ? ` Showing its asks from ${clock(host.readAt!)}.` : "";
  switch (problem.kind) {
    case "loading":
      return isCatchingUp(host) ? undefined : `Loading asks from ${label}…`;
    case "offline":
      return kept ? `${label} is offline.${old}` : `${label} is offline. What's waiting there isn't known.`;
    case "unavailable":
      return `Asks isn't running on ${label}, so what's waiting there isn't known.${old}`;
    case "version":
      return `${label} runs a different version of Asks, so its asks can't be read. Update Asks on both hosts.${old}`;
    case "failed":
      return `Asks on ${label} couldn't list its asks: ${problem.message}${old}`;
    case "timeout":
      return `${label} isn't answering, so what's waiting there isn't known.${old}`;
  }
}

export interface HostNotice {
  serverId: string;
  text: string;
  /** Loading is news, not trouble. */
  tone: "muted" | "warning";
}

/**
 * One notice per host in trouble, and a single one for all hosts being read for the first time. An offline host gets
 * none: a sleeping laptop is normal. Its kept asks say "Out of date", and an empty view names it.
 */
export function hostNotices(hosts: readonly HostAsks[]): HostNotice[] {
  const loading = hosts.filter((host) => host.problem?.kind === "loading" && !isCatchingUp(host));
  const notices: HostNotice[] = hosts.flatMap((host) => {
    const text = host.problem?.kind === "loading" || host.problem?.kind === "offline" ? undefined : noticeText(host);
    return text ? [{ serverId: host.serverId, text, tone: "warning" as const }] : [];
  });
  if (loading.length > 0)
    notices.push({ serverId: loading[0]!.serverId, text: `Loading asks from ${joinLabels(loading.map((host) => host.label))}…`, tone: "muted" });
  return notices;
}

/** "a", "a and b", "a, b and c". */
export function joinLabels(labels: readonly string[]): string {
  if (labels.length <= 1) return labels[0] ?? "";
  return `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
}

export interface CombinedCount {
  /** Waiting asks on hosts whose asks are current, each host's own snoozed workspaces left out. */
  count: number;
  /** Online hosts that can't be counted: failing, not answering, or without Asks. */
  uncounted: string[];
  /** Hosts not counted because they are offline, which is normal for a laptop. */
  offline: string[];
  /** Hosts still being read for the first time (or again, after a reconnect). */
  loading: string[];
}

export function combinedCount(hosts: readonly HostAsks[], matches: (ask: Ask) => boolean = () => true): CombinedCount {
  const result: CombinedCount = { count: 0, uncounted: [], offline: [], loading: [] };
  for (const host of hosts) {
    if (isCurrent(host)) {
      result.count += host.asks!.filter((ask) => awaitsYou(ask) && !host.snoozed.has(ask.workspaceId) && matches(ask)).length;
    } else if (host.problem?.kind === "loading") result.loading.push(host.label);
    else if (host.problem?.kind === "offline") result.offline.push(host.label);
    else result.uncounted.push(host.label);
  }
  return result;
}

/**
 * The sidebar's trailing mark. An online host that can't be counted adds a warning mark, and a first read still
 * running shows an ellipsis instead of nothing. An offline host is named only in the accessible label.
 */
export interface CountBadge {
  text?: string;
  warning: boolean;
  loading: boolean;
  accessibilityLabel?: string;
}

export function countBadge({ count, uncounted, offline, loading }: CombinedCount): CountBadge {
  const text = count > 0 ? String(count) : undefined;
  const waiting = `${count} waiting on you`;
  const notCounted = [...uncounted, ...offline];
  const missing = notCounted.length > 0 ? `${count > 0 ? `${waiting}, ` : ""}not counted: ${joinLabels(notCounted)}` : undefined;
  if (uncounted.length > 0) return { text, warning: true, loading: false, accessibilityLabel: missing };
  if (loading.length > 0)
    return { text, warning: false, loading: count === 0, accessibilityLabel: `${count > 0 ? `${waiting}, ` : ""}still loading ${joinLabels(loading)}` };
  return { text, warning: false, loading: false, accessibilityLabel: missing ?? (text && waiting) };
}

/** Labels of the hosts whose asks aren't known now: nothing on screen may say nothing waits while any are. */
export function unknownHosts(hosts: readonly HostAsks[]): string[] {
  return hosts.filter((host) => !isCurrent(host)).map((host) => host.label);
}

/** Every host whose asks aren't known now is just being read: an empty view says it is checking, not that hosts failed. */
export function isChecking(hosts: readonly HostAsks[]): boolean {
  const unknown = hosts.filter((host) => !isCurrent(host));
  return unknown.length > 0 && unknown.every((host) => host.problem?.kind === "loading");
}

export const CHECKING_TEXT = "Checking for asks…";

/** An empty view's text: the usual one when every host answered, else one that says what isn't known. */
export function emptyText(usual: string, nothingFromAnswered: string, unknown: readonly string[]): string {
  if (unknown.length === 0) return usual;
  return `${nothingFromAnswered} What's waiting on ${joinLabels(unknown)} isn't known.`;
}

// ---------------------------------------------------------------------------------------------------------------
// Answers whose outcome is unknown

/** A call that changes an ask: one of `asks.act`'s verbs, or Discuss. */
export type SendVerb = ActVerb | "discuss";

/** The ask's fields an answer changes, as the human saw them when they answered. */
export type Seen = Pick<Ask, "updatedAt" | "status" | "remindedAt" | "undo" | "outcome" | "discussionAgentId">;

export function seen(ask: Ask): Seen {
  const { updatedAt, status, remindedAt, undo, outcome, discussionAgentId } = ask;
  return { updatedAt, status, remindedAt, undo, outcome, discussionAgentId };
}

/**
 * Why an answer's outcome is unknown. None of these proves it never ran:
 * - `connection_lost`: the connection dropped after the request went out (`outcome: "unknown"`); a host reached
 *   through another daemon may still get it.
 * - `timeout`: `DAEMON_REQUEST_TIMEOUT`, no answer within the client's limit (60 s) on a live connection, or a queued
 *   request that timed out; the code doesn't say which, and the host may still be working on it.
 * - `unreadable_answer`: `invalid_response`, the host ran it and answered something this version can't read.
 * - `host_error`: `handler_error`; the daemon also sends it when its own 30 s plugin limit runs out while the handler
 *   keeps going, and a handler can fail after it changed the ask.
 * - `unexplained`: any other error, or one without a code (a closed client rejects requests already sent that way).
 */
export type UnknownReason = "connection_lost" | "timeout" | "unreadable_answer" | "host_error" | "unexplained";

/**
 * - `pending`: locked, waiting for a read (from `UNKNOWN_GRACE_MS` on) of the ask's host.
 * - `no_sign`: a read shows the ask as the human saw it. That doesn't prove it never arrives, so it stays locked until
 *   the human confirms they checked.
 * - `changed`: the ask changed in a way that doesn't say whose change it was; locked until confirmed too.
 * - `watching`: the human confirmed; unlocked, but a later read that shows it arrived still settles it as reached.
 */
export type UnknownPhase = "pending" | "no_sign" | "changed" | "watching";

/** An answer sent to a host whose outcome is unknown. */
export interface UnknownOutcome {
  serverId: string;
  verb: SendVerb;
  reason: UnknownReason;
  before: Seen;
  /** The undo record's `what` the server writes for this exact answer, when the verb has one. */
  what?: string;
  /** The text that went with it, trimmed as the server trims it. */
  note?: string;
  phase: UnknownPhase;
}

/** Buttons, reply, menu and voice are off. */
export function isLocking(pending: Pick<UnknownOutcome, "phase"> | undefined): boolean {
  return pending !== undefined && pending.phase !== "watching";
}

/**
 * The `what` `AsksService.act` records in the ask's undo record for this answer (server/service.ts); undefined for
 * verbs without one. Kept in step by test/all-hosts.test.ts, which settles against the real service.
 */
export function answerWhat(
  ask: Pick<Ask, "actions">,
  verb: SendVerb,
  actionId?: string,
  note?: string,
  images = 0,
): string | undefined {
  switch (verb) {
    case "action": {
      const label = ask.actions.find((action) => action.id === actionId)?.label;
      return label === undefined ? undefined : `chose "${label}"`;
    }
    case "done":
      return "marked it done";
    case "drop":
      return "dropped it";
    case "reply":
      return note ? `replied "${note}"` : images ? `sent ${imagesText(images)}` : undefined;
    case "reopen":
      return "took it over";
    case "remind":
      return "reminded you about it";
    default:
      return undefined;
  }
}

/** The note as the server stores it. */
export function trimmedNote(note: string | undefined): string | undefined {
  return note?.trim() || undefined;
}

/**
 * What a read of the ask after an unknown outcome says.
 * - `reached`: the ask shows this exact answer: an undo record written from the ask as the human saw it, with this
 *   answer's `what` and note (for an undo: back to that record's earlier state, record gone; for Discuss: a new
 *   `discussionAgentId`). The same answer sent from another device leaves the same record; then this one's text
 *   reached the agent either way, and this one didn't land on top of it (its record would start from the other).
 * - `closed`: the ask left the open list; it may have been this answer or the agent.
 * - `no_sign`: the ask is as the human saw it. No failure here proves the answer will never arrive, so this is never
 *   read as "it didn't reach".
 * - `changed`: something changed it that doesn't prove this answer arrived.
 */
export type Settlement = "reached" | "closed" | "no_sign" | "changed";

/** Nothing an answer or the agent changes differs between the two reads of an ask. */
export function same(a: Seen, b: Seen): boolean {
  return (
    a.updatedAt === b.updatedAt &&
    a.status === b.status &&
    a.remindedAt === b.remindedAt &&
    a.undo?.at === b.undo?.at &&
    a.discussionAgentId === b.discussionAgentId
  );
}

export function settle(pending: Pick<UnknownOutcome, "verb" | "before" | "what" | "note">, after: Ask | undefined): Settlement {
  if (!after) return "closed";
  const { before, verb } = pending;
  if (verb === "discuss") {
    // Discuss doesn't touch updatedAt; a new explainer is the only thing it records. Reopening a live one records
    // nothing, so that never settles as reached.
    if (after.discussionAgentId && after.discussionAgentId !== before.discussionAgentId) return "reached";
    return same(seen(after), before) ? "no_sign" : "changed";
  }
  if (same(seen(after), before)) return "no_sign";
  if (verb === "undo") {
    const prev = before.undo?.prev;
    return prev && !after.undo && after.status === prev.status && after.updatedAt === prev.updatedAt ? "reached" : "changed";
  }
  const undo = after.undo;
  const ours =
    undo !== undefined &&
    pending.what !== undefined &&
    undo.at !== before.undo?.at &&
    undo.prev.updatedAt === before.updatedAt &&
    undo.prev.status === before.status &&
    undo.what === pending.what &&
    // Any later change that counts clears the undo record, so the outcome next to it is this answer's.
    (verb === "reopen" || verb === "remind" || verb === "reply" || after.outcome?.note === pending.note);
  return ours ? "reached" : "changed";
}

/** How a failed call to a host reads to the human, and whether its outcome is unknown. */
export interface SendFailure {
  unknown: boolean;
  /** Set when `unknown`. */
  reason?: UnknownReason;
  message: string;
}

/**
 * Codes that prove nothing was sent: `getPluginRpc` throws them, or rejects with them before handing the request to
 * the connection (`host_unknown`, `host_disconnected`, `connection_changed`, `plugin_unavailable`, `plugin_stopped`),
 * the send guard refused (`send_refused`), or the request was never handed to the transport (`DAEMON_CONNECTION_LOST`
 * without `outcome`: the client sets `outcome: "unknown"` on every request it already submitted). Everything else is
 * an unknown outcome.
 */
const NOT_SENT = new Set(["host_unknown", "host_disconnected", "connection_changed", "plugin_unavailable", "plugin_stopped", "send_refused"]);

/** `named`: several hosts are configured, so an error the host answered with says which host it was. */
export function sendFailure(error: unknown, label: string, named = true): SendFailure {
  const code = codeOf(error);
  const outcome = (error as CodedError | null)?.outcome;
  const notSent = code !== undefined && (NOT_SENT.has(code) || (code === "DAEMON_CONNECTION_LOST" && outcome !== "unknown"));
  if (notSent) {
    const message = {
      host_unknown: `${label} is no longer configured; nothing was sent.`,
      host_disconnected: `${label} is offline; nothing was sent.`,
      connection_changed: `${label}'s connection changed before sending; nothing was sent.`,
      plugin_unavailable: `Asks isn't running on ${label}; nothing was sent.`,
      plugin_stopped: "Asks stopped in this app; nothing was sent.",
      send_refused: messageOf(error),
      DAEMON_CONNECTION_LOST: `Nothing reached ${label}: the connection dropped before it was sent.`,
    }[code];
    return { unknown: false, message: message ?? messageOf(error) };
  }
  const reason: UnknownReason =
    code === "DAEMON_CONNECTION_LOST"
      ? "connection_lost"
      : code === "DAEMON_REQUEST_TIMEOUT"
        ? "timeout"
        : code === "invalid_response"
          ? "unreadable_answer"
          : code === "handler_error"
            ? "host_error"
            : "unexplained";
  const why = {
    connection_lost: "the connection dropped after it was sent",
    timeout: `${label} didn't answer in time`,
    unreadable_answer: `${label} answered in a form this app can't read`,
    host_error: `${label} answered with an error (${messageOf(error)}), which doesn't prove it wasn't taken`,
    unexplained: `sending failed (${messageOf(error)})`,
  }[reason];
  return {
    unknown: true,
    reason,
    message: `This may or may not have reached ${label}: ${why}. Your text is kept, and the ask is checked again; check it before sending again.`,
  };
}

/** What the ask's card says about an unknown outcome, or the toast once a read settled it. */
export function settlementText(state: UnknownPhase | Settlement, label: string): string {
  switch (state) {
    case "pending":
      return `This may or may not have reached ${label}. Its buttons stay off until the ask is read again.`;
    case "no_sign":
      return `There's no sign it reached ${label}. It may still arrive, so check before sending again.`;
    case "changed":
      return `This may or may not have reached ${label}: the ask changed since. Check it before answering again.`;
    case "watching":
      return `You checked it. If it still arrives at ${label}, the card says so.`;
    case "reached":
      return `It reached ${label}.`;
    case "closed":
      return `This ask is no longer open on ${label}; your answer may have closed it.`;
  }
}

/** How an answer that waited for its host ended (`QueuedEvent` in host-store.ts), for a toast. */
export function queuedOutcomeText(
  event: { askId: string; what?: string; outcome: "sent" | "changed" | "closed" | "failed"; notified?: boolean; message?: string; images?: number },
  label: string,
): string {
  const text = queuedText(event, label);
  return event.images && event.outcome !== "sent" ? `${text} Attach its images again.` : text;
}

function queuedText(
  event: { askId: string; what?: string; outcome: "sent" | "changed" | "closed" | "failed"; notified?: boolean; message?: string },
  label: string,
): string {
  const answer = event.what ? `your answer (${event.what})` : "your answer";
  switch (event.outcome) {
    case "sent":
      return event.notified === false
        ? `${event.askId}: ${answer} reached ${label}; its agent is gone, so nobody was told.`
        : `${event.askId}: ${answer} reached ${label}.`;
    case "changed":
      return `${event.askId} changed on ${label} while it couldn't be reached, so ${answer} wasn't sent. Any text is back in its reply box.`;
    case "closed":
      return `${event.askId} is no longer open on ${label}, so ${answer} wasn't sent.`;
    case "failed":
      return `${event.askId}: ${event.message ?? `${answer} couldn't be sent to ${label}.`}`;
  }
}
