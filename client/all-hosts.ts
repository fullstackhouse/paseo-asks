import { awaitsYou, type ActVerb, type Ask } from "../shared/asks";
import type { HostedAsk } from "./hosted";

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

/** "14:02": when a host's out-of-date asks were read. */
export function clock(epochMs: number): string {
  const date = new Date(epochMs);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** The notice a host shows on the Asks screen, or undefined while its asks are current. */
export function noticeText(host: HostAsks): string | undefined {
  const { problem, label } = host;
  if (!problem) return undefined;
  const kept = host.asks !== undefined && host.readAt !== undefined;
  const old = kept ? ` Its asks from ${clock(host.readAt!)} are under Other, out of date, without actions.` : "";
  switch (problem.kind) {
    case "loading":
      return kept ? `Reading ${label} again…${old}` : `Loading asks from ${label}…`;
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

export function hostNotices(hosts: readonly HostAsks[]): HostNotice[] {
  return hosts.flatMap((host) => {
    const text = noticeText(host);
    if (!text) return [];
    return [{ serverId: host.serverId, text, tone: host.problem?.kind === "loading" ? ("muted" as const) : ("warning" as const) }];
  });
}

/** "a", "a and b", "a, b and c". */
export function joinLabels(labels: readonly string[]): string {
  if (labels.length <= 1) return labels[0] ?? "";
  return `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
}

export interface CombinedCount {
  /** Waiting asks on hosts whose asks are current, each host's own snoozed workspaces left out. */
  count: number;
  /** Hosts that can't be counted: offline, failing, not answering, or without Asks. */
  uncounted: string[];
  /** Hosts still being read for the first time (or again, after a reconnect). */
  loading: string[];
}

export function combinedCount(hosts: readonly HostAsks[]): CombinedCount {
  const result: CombinedCount = { count: 0, uncounted: [], loading: [] };
  for (const host of hosts) {
    if (isCurrent(host)) {
      result.count += host.asks!.filter((ask) => awaitsYou(ask) && !host.snoozed.has(ask.workspaceId)).length;
    } else if (host.problem?.kind === "loading") result.loading.push(host.label);
    else result.uncounted.push(host.label);
  }
  return result;
}

/**
 * The sidebar's trailing mark. It never reads as "nothing waiting" unless every host was counted: a host that
 * can't be counted adds a warning mark, and a first read still running shows an ellipsis instead of nothing.
 */
export interface CountBadge {
  text?: string;
  warning: boolean;
  loading: boolean;
  accessibilityLabel?: string;
}

export function countBadge({ count, uncounted, loading }: CombinedCount): CountBadge {
  const text = count > 0 ? String(count) : undefined;
  const waiting = `${count} waiting on you`;
  if (uncounted.length > 0)
    return { text, warning: true, loading: false, accessibilityLabel: `${count > 0 ? `${waiting}, ` : ""}not counted: ${joinLabels(uncounted)}` };
  if (loading.length > 0)
    return { text, warning: false, loading: count === 0, accessibilityLabel: `${count > 0 ? `${waiting}, ` : ""}still loading ${joinLabels(loading)}` };
  return { text, warning: false, loading: false, accessibilityLabel: text && waiting };
}

/** Labels of the hosts whose asks aren't known now: nothing on screen may say nothing waits while any are. */
export function unknownHosts(hosts: readonly HostAsks[]): string[] {
  return hosts.filter((host) => !isCurrent(host)).map((host) => host.label);
}

/** An empty view's text: the usual one when every host answered, else one that says what isn't known. */
export function emptyText(usual: string, nothingFromAnswered: string, unknown: readonly string[]): string {
  if (unknown.length === 0) return usual;
  return `${nothingFromAnswered} What's waiting on ${joinLabels(unknown)} isn't known.`;
}

// ---------------------------------------------------------------------------------------------------------------
// Answers whose outcome is unknown

/** The ask's fields an act changes, as the human saw them when they answered. */
export type Seen = Pick<Ask, "updatedAt" | "status" | "remindedAt" | "undo">;

export function seen(ask: Ask): Seen {
  const { updatedAt, status, remindedAt, undo } = ask;
  return { updatedAt, status, remindedAt, undo };
}

/** An answer sent to a host whose connection dropped after it went out: it may or may not have run. */
export interface UnknownOutcome {
  serverId: string;
  verb: ActVerb;
  before: Seen;
  /** Set once a read showed the ask changed in a way that doesn't say whose change it was. */
  changed?: boolean;
}

/**
 * What a read of the ask after an unknown outcome says.
 * - `reached`: the ask carries the undo record our act wrote, starting from the ask as the human saw it (or, for an
 *   undo, it is back to that record's earlier state with the record gone).
 * - `not_reached`: the ask is exactly as the human saw it; every act writes something, so ours never ran.
 * - `closed`: the ask left the open list; it may have been this answer or the agent.
 * - `changed`: something else changed it since, so the read can't say.
 */
export type Settlement = "reached" | "not_reached" | "closed" | "changed";

function same(a: Seen, b: Seen): boolean {
  return a.updatedAt === b.updatedAt && a.status === b.status && a.remindedAt === b.remindedAt && a.undo?.at === b.undo?.at;
}

export function settle(pending: Pick<UnknownOutcome, "verb" | "before">, after: Ask | undefined): Settlement {
  if (!after) return "closed";
  const { before } = pending;
  if (same(seen(after), before)) return "not_reached";
  if (pending.verb === "undo") {
    const prev = before.undo?.prev;
    return prev && !after.undo && after.status === prev.status && after.updatedAt === prev.updatedAt ? "reached" : "changed";
  }
  const undo = after.undo;
  return undo && undo.at !== before.undo?.at && undo.prev.updatedAt === before.updatedAt && undo.prev.status === before.status
    ? "reached"
    : "changed";
}

/** How a failed answer to a host reads to the human, and whether its outcome is unknown. */
export interface SendFailure {
  unknown: boolean;
  message: string;
}

/** `named`: several hosts are configured, so an error the host answered with says which host it was. */
export function sendFailure(error: unknown, label: string, named = true): SendFailure {
  const code = codeOf(error);
  const outcome = (error as CodedError | null)?.outcome;
  // The host ran it and answered something we can't parse, or the connection dropped after it went out.
  if (outcome === "unknown" || code === "invalid_response")
    return { unknown: true, message: `This may or may not have reached ${label}. Your text is kept; the ask is read again once ${label} answers.` };
  switch (code) {
    case "DAEMON_CONNECTION_LOST":
      return { unknown: false, message: `Nothing reached ${label}: the connection dropped before it was sent.` };
    case "host_disconnected":
    case "host_unknown":
      return { unknown: false, message: `${label} is offline; nothing was sent.` };
    case "connection_changed":
      return { unknown: false, message: `${label}'s connection changed before sending; nothing was sent.` };
    case "plugin_unavailable":
      return { unknown: false, message: `Asks isn't running on ${label}; nothing was sent.` };
    default:
      return { unknown: false, message: named ? `${label}: ${messageOf(error)}` : messageOf(error) };
  }
}

/** What the ask's card says after a read settled an unknown outcome, or while it can't. */
export function settlementText(settlement: Settlement | "pending", label: string): string {
  switch (settlement) {
    case "pending":
      return `This may or may not have reached ${label}. The ask is read again once ${label} answers; until then its buttons are off.`;
    case "reached":
      return `It reached ${label}.`;
    case "not_reached":
      return `It didn't reach ${label}. Your text is still here to send again.`;
    case "closed":
      return `This ask is no longer open on ${label}; your answer may have closed it.`;
    case "changed":
      return `This may or may not have reached ${label}: the ask changed since. Check it before answering again.`;
  }
}
