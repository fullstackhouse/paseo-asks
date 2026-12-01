import { listAsks, type ActVerb } from "../shared/asks";
import { askChanges } from "../shared/changes";
import {
  HOST_READ_TIMEOUT_MS,
  HostTimeoutError,
  readProblem,
  seen,
  settle,
  type HostAsks,
  type HostConnection,
  type HostProblem,
  type Settlement,
  type UnknownOutcome,
} from "./all-hosts";
import { readDraft, writeDraft } from "./drafts";
import { askKey, hostOf, withHost, type HostedAsk } from "./hosted";

/** How often each online host is read again; the change subscription usually beats it. Same as `POLL_MS`. */
export const HOST_POLL_MS = 4000;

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
}

export interface SettledEvent {
  key: string;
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
  /** While the app is still connecting to the host: when that has taken too long, it reads as offline. */
  connecting?: ReturnType<typeof setTimeout>;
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
  private readonly unknown = new Map<
    string,
    UnknownOutcome & { note?: string; askId: string; workspaceId: string; settleAfter: number }
  >();
  private snapshot: HostsSnapshot = { hosts: [], unknown: new Map() };
  private consumers = 0;
  private reads = 0;
  private disposed = false;

  constructor(
    private readonly clients: HostClients,
    private readonly options: { pollMs?: number; timeoutMs?: number } = {},
  ) {}

  getSnapshot = (): HostsSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  onSettled(listener: (event: SettledEvent) => void): () => void {
    this.settledListeners.add(listener);
    return () => this.settledListeners.delete(listener);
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

  /** The connection dropped after the answer went out: lock the ask until a read settles it. */
  markUnknown(ask: HostedAsk, verb: ActVerb, note?: string): void {
    const host = hostOf(ask);
    if (!host) return;
    this.unknown.set(askKey(ask), {
      serverId: host.serverId,
      verb,
      before: seen(ask),
      note,
      askId: ask.id,
      workspaceId: ask.workspaceId,
      settleAfter: Date.now() + UNKNOWN_GRACE_MS,
    });
    this.emit();
    // If the host is still there, read it once the grace has passed; otherwise when it's back.
    setTimeout(() => this.refresh(host.serverId), UNKNOWN_GRACE_MS);
  }

  /** The human read what the card said about an outcome the read couldn't settle. */
  dismissUnknown(key: string): void {
    if (this.unknown.delete(key)) this.emit();
  }

  dispose(): void {
    this.disposed = true;
    for (const entry of this.entries.values()) {
      this.stop(entry);
      if (entry.connecting) clearTimeout(entry.connecting);
    }
    this.entries.clear();
    this.unknown.clear();
    this.listeners.clear();
    this.settledListeners.clear();
  }

  private emit(): void {
    this.snapshot = {
      hosts: this.order.flatMap((serverId) => {
        const entry = this.entries.get(serverId);
        return entry ? [entry.state] : [];
      }),
      unknown: new Map(this.unknown),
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
    entry.poll = setInterval(() => this.load(entry, run), this.options.pollMs ?? HOST_POLL_MS);
    this.emit();
  }

  private follow(entry: Entry, run: number): void {
    const { serverId } = entry.summary;
    try {
      const subscription = this.clients.rpc(serverId).subscribe(askChanges, {}, () => this.load(entry, run), {
        onClosed: ({ error }) => {
          if (entry.run !== run) return;
          entry.subscription = undefined;
          // A replaced connection: take a new handle and read again. Other closes (an Asks version without the
          // subscription, a plugin reload there) leave the poll to it.
          if (codeOf(error) === "connection_changed") this.restart(entry);
        },
      });
      entry.subscription = subscription;
      subscription.ready?.catch(() => undefined);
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
          this.loaded(entry, parsed.data, startedAt);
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
  ): void {
    const { serverId } = entry.summary;
    const asks = output.asks.map((ask) => withHost(ask, serverId));
    entry.state = {
      ...entry.state,
      asks,
      readAt: Date.now(),
      workspaceNames: output.workspaceNames ?? {},
      problem: undefined,
    };
    const byKey = new Map(asks.map((ask) => [askKey(ask), ask]));
    const events: SettledEvent[] = [];
    for (const [key, pending] of this.unknown) {
      if (pending.serverId !== serverId || pending.changed || startedAt < pending.settleAfter) continue;
      const settlement = settle(pending, byKey.get(key));
      if (settlement === "changed") {
        this.unknown.set(key, { ...pending, changed: true });
        continue;
      }
      this.unknown.delete(key);
      // The text went out with an answer that landed: don't leave it to be sent twice.
      if (settlement === "reached" && pending.note && readDraft(pending.workspaceId, pending.askId, serverId) === pending.note)
        writeDraft(pending.workspaceId, pending.askId, "", serverId);
      events.push({ key, askId: pending.askId, serverId, settlement });
    }
    this.emit();
    for (const event of events) for (const listener of this.settledListeners) listener(event);
  }

  private failed(entry: Entry, error: unknown): void {
    entry.state = { ...entry.state, problem: readProblem(error) };
    this.emit();
  }
}
