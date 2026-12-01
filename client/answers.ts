import type { Ask } from "../shared/asks";
import {
  answerWhat,
  isLocking,
  seen,
  settle,
  trimmedNote,
  type SendVerb,
  type Settlement,
  type UnknownOutcome,
  type UnknownReason,
} from "./all-hosts";
import { appShared } from "./app-shared";
import { readDraft, writeDraft } from "./drafts";
import { readOf, stampRead, workspaceKey } from "./hosted";

/**
 * Only a read that starts this long after an answer's connection dropped may settle it: the host may still be running
 * the answer it got just before, and a read that overtook it would say it never arrived.
 */
export const UNKNOWN_GRACE_MS = 3000;

/** Thrown by `guard`; `sendFailure` reads `send_refused` as "nothing was sent". */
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

type AskRef = Pick<Ask, "workspaceId" | "id">;

interface Pending extends UnknownOutcome {
  askId: string;
  workspaceId: string;
  settleAfter: number;
  afterRead: number;
  /** A list of every workspace stopped showing the ask, and `closed` was announced. */
  gone?: boolean;
}

interface AnswersData {
  /** Numbers every read of any host, so "started after" never depends on the clock. */
  reads: number;
  version: number;
  /** Asks with a send on its way. */
  sending: Set<string>;
  unknown: Map<string, Pending>;
  /** Ask → a copy of it from this read or an earlier one can't be answered. */
  outdated: Map<string, number>;
  listeners: Set<() => void>;
  settledListeners: Set<(event: SettledEvent) => void>;
  outdatedListeners: Set<(serverId: string) => void>;
}

export function newAnswersData(): AnswersData {
  return {
    reads: 0,
    version: 0,
    sending: new Set(),
    unknown: new Map(),
    outdated: new Map(),
    listeners: new Set(),
    settledListeners: new Set(),
    outdatedListeners: new Set(),
  };
}

/** A read's number and start time, taken when it starts. */
export interface ReadStart {
  readonly read: number;
  readonly startedAt: number;
}

/** An ask on a host; the same key as `askKey` gives an every-host ask. */
export function answerKey(serverId: string, ask: AskRef): string {
  return workspaceKey(serverId, `${ask.workspaceId}/${ask.id}`);
}

function listen<T>(listeners: Set<T>, listener: T): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** One surface's failing listener must not fail an answer that landed, or a read, for the others. */
function notify<Args extends unknown[]>(listeners: ReadonlySet<(...args: Args) => void>, ...args: Args): void {
  for (const listener of [...listeners]) {
    try {
      listener(...args);
    } catch (error) {
      console.error("[asks] answer listener failed", error);
    }
  }
}

/**
 * What is known about the answers sent from this app, per host and ask: one on its way, one whose outcome is unknown,
 * and which copies of the ask are too old to answer. Surfaces hold their own copies of an ask (the host store, one
 * React Query entry per list), so a copy carries the number of the read it came from, and a fresh read by one surface
 * says nothing about another's copy.
 */
export class Answers {
  constructor(private readonly data: AnswersData = newAnswersData()) {}

  subscribe = (listener: () => void): (() => void) => listen(this.data.listeners, listener);

  /** Changes whenever anything here that a card shows does. */
  getVersion = (): number => this.data.version;

  onSettled(listener: (event: SettledEvent) => void): () => void {
    return listen(this.data.settledListeners, listener);
  }

  /** Copies of this host's asks became too old to answer: read it again. */
  onOutdated(listener: (serverId: string) => void): () => void {
    return listen(this.data.outdatedListeners, listener);
  }

  /** Reads started so far; a read that starts later gets a higher number. */
  get reads(): number {
    return this.data.reads;
  }

  startRead(): ReadStart {
    return { read: ++this.data.reads, startedAt: Date.now() };
  }

  unknownOf(serverId: string, ask: AskRef): UnknownOutcome | undefined {
    return this.data.unknown.get(answerKey(serverId, ask));
  }

  unknown(): ReadonlyMap<string, UnknownOutcome> {
    return new Map(this.data.unknown);
  }

  /** This copy is too old: answered since, and no read that started afterwards has brought it up to date. */
  confirming(serverId: string, ask: AskRef): boolean {
    const outdated = this.data.outdated.get(answerKey(serverId, ask));
    return outdated !== undefined && readOf(ask) <= outdated;
  }

