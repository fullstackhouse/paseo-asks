import { actOnAsk, listAsks } from "../shared/asks";
import type { AskImage } from "../shared/images";
import { askChanges } from "../shared/changes";
import {
  HOST_READ_TIMEOUT_MS,
  HostTimeoutError,
  answerWhat,
  isCurrent,
  isLocking,
  readProblem,
  same,
  seen,
  sendFailure,
  settle,
  trimmedNote,
  type HostAsks,
  type HostConnection,
  type HostProblem,
  type Seen,
  type SendVerb,
  type Settlement,
  type UnknownOutcome,
  type UnknownReason,
} from "./all-hosts";
import { mergeDraft, readDraft, writeDraft } from "./drafts";
import { askKey, hostOf, withHost, type HostedAsk } from "./hosted";
import { sendChange } from "./send-change";

/** How often a host without a live change subscription is read again. Same as `POLL_MS`. */
export const HOST_POLL_MS = 4000;

/** With a live change subscription, the poll is only the backstop for a missed push. */
export const HOST_BACKSTOP_MS = 30_000;

/**
 * After the app was hidden this long, a host without a live subscription (nothing pushed its changes meanwhile) is
 * not shown as current until it has been read again. Subscribed hosts got their changes pushed while hidden.
 */
export const STALE_AFTER_MS = 30_000;

/**
 * Only a read that starts this long after an answer's connection dropped may settle it: the host may still be running
 * the answer it got just before, and a read that overtook it would say it never arrived.
 */
export const UNKNOWN_GRACE_MS = 3000;

/** A configured host as `useHosts()` lists it. */
export interface HostSummary {
  readonly serverId: string;
  readonly label: string;
  readonly status: HostConnection;
}

type SubscriptionHandle = (() => void) & { readonly ready?: Promise<void>; release?(): Promise<void> };

/** The slice of `getPluginRpc(serverId)` the store uses: reads, and answers that waited for the host. */
export interface HostRpc {
  rpc(contract: typeof listAsks | typeof actOnAsk, input: object): Promise<unknown>;
  subscribe(
    contract: typeof askChanges,
    input: Record<string, never>,
    onEvent: () => void,
    options: { onClosed?(closed: { error?: Error }): void },
  ): SubscriptionHandle;
}

/**
 * Whether the app is in front: polls pause while it isn't. `@tanstack/react-query`'s `focusManager` (document
 * visibility on web and desktop), plus React Native's `AppState` on native, where `focusManager` always says focused.
 */
export interface FocusSource {
  /**
   * The OS may suspend the app (and its socket) in the background: native. After a long pause even a subscribed host
   * may have missed pushes there. On web and desktop the page keeps its socket while hidden; a dropped one changes the
   * host's connection status, which restarts it.
   */
  readonly suspendsInBackground?: boolean;
  isFocused(): boolean;
  subscribe(listener: () => void): () => void;
}

export interface HostClients {
  /** A fresh handle for this host; throws for an unknown or offline host, like `getPluginRpc`. */
  rpc(serverId: string): HostRpc;
  /** Follows the host's snoozed workspace ids; returns the cleanup. Throws like `getPaseoClient`. */
  observeSnoozed?(serverId: string, onChange: (ids: ReadonlySet<string>) => void): () => void;
}

export interface HostsSnapshot {
  readonly hosts: readonly HostAsks[];
  /** Answers whose outcome is unknown, by `askKey`. */
  readonly unknown: ReadonlyMap<string, UnknownOutcome>;
  /**
   * Asks answered from here, by `askKey`, still waiting for a read of their host that started after the answer: the
   * store's copy may predate it, so they can't be answered again (only undone) and leave Needs you meanwhile.
   */
  readonly awaiting: ReadonlySet<string>;
  /** Answers given while the ask's host couldn't be read, by `askKey`, waiting for its next fresh read. */
  readonly queued: ReadonlyMap<string, QueuedAnswer>;
  /** Answers that waited and are on their way to their host now, by `askKey`: locked and out of Needs you. */
  readonly sending: ReadonlySet<string>;
}

