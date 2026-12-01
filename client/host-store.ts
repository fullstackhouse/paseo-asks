import { listAsks } from "../shared/asks";
import { askChanges } from "../shared/changes";
import {
  HOST_READ_TIMEOUT_MS,
  HostTimeoutError,
  isCurrent,
  readProblem,
  type HostAsks,
  type HostConnection,
  type HostProblem,
  type SendVerb,
  type UnknownOutcome,
  type UnknownReason,
} from "./all-hosts";
import { Answers, SendRefused, UNKNOWN_GRACE_MS, type ReadStart, type SettledEvent } from "./answers";
import { askKey, hostOf, withHost, type HostedAsk } from "./hosted";

/** How often a host without a live change subscription is read again. Same as `POLL_MS`. */
export const HOST_POLL_MS = 4000;

/** With a live change subscription, the poll is only the backstop for a missed push. */
export const HOST_BACKSTOP_MS = 30_000;

/**
 * After the app was hidden this long, a host without a live subscription (nothing pushed its changes meanwhile) is
 * not shown as current until it has been read again. Subscribed hosts got their changes pushed while hidden.
 */
export const STALE_AFTER_MS = 30_000;

/** A configured host as `useHosts()` lists it. */
export interface HostSummary {
  readonly serverId: string;
  readonly label: string;
  readonly status: HostConnection;
}

type SubscriptionHandle = (() => void) & { readonly ready?: Promise<void>; release?(): Promise<void> };

/** The slice of `getPluginRpc(serverId)` the store uses. */
export interface HostRpc {
  rpc(contract: typeof listAsks, input: Record<string, never>): Promise<unknown>;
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
  /** While the app is still connecting to the host: when that has taken too long, it reads as offline. */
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
  private readonly answers: Answers;
  private readonly stopAnswers: (() => void)[];
  private stopFocus?: () => void;
  private hiddenSince?: number;
  private snapshot: HostsSnapshot = { hosts: [], unknown: new Map(), awaiting: new Set() };
  private consumers = 0;
  private disposed = false;

  constructor(
    private readonly clients: HostClients,
    private readonly options: {
      pollMs?: number;
      backstopMs?: number;
      timeoutMs?: number;
      focus?: FocusSource;
      /** The app's shared answers; one of its own when left out. */
      answers?: Answers;
    } = {},
  ) {
    this.answers = options.answers ?? new Answers();
    // Answers given on other surfaces lock the asks here too, and are read again here at once.
    this.stopAnswers = [this.answers.subscribe(() => this.emit()), this.answers.onOutdated((serverId) => this.refresh(serverId))];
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
    return this.answers.onSettled(listener);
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
        this.watchConnecting(entry);
        // A reconnect gets new handles: whatever ran on the old connection ends here.
        this.stop(entry);
        if (summary.status === "online") {
          if (this.consumers > 0) this.startIfOnline(entry);
        } else entry.state = { ...entry.state, problem: connectionProblem(summary.status) };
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

  /** `Answers.markUnknown`, and a read of the host once it may settle it (if the host is still there). */
  markUnknown(ask: HostedAsk, answer: { verb: SendVerb; reason: UnknownReason; actionId?: string; note?: string }): void {
    const host = hostOf(ask);
    if (!host) return;
    this.answers.markUnknown(host.serverId, ask, answer);
    setTimeout(() => this.refresh(host.serverId), UNKNOWN_GRACE_MS);
  }

  confirmChecked(key: string): void {
    this.answers.confirmChecked(key);
  }

  /**
   * `Answers.guard`, which also refuses when the ask's host isn't current. Undo is offered right after an answer,
   * before the host is read again, so it skips that. Asks without a host aren't this store's.
   */
  guardSend(ask: object & { workspaceId: string; id: string }, verb: SendVerb): () => void {
    const host = hostOf(ask);
    if (!host) return () => undefined;
    const entry = this.entries.get(host.serverId);
    const label = entry?.state.label ?? host.serverId;
    if (verb !== "undo" && (!entry || !isCurrent(entry.state)))
      throw new SendRefused(`Not sent: ${label} can't be read now, so ${ask.id} may be out of date.`);
    return this.answers.guard(host.serverId, label, ask, verb);
  }

  sent(ask: object & { workspaceId: string; id: string }, verb: SendVerb): void {
    const host = hostOf(ask);
    if (host) this.answers.sent(host.serverId, ask, verb);
  }

  dispose(): void {
    this.disposed = true;
    for (const stop of this.stopAnswers) stop();
    this.stopFocus?.();
    for (const entry of this.entries.values()) {
      this.stop(entry);
      if (entry.connecting) clearTimeout(entry.connecting);
    }
    this.entries.clear();
    this.listeners.clear();
  }

  private emit(): void {
    const hosts = this.order.flatMap((serverId) => {
      const entry = this.entries.get(serverId);
      return entry ? [entry.state] : [];
    });
    this.snapshot = {
      hosts,
      unknown: this.answers.unknown(),
      awaiting: new Set(
        hosts.flatMap(({ serverId, asks = [] }) => asks.filter((ask) => this.answers.confirming(serverId, ask)).map(askKey)),
      ),
    };
    for (const listener of this.listeners) listener();
  }

  /** A host the app can't finish connecting to within the time limit can't be counted: it reads as offline. */
  private watchConnecting(entry: Entry): void {
    if (entry.connecting) clearTimeout(entry.connecting);
    entry.connecting = undefined;
    const { status } = entry.summary;
    if (status !== "idle" && status !== "connecting") return;
    entry.connecting = setTimeout(() => {
      entry.connecting = undefined;
      if (entry.summary.status !== status || entry.state.problem?.kind !== "loading") return;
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
      if (!entry.running) continue;
      // Pushes can't be trusted after a long pause where the OS suspends the app, nor for a host that has none.
      if (hiddenFor >= STALE_AFTER_MS && (suspends || !entry.subscribed)) {
        entry.freshAfter = this.answers.reads;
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
    const start = this.answers.startRead();
    const id = start.read;
    const { serverId } = entry.summary;
    const timer = setTimeout(() => {
      if (entry.inflight?.id !== id) return;
      // Abandoned: a late answer is ignored, and the next poll asks again.
      entry.inflight = undefined;
      this.failed(entry, new HostTimeoutError(serverId));
    }, this.options.timeoutMs ?? HOST_READ_TIMEOUT_MS);
    entry.inflight = { id, timer };
    entry.lastReadAt = start.startedAt;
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
          this.loaded(entry, parsed.data, start);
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
    start: ReadStart,
  ): void {
    const { serverId } = entry.summary;
    const asks = output.asks.map((ask) => withHost(ask, serverId));
    // A read that started before the host had to be read afresh updates the list but doesn't make it current.
    const fresh = entry.freshAfter === undefined || start.read > entry.freshAfter;
    if (fresh) entry.freshAfter = undefined;
    entry.state = {
      ...entry.state,
      asks,
      readAt: Date.now(),
      workspaceNames: output.workspaceNames ?? {},
      problem: fresh ? undefined : entry.state.problem,
    };
    this.answers.applied({ serverId }, asks, start);
    this.emit();
  }

  private failed(entry: Entry, error: unknown): void {
    entry.state = { ...entry.state, problem: readProblem(error) };
    this.emit();
  }
}