  /**
   * The one check before anything is sent about an ask, against the state now. Refuses when a send for it is on its
   * way, an earlier answer's outcome is still unknown, or this copy of it is too old. Undo answers an ask that was
   * just answered, and Discuss doesn't answer it, so both skip the last check. Returns the release to call once the
   * send settled.
   */
  guard(serverId: string, label: string, ask: AskRef, verb: SendVerb): () => void {
    const key = answerKey(serverId, ask);
    const { sending, unknown } = this.data;
    if (sending.has(key)) throw new SendRefused(`Not sent: an answer to ${ask.id} is already on its way to ${label}.`);
    if (isLocking(unknown.get(key)))
      throw new SendRefused(`Not sent: an earlier answer to ${ask.id} may have reached ${label}. Check the ask first.`);
    if (verb !== "undo" && verb !== "discuss" && this.confirming(serverId, ask))
      throw new SendRefused(`Not sent: your last answer to ${ask.id} is still being confirmed by ${label}.`);
    sending.add(key);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      sending.delete(key);
    };
  }

  /**
   * An answer (or an undo) went through: copies from reads that started before now can't be answered. An earlier
   * answer the human already checked is no longer watched. Discuss doesn't answer the ask, so it outdates nothing.
   */
  sent(serverId: string, ask: AskRef, verb: SendVerb): void {
    const key = answerKey(serverId, ask);
    if (this.data.unknown.get(key)?.phase === "watching") this.data.unknown.delete(key);
    if (verb !== "discuss") this.outdate(key, this.data.reads);
    this.emit();
    this.announceOutdated(serverId);
  }

  /**
   * An answer to this ask may or may not have run on its host: lock the ask until a read settles it, or until the
   * human confirms they checked (`confirmChecked`).
   */
  markUnknown(serverId: string, ask: Ask, answer: { verb: SendVerb; reason: UnknownReason; actionId?: string; note?: string }): void {
    const note = trimmedNote(answer.note);
    this.data.unknown.set(answerKey(serverId, ask), {
      serverId,
      verb: answer.verb,
      reason: answer.reason,
      before: seen(ask),
      what: answerWhat(ask, answer.verb, answer.actionId, note),
      note,
      phase: "pending",
      askId: ask.id,
      workspaceId: ask.workspaceId,
      settleAfter: Date.now() + UNKNOWN_GRACE_MS,
      afterRead: this.data.reads,
    });
    this.emit();
  }

  /** The human checked the ask and chose to go on: unlock it, but keep watching for the answer arriving late. */
  confirmChecked(key: string): void {
    const pending = this.data.unknown.get(key);
    if (!pending || pending.phase === "watching") return;
    this.data.unknown.set(key, { ...pending, phase: "watching" });
    this.emit();
  }

  /**
   * A surface now shows these asks from this read: stamps them, and settles unknown outcomes the read can speak for.
   * `workspaceId`: the read listed that workspace only. Call it when the read is applied, not when it arrives: one
   * that was replaced by a newer read updates no copy.
   */
  applied(source: { serverId: string; workspaceId?: string }, asks: readonly Ask[], { read, startedAt }: ReadStart): void {
    const { serverId, workspaceId } = source;
    const { unknown } = this.data;
    const byKey = new Map(asks.map((ask) => [answerKey(serverId, ask), ask]));
    let changed = false;
    for (const ask of asks) {
      const was = this.confirming(serverId, ask);
      // An unchanged ask keeps its object, and stays as fresh as the newest read that found it like this.
      stampRead(ask, Math.max(read, readOf(ask)));
      if (was && !this.confirming(serverId, ask)) changed = true;
    }
    const events: SettledEvent[] = [];
    let outdated = false;
    for (const [key, pending] of unknown) {
      // Only a read that started after the failure, and after the grace, may settle it.
      if (pending.serverId !== serverId || read <= pending.afterRead || startedAt < pending.settleAfter) continue;
      const after = byKey.get(key);
      // Another workspace's list doesn't show this ask either way.
      if (!after && workspaceId !== undefined && workspaceId !== pending.workspaceId) continue;
      const settlement = settle(pending, after);
      const phase = settlement === "no_sign" || settlement === "changed" ? settlement : undefined;
      // A list of every workspace leaves out archived and background ones, whose panels may still show the ask open:
      // say it's gone, but keep it locked there.
      const gone = settlement === "closed" && workspaceId === undefined;
      if (phase || gone) {
        if (gone && !pending.gone) events.push({ key, verb: pending.verb, askId: pending.askId, serverId, settlement });
        // Neither proves anything; a confirmed one stays watched, an unconfirmed one says why it is still locked.
        const locked = pending.phase === "watching" ? "watching" : gone || pending.phase === "changed" ? "changed" : phase!;
        if (locked === pending.phase && (!gone || pending.gone)) continue;
        unknown.set(key, { ...pending, phase: locked, gone: gone || pending.gone });
      } else {
        unknown.delete(key);
        // The text went out with an answer that landed: don't leave it to be sent twice. A draft that changed since
        // (more typed, or a dictation added) stays.
        if (settlement === "reached" && pending.note && trimmedNote(readDraft(pending.workspaceId, pending.askId, serverId)) === pending.note)
          writeDraft(pending.workspaceId, pending.askId, "", serverId);
        events.push({ key, verb: pending.verb, askId: pending.askId, serverId, settlement });
      }
      // Whatever this read said, a copy older than it doesn't show it.
      this.outdate(key, read - 1);
      outdated = changed = true;
    }
    if (changed) this.emit();
    for (const event of events) notify(this.data.settledListeners, event);
    if (outdated) this.announceOutdated(serverId);
  }

  private outdate(key: string, read: number): void {
    this.data.outdated.set(key, Math.max(read, this.data.outdated.get(key) ?? 0));
  }

  private announceOutdated(serverId: string): void {
    notify(this.data.outdatedListeners, serverId);
  }

  private emit(): void {
    this.data.version++;
    notify(this.data.listeners);
  }
}

/** This app's answers, shared with the plugin's copies for other hosts and kept when one of them is replaced. */
export const answers = new Answers(appShared("answers.v1", newAnswersData));