/** What an answer may wait with: the moves on the ask itself. Discuss and voice need the host there and then. */
export type QueuedVerb = "action" | "done" | "drop" | "reply";

export interface QueuedAnswer {
  serverId: string;
  askId: string;
  workspaceId: string;
  verb: QueuedVerb;
  actionId?: string;
  note?: string;
  images?: readonly AskImage[];
  /** The ask as the human answered it: the answer goes out only while a fresh read still shows it so. */
  before: Seen;
  /** Its PR as the human saw it (`prSeen`): the watcher updates it without touching `updatedAt`. */
  beforePr?: string;
  /** What the human did ("chose \"Merge\""), for the card and the toasts. */
  what?: string;
}

/**
 * How a queued answer ended: `sent`; `changed` or `closed` when the fresh read showed the ask moved on, so nothing was
 * sent; `failed` when sending it failed (`unknown` when it may still have reached the host).
 */
export interface QueuedEvent {
  key: string;
  askId: string;
  serverId: string;
  what?: string;
  outcome: "sent" | "changed" | "closed" | "failed";
  notified?: boolean;
  message?: string;
  unknown?: boolean;
  /** Images that rode an answer that didn't go out: only its text goes back in the reply box. */
  images?: number;
}

/** Thrown by `guardSend`; `sendFailure` reads `send_refused` as "nothing was sent". */
export class SendRefused extends Error {
  readonly code = "send_refused";
}

export interface SettledEvent {
  key: string;
  verb: SendVerb;
  askId: string;
  serverId: string;
  settlement: Settlement;
}

interface Entry {
  summary: HostSummary;
  state: HostAsks;
  /** Bumped on every start and stop, so callbacks from an earlier run do nothing. */
  run: number;
  running: boolean;
  subscription?: SubscriptionHandle;
  stopSnoozed?: () => void;
  poll?: ReturnType<typeof setInterval>;
  inflight?: { id: number; timer: ReturnType<typeof setTimeout> };
  again: boolean;
  /** While the app is connecting, or reconnecting after a drop: when that has taken too long, it reads as offline. */
  connecting?: ReturnType<typeof setTimeout>;
  /** The change subscription is live: polls drop to the backstop. */
  subscribed: boolean;
  /** Set when the host must be read afresh before it counts as current: only a read numbered above it clears that. */
  freshAfter?: number;
  /** When the last read started (epoch ms). */
  lastReadAt: number;
}

function codeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

function connectionProblem(status: HostConnection): HostProblem | undefined {
  if (status === "online") return undefined;
  return status === "offline" || status === "error" ? { kind: "offline" } : { kind: "loading" };
}

/**
 * Every configured host's asks for the every-host Asks screen and the sidebar count, read in memory only. Each online
 * host is read with a time limit, followed by one change subscription where its Asks serves one, and read again
 * every `HOST_POLL_MS` as the backstop. Offline hosts are not read. A failure on one host touches only that host.
 */
export class HostAsksStore {
  private readonly entries = new Map<string, Entry>();
  private order: string[] = [];
  private readonly listeners = new Set<() => void>();
  private readonly settledListeners = new Set<(event: SettledEvent) => void>();
  private readonly queuedListeners = new Set<(event: QueuedEvent) => void>();
  /** `askKey` → an answer waiting for its host's next fresh read. */
  private readonly queued = new Map<string, QueuedAnswer>();
  /** `askKey`s of queued answers being sent now. */
  private readonly flushing = new Set<string>();
  private readonly unknown = new Map<
    string,
    UnknownOutcome & { askId: string; workspaceId: string; settleAfter: number; afterRead: number }
  >();
  /** `askKey` → host and the read sequence number when the answer succeeded. */
  private readonly awaiting = new Map<string, { serverId: string; afterRead: number }>();
  /** `askKey`s with a send on its way. */
  private readonly sending = new Set<string>();
  private stopFocus?: () => void;
  private hiddenSince?: number;
  private snapshot: HostsSnapshot = { hosts: [], unknown: new Map(), awaiting: new Set(), queued: new Map(), sending: new Set() };
  /** Per host, calls to make after its next fresh read (`afterFreshRead`). */
  private readonly whenFresh = new Map<string, (() => void)[]>();
  private consumers = 0;
  private reads = 0;
  private disposed = false;

  constructor(
    private readonly clients: HostClients,
    private readonly options: { pollMs?: number; backstopMs?: number; timeoutMs?: number; focus?: FocusSource } = {},
  ) {
    const focus = options.focus;
    if (!focus) return;
    if (!focus.isFocused()) this.hiddenSince = Date.now();
    this.stopFocus = focus.subscribe(() => this.focusChanged(focus.isFocused()));
  }

  getSnapshot = (): HostsSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  onSettled(listener: (event: SettledEvent) => void): () => void {
    this.settledListeners.add(listener);
    return () => this.settledListeners.delete(listener);
  }

  /** How queued answers end, once their host is read again. */
  onQueued(listener: (event: QueuedEvent) => void): () => void {
    this.queuedListeners.add(listener);
    return () => this.queuedListeners.delete(listener);
  }

  /** Hosts are read only while something shows them; returns the release. */
  retain(): () => void {
    if (this.disposed) return () => undefined;
    if (this.consumers++ === 0) for (const entry of this.entries.values()) this.startIfOnline(entry);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--this.consumers === 0) for (const entry of this.entries.values()) this.stop(entry);
    };
  }

  /** The configured hosts, from `useHosts()`: added ones start, removed ones go with their data, others follow. */
  setHosts(summaries: readonly HostSummary[]): void {
    if (this.disposed) return;
    let changed = summaries.length !== this.order.length || summaries.some((host, index) => host.serverId !== this.order[index]);
    const ids = new Set(summaries.map((host) => host.serverId));
    for (const [serverId, entry] of this.entries) {
      if (ids.has(serverId)) continue;
      this.stop(entry);
      if (entry.connecting) clearTimeout(entry.connecting);
      this.entries.delete(serverId);
      for (const [key, pending] of this.unknown) if (pending.serverId === serverId) this.unknown.delete(key);
      for (const [key, pending] of this.awaiting) if (pending.serverId === serverId) this.awaiting.delete(key);
      for (const [key, pending] of this.queued) {
        if (pending.serverId !== serverId) continue;
        this.queued.delete(key);
        keepText(pending);
      }
      this.whenFresh.delete(serverId);
      changed = true;
    }
    for (const summary of summaries) {
      const entry = this.entries.get(summary.serverId);
      if (!entry) {
        const created: Entry = {
          summary,
          state: {
            serverId: summary.serverId,
            label: summary.label,
            connection: summary.status,
            workspaceNames: {},
            snoozed: new Set(),
            problem: connectionProblem(summary.status) ?? { kind: "loading" },
          },
          run: 0,
          running: false,
          again: false,
          subscribed: false,
          lastReadAt: 0,
        };
        this.entries.set(summary.serverId, created);
        this.watchConnecting(created);
        changed = true;
        if (this.consumers > 0) this.startIfOnline(created);
        continue;
      }
      const previous = entry.summary;
      entry.summary = summary;
      if (previous.label !== summary.label || previous.status !== summary.status) {
        entry.state = { ...entry.state, label: summary.label, connection: summary.status };
        changed = true;
      }
      if (previous.status !== summary.status) {
        // A reconnect gets new handles: whatever ran on the old connection ends here.
        this.stop(entry);
        if (summary.status === "online") {
          this.stopConnecting(entry);
          if (this.consumers > 0) this.startIfOnline(entry);
        } else if (entry.state.asks === undefined) {
          this.watchConnecting(entry);
          entry.state = { ...entry.state, problem: connectionProblem(summary.status) };
        } else entry.state = { ...entry.state, problem: this.dropped(entry) };
      }
    }
    this.order = summaries.map((host) => host.serverId);
    if (changed) this.emit();
  }

  /** Reads the host again now, e.g. after an answer there. */
  refresh(serverId: string): void {
    const entry = this.entries.get(serverId);
    if (entry?.running) this.load(entry, entry.run);
  }

  /**
   * An answer to this ask may or may not have run on its host: lock the ask until a read settles it, or until the
   * human confirms they checked (`confirmChecked`).
   */
  markUnknown(
    ask: HostedAsk,
    answer: { verb: SendVerb; reason: UnknownReason; actionId?: string; note?: string; images?: readonly unknown[] },
  ): void {
    const host = hostOf(ask);
    if (!host) return;
    const note = trimmedNote(answer.note);
    this.unknown.set(askKey(ask), {
      serverId: host.serverId,
      verb: answer.verb,
      reason: answer.reason,
      before: seen(ask),
      what: answerWhat(ask, answer.verb, answer.actionId, note, answer.images?.length),
      note,
      phase: "pending",
      askId: ask.id,
      workspaceId: ask.workspaceId,
      settleAfter: Date.now() + UNKNOWN_GRACE_MS,
      afterRead: this.reads,
    });
    this.emit();
    // If the host is still there, read it once the grace has passed; otherwise when it's back.
    setTimeout(() => this.refresh(host.serverId), UNKNOWN_GRACE_MS);
  }

  /** The human checked the ask and chose to go on: unlock it, but keep watching for the answer arriving late. */
  confirmChecked(key: string): void {
    const pending = this.unknown.get(key);
    if (!pending || pending.phase === "watching") return;
    this.unknown.set(key, { ...pending, phase: "watching" });
    this.emit();
  }

  /**
   * The one check before anything is sent about an ask from another host, against the store's state now. Refuses
   * when the ask's host isn't current, an earlier answer's outcome is still unknown, or a send for it is on its way.
   * Undo is offered right after an answer, before the host is read again, so it skips the first check. Asks without
   * a host pass untouched. Returns the release to call once the send settled.
   */
  guardSend(ask: object & { workspaceId: string; id: string }, verb: SendVerb): () => void {
    const host = hostOf(ask);
    if (!host) return () => undefined;
    const key = askKey(ask);
    const entry = this.entries.get(host.serverId);
    const label = entry?.state.label ?? host.serverId;
    if (this.sending.has(key)) throw new SendRefused(`Not sent: an answer to ${ask.id} is already on its way to ${label}.`);
    if (this.queued.has(key)) throw new SendRefused(`Not sent: an answer to ${ask.id} already waits for ${label}.`);
    if (isLocking(this.unknown.get(key)))
      throw new SendRefused(`Not sent: an earlier answer to ${ask.id} may have reached ${label}. Check the ask first.`);
    if (verb !== "undo" && (!entry || !isCurrent(entry.state)))
      throw new SendRefused(`Not sent: ${label} can't be read now, so ${ask.id} may be out of date.`);
    // Only Undo answers an ask that was just answered; Discuss doesn't answer it.
    if (verb !== "undo" && verb !== "discuss" && this.awaiting.has(key))
      throw new SendRefused(`Not sent: your last answer to ${ask.id} is still being confirmed by ${label}.`);
    this.sending.add(key);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.sending.delete(key);
    };
  }

  /**
   * An answer (or an undo) went through: until a read of the host that starts after now has been applied, the ask
   * can't be answered again. An earlier answer the human already checked is no longer watched. Discuss doesn't
   * answer the ask, so it records nothing.
   */
  sent(ask: object & { workspaceId: string; id: string }, verb: SendVerb): void {
    const host = hostOf(ask);
    if (!host) return;
    const key = askKey(ask);
    if (this.unknown.get(key)?.phase === "watching") this.unknown.delete(key);
    if (verb !== "discuss") this.awaiting.set(key, { serverId: host.serverId, afterRead: this.reads });
    this.emit();
  }

  /** The ask's host is listed but can't be read now, so an answer to it would wait here (`queue`). */
  isStale(ask: object): boolean {
    const host = hostOf(ask);
    const entry = host && this.entries.get(host.serverId);
    return entry !== undefined && !isCurrent(entry.state);
  }

  /**
   * An answer to an ask whose host can't be read now (offline, reconnecting, not answering): it waits here, and the
   * host's next fresh read sends it, only if that read still shows the ask as the human saw it. Refused like
   * `guardSend` when the ask is locked, being answered or already has an answer waiting. In memory only.
   */
  queue(
    ask: HostedAsk,
    answer: { verb: QueuedVerb; actionId?: string; note?: string; images?: readonly AskImage[] },
  ): QueuedAnswer {
    const host = hostOf(ask);
    if (!host || !this.isStale(ask)) throw new SendRefused(`Not queued: ${ask.id} can be answered now.`);
    const key = askKey(ask);
    const label = this.entries.get(host.serverId)!.state.label;
    if (this.sending.has(key)) throw new SendRefused(`Not queued: an answer to ${ask.id} is already on its way to ${label}.`);
    if (this.queued.has(key)) throw new SendRefused(`Not queued: an answer to ${ask.id} already waits for ${label}.`);
    if (isLocking(this.unknown.get(key)))
      throw new SendRefused(`Not queued: an earlier answer to ${ask.id} may have reached ${label}. Check the ask first.`);
    if (this.awaiting.has(key)) throw new SendRefused(`Not queued: your last answer to ${ask.id} is still being confirmed by ${label}.`);
    const note = trimmedNote(answer.note);
    const queued: QueuedAnswer = {
      serverId: host.serverId,
      askId: ask.id,
      workspaceId: ask.workspaceId,
      verb: answer.verb,
      ...(answer.actionId === undefined ? {} : { actionId: answer.actionId }),
      ...(note === undefined ? {} : { note }),
      ...(answer.images?.length ? { images: answer.images } : {}),
      before: seen(ask),
      ...(ask.pr ? { beforePr: prSeen(ask.pr) } : {}),
      what: answerWhat(ask, answer.verb, answer.actionId, note, answer.images?.length),
    };
    this.queued.set(key, queued);
    this.emit();
    return queued;
  }

  /**
   * Takes a queued answer back before it went out, its text back in the reply box; returns it, or undefined once it is
   * gone (sent or dropped).
   */
  cancelQueued(key: string): QueuedAnswer | undefined {
    const queued = this.queued.get(key);
    if (!queued) return undefined;
    this.queued.delete(key);
    keepText(queued);
    this.emit();
    return queued;
  }

  /**
   * Runs `call` after the host's next fresh read, for a change that only this device knew while the host couldn't be
   * read (a Later). Dropped with the host.
   */
  afterFreshRead(serverId: string, call: () => void): void {
    this.whenFresh.set(serverId, [...(this.whenFresh.get(serverId) ?? []), call]);
  }

  dispose(): void {
    this.disposed = true;
    this.stopFocus?.();
    for (const entry of this.entries.values()) {
      this.stop(entry);
      if (entry.connecting) clearTimeout(entry.connecting);
    }
    this.entries.clear();
    this.unknown.clear();
    this.queued.clear();
    this.whenFresh.clear();
    this.listeners.clear();
    this.settledListeners.clear();
    this.queuedListeners.clear();
  }

  private emit(): void {
    this.snapshot = {
      hosts: this.order.flatMap((serverId) => {
        const entry = this.entries.get(serverId);
        return entry ? [entry.state] : [];
      }),
      unknown: new Map(this.unknown),
      awaiting: new Set(this.awaiting.keys()),
      queued: new Map(this.queued),
      sending: new Set(this.flushing),
    };
    for (const listener of this.listeners) listener();
  }

  /**
   * The problem of a host whose asks are known and whose connection dropped. The app reconnects by itself, usually
   * within a second or two (a phone drops every connection in the background), so the host reads as offline only
   * after the time limit, and then stays offline through the retries until it is online.
   */
  private dropped(entry: Entry): HostProblem {
    if (entry.summary.status === "offline" || entry.state.problem?.kind === "offline") {
      this.stopConnecting(entry);
      return { kind: "offline" };
    }
    if (!entry.connecting) this.offlineAfterLimit(entry);
    return { kind: "loading" };
  }

  private stopConnecting(entry: Entry): void {
    if (entry.connecting) clearTimeout(entry.connecting);
    entry.connecting = undefined;
  }

  /** A host the app can't finish connecting to within the time limit can't be counted: it reads as offline. */
  private watchConnecting(entry: Entry): void {
    this.stopConnecting(entry);
    const { status } = entry.summary;
    if (status === "idle" || status === "connecting") this.offlineAfterLimit(entry);
  }

  private offlineAfterLimit(entry: Entry): void {
    entry.connecting = setTimeout(() => {
      entry.connecting = undefined;
      if (entry.state.problem?.kind !== "loading") return;
      entry.state = { ...entry.state, problem: { kind: "offline" } };
      this.emit();
    }, this.options.timeoutMs ?? HOST_READ_TIMEOUT_MS);
  }

  private startIfOnline(entry: Entry): void {
    if (entry.running || entry.summary.status !== "online" || this.disposed) return;
    const run = ++entry.run;
    entry.running = true;
    entry.again = false;
    entry.state = { ...entry.state, problem: { kind: "loading" } };
    const { serverId } = entry.summary;
    this.load(entry, run);
    this.follow(entry, run);
    try {
      entry.stopSnoozed = this.clients.observeSnoozed?.(serverId, (snoozed) => {
        if (entry.run !== run) return;
        entry.state = { ...entry.state, snoozed };
        this.emit();
      });
    } catch {
      // A host without workspace snooze, or one that dropped meanwhile: its asks count unsnoozed.
    }
    entry.poll = setInterval(() => this.tick(entry, run), this.options.pollMs ?? HOST_POLL_MS);
    this.emit();
  }

  /** A poll tick: nothing while the app is hidden; with a live subscription, only every `HOST_BACKSTOP_MS`. */
  private tick(entry: Entry, run: number): void {
    if (this.options.focus && !this.options.focus.isFocused()) return;
    if (entry.subscribed && Date.now() - entry.lastReadAt < (this.options.backstopMs ?? HOST_BACKSTOP_MS) - 1) return;
    this.load(entry, run);
  }

  private focusChanged(focused: boolean): void {
    if (!focused) {
      this.hiddenSince ??= Date.now();
      return;
    }
    const hiddenFor = this.hiddenSince === undefined ? 0 : Date.now() - this.hiddenSince;
    this.hiddenSince = undefined;
    let changed = false;
    const suspends = this.options.focus?.suspendsInBackground === true;
    for (const entry of this.entries.values()) {
      const { status } = entry.summary;
      // The drop happened while the app was suspended, and its time ran out there: reconnecting starts now.
      if (hiddenFor >= STALE_AFTER_MS && suspends && entry.state.asks !== undefined && status !== "online" && status !== "offline") {
        this.stopConnecting(entry);
        entry.state = { ...entry.state, problem: { kind: "loading" } };
        this.offlineAfterLimit(entry);
        changed = true;
      }
      if (!entry.running) continue;
      // Pushes can't be trusted after a long pause where the OS suspends the app, nor for a host that has none.
      if (hiddenFor >= STALE_AFTER_MS && (suspends || !entry.subscribed)) {
        entry.freshAfter = this.reads;
        if (entry.state.problem === undefined) {
          entry.state = { ...entry.state, problem: { kind: "loading" } };
          changed = true;
        }
      }
      this.load(entry, entry.run);
    }
    if (changed) this.emit();
  }

  private follow(entry: Entry, run: number): void {
    const { serverId } = entry.summary;
    try {
      const subscription = this.clients.rpc(serverId).subscribe(askChanges, {}, () => this.load(entry, run), {
        onClosed: ({ error }) => {
          if (entry.run !== run) return;
          entry.subscription = undefined;
          entry.subscribed = false;
          // A replaced connection: take a new handle and read again. Other closes (an Asks version without the
          // subscription, a plugin reload there) leave the poll to it.
          if (codeOf(error) === "connection_changed") this.restart(entry);
        },
      });
      entry.subscription = subscription;
      // An Asks version or host without the subscription refuses it: then the 4 s poll stays.
      // A handle without `ready` isn't confirmed: the 4 s poll stays.
      subscription.ready?.then(
        () => {
          if (entry.run === run && entry.subscription === subscription) entry.subscribed = true;
        },
        () => undefined,
      );
    } catch {
      // Hosts without plugin subscriptions: the poll carries on alone.
    }
  }

  private restart(entry: Entry): void {
    this.stop(entry);
    if (this.consumers > 0) this.startIfOnline(entry);
  }

  private stop(entry: Entry): void {
    entry.run++;
    entry.running = false;
    entry.subscribed = false;
    const { subscription, stopSnoozed, poll, inflight } = entry;
    entry.subscription = entry.stopSnoozed = entry.poll = entry.inflight = undefined;
    if (subscription) {
      try {
        if (subscription.release) void subscription.release().catch(() => undefined);
        else subscription();
      } catch {
        // Already closed with its connection.
      }
    }
    stopSnoozed?.();
    if (poll) clearInterval(poll);
    if (inflight) clearTimeout(inflight.timer);
  }

  private load(entry: Entry, run: number): void {
    if (entry.run !== run || !entry.running) return;
    if (entry.inflight) {
      entry.again = true;
      return;
    }
    const id = ++this.reads;
    const { serverId } = entry.summary;
    const timer = setTimeout(() => {
      if (entry.inflight?.id !== id) return;
      // Abandoned: a late answer is ignored, and the next poll asks again.
      entry.inflight = undefined;
      this.failed(entry, new HostTimeoutError(serverId));
    }, this.options.timeoutMs ?? HOST_READ_TIMEOUT_MS);
    entry.inflight = { id, timer };
    const startedAt = Date.now();
    entry.lastReadAt = startedAt;
    const settled = (apply: () => void) => {
      if (entry.run !== run || entry.inflight?.id !== id) return;
      clearTimeout(timer);
      entry.inflight = undefined;
      apply();
      if (entry.again) {
        entry.again = false;
        this.load(entry, run);
      }
    };
    let read: Promise<unknown>;
    try {
      read = this.clients.rpc(serverId).rpc(listAsks, {});
    } catch (error) {
      read = Promise.reject(error);
    }
    read.then(
      (output) =>
        settled(() => {
          // getPluginRpc parses with the contract too; this keeps another host's answer data either way.
          const parsed = listAsks.output.safeParse(output);
          if (!parsed.success) return this.failed(entry, Object.assign(new Error("invalid"), { code: "invalid_response" }));
          this.loaded(entry, parsed.data, startedAt, id);
        }),
      (error: unknown) =>
        settled(() => {
          this.failed(entry, error);
          if (codeOf(error) === "connection_changed") this.restart(entry);
        }),
    );
  }

  private loaded(
    entry: Entry,
    output: { asks: Parameters<typeof withHost>[0][]; workspaceNames?: Record<string, string> },
    startedAt: number,
    readId: number,
  ): void {
    const { serverId } = entry.summary;
    const asks = output.asks.map((ask) => withHost(ask, serverId));
    // A read that started before the host had to be read afresh updates the list but doesn't make it current.
    const fresh = entry.freshAfter === undefined || readId > entry.freshAfter;
    if (fresh) entry.freshAfter = undefined;
    this.stopConnecting(entry);
    entry.state = {
      ...entry.state,
      asks,
      readAt: Date.now(),
      workspaceNames: output.workspaceNames ?? {},
      problem: fresh ? undefined : entry.state.problem,
    };
    // Answers this read started after are in it now.
    for (const [key, pending] of this.awaiting) {
      if (pending.serverId === serverId && readId > pending.afterRead) this.awaiting.delete(key);
    }
    const byKey = new Map(asks.map((ask) => [askKey(ask), ask]));
    const events: SettledEvent[] = [];
    for (const [key, pending] of this.unknown) {
      // Only a read that started after the failure, and after the grace, may settle it.
      if (pending.serverId !== serverId || readId <= pending.afterRead || startedAt < pending.settleAfter) continue;
      const settlement = settle(pending, byKey.get(key));
      if (settlement === "no_sign" || settlement === "changed") {
        // Neither proves anything; a confirmed one stays watched, an unconfirmed one says why it is still locked.
        if (pending.phase !== "watching" && pending.phase !== settlement) {
          this.unknown.set(key, { ...pending, phase: pending.phase === "changed" ? "changed" : settlement });
        }
        continue;
      }
      this.unknown.delete(key);
      // The text went out with an answer that landed: don't leave it to be sent twice. A draft that changed since
      // (more typed, or a dictation added) stays.
      if (settlement === "reached" && pending.note && readDraft(pending.workspaceId, pending.askId, serverId) === pending.note)
        writeDraft(pending.workspaceId, pending.askId, "", serverId);
      events.push({ key, verb: pending.verb, askId: pending.askId, serverId, settlement });
    }
    this.emit();
    for (const event of events) for (const listener of this.settledListeners) listener(event);
    if (!fresh) return;
    this.sendQueued(entry, byKey);
    const calls = this.whenFresh.get(serverId);
    this.whenFresh.delete(serverId);
    for (const call of calls ?? []) call();
  }

  /**
   * After a fresh read: each answer that waited for this host goes out if the read shows the ask as the human answered
   * it, through the same guard as any answer. An ask that moved on meanwhile gets nothing, and its text goes back in
   * the reply box.
   */
  private sendQueued(entry: Entry, byKey: ReadonlyMap<string, HostedAsk>): void {
    const { serverId } = entry.summary;
    for (const [key, queued] of [...this.queued]) {
      if (queued.serverId !== serverId) continue;
      this.queued.delete(key);
      const base = { key, askId: queued.askId, serverId, what: queued.what };
      const lost = queued.images?.length ? { images: queued.images.length } : {};
      const now = byKey.get(key);
      if (!now || !same(seen(now), queued.before) || (now.pr ? prSeen(now.pr) : undefined) !== queued.beforePr) {
        keepText(queued);
        this.emitQueued({ ...base, ...lost, outcome: now ? "changed" : "closed" });
        continue;
      }
      const { verb, actionId, note, images } = queued;
      const label = entry.state.label;
      const input = {
        workspaceId: now.workspaceId,
        id: now.id,
        verb,
        ...(actionId === undefined ? {} : { actionId }),
        ...(note === undefined ? {} : { note }),
        ...(images ? { images: [...images] } : {}),
      };
      this.flushing.add(key);
      const settled = () => {
        this.flushing.delete(key);
        this.emit();
      };
      sendChange(this, label, now, { verb, actionId, note, images }, () => this.clients.rpc(serverId).rpc(actOnAsk, input)).then(
        (result) => {
          settled();
          this.refresh(serverId);
          this.emitQueued({ ...base, outcome: "sent", notified: (result as { notified?: boolean } | null)?.notified !== false });
        },
        (error: unknown) => {
          settled();
          const failure = sendFailure(error, label);
          // Back in the box either way; an unknown outcome also locks the ask, and clears it if the answer landed.
          keepText(queued);
          this.emitQueued({ ...base, ...lost, outcome: "failed", message: failure.message, unknown: failure.unknown });
        },
      );
    }
    this.emit();
  }

  private emitQueued(event: QueuedEvent): void {
    for (const listener of this.queuedListeners) listener(event);
  }

  private failed(entry: Entry, error: unknown): void {
    const problem = readProblem(error);
    // The read can fail before the host's status says the connection dropped.
    const droppedNow = problem.kind === "offline" && entry.state.asks !== undefined;
    if (!droppedNow) this.stopConnecting(entry);
    entry.state = { ...entry.state, problem: droppedNow ? this.dropped(entry) : problem };
    this.emit();
  }
}

/** What of a PR an answer may rest on: merged or closed, checks, review, head. Deployments and fetch times don't count. */
function prSeen(pr: NonNullable<HostedAsk["pr"]>): string {
  const { state, isDraft, reviewDecision, checks, failedCheck, mergeable, headSha } = pr;
  return JSON.stringify([state, isDraft, reviewDecision, checks, failedCheck ?? false, mergeable, headSha ?? null]);
}

/** A queued answer that won't go out: its text goes back in the ask's reply box, after anything typed since. */
function keepText(queued: QueuedAnswer): void {
  if (!queued.note) return;
  const draft = readDraft(queued.workspaceId, queued.askId, queued.serverId);
  writeDraft(queued.workspaceId, queued.askId, mergeDraft(draft, queued.note), queued.serverId);
}
