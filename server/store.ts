import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { awaitsYou, type Action, type Ask } from "../shared/asks";

interface WorkspaceFile {
  nextId: number;
  asks: Ask[];
}

export type NewAsk = Pick<Ask, "workspaceId" | "parentWorkspaceId" | "ownerAgentId" | "kind" | "title" | "body" | "links" | "subscribe" | "heldReview" | "lastCall"> & {
  actions: Omit<Action, "id">[];
};

export type AskPatch = Partial<
  Pick<Ask, "title" | "body" | "links" | "status" | "outcome" | "orphaned" | "ownerAgentId" | "subscribe" | "pr" | "watchedPr" | "pendingClose" | "discussionAgentId" | "discussionWorkspaceId" | "remindedAt" | "remindAnsweredAt" | "ignoredReminders" | "lastCall" | "waitingOn" | "undo" | "putOffAt" | "notificationId">
> & {
  actions?: Omit<Action, "id">[];
};

/** One JSON file per workspace. Single writer (the plugin process), so a per-file promise chain is enough. */
export class AskStore {
  private readonly dir: string;
  private readonly cache = new Map<string, WorkspaceFile>();
  private readonly locks = new Map<string, Promise<unknown>>();
  /** Every workspace with a file. Read from disk once: this process is the only writer, and lists run on every poll. */
  private known: Set<string> | null = null;
  private readonly changeListeners = new Set<(workspaceId: string) => void>();
  private readonly waitingListeners = new Set<(ask: Ask) => void>();

  constructor(root: string, private readonly now: () => Date = () => new Date()) {
    this.dir = join(root, "workspaces");
    mkdirSync(this.dir, { recursive: true });
  }

  list(workspaceId?: string): Ask[] {
    const ids = workspaceId ? [workspaceId] : this.workspaceIds();
    return ids.flatMap((id) => this.read(id).asks);
  }

  get(workspaceId: string, id: string): Ask | undefined {
    return this.read(workspaceId).asks.find((ask) => ask.id === id);
  }

  async create(input: NewAsk): Promise<Ask> {
    const created = await this.mutate(input.workspaceId, (file) => {
      const at = this.now().toISOString();
      const ask: Ask = {
        ...input,
        id: `A${file.nextId++}`,
        actions: withIds(input.actions),
        status: "open",
        createdAt: at,
        updatedAt: at,
      };
      file.asks.push(ask);
      return ask;
    });
    this.announce(created);
    return created;
  }

  /** The id the workspace numbered last (A3 when the next is A4), or null before its first ask. */
  lastId(workspaceId: string): string | null {
    const next = this.read(workspaceId).nextId;
    return next > 1 ? `A${next - 1}` : null;
  }

  /** Numbers the workspace's next asks after `id` (e.g. A31 after A30), so they can't be mistaken for that ask. */
  reserveAfter(workspaceId: string, id: string): Promise<void> {
    const number = Number(id.replace(/^A/, ""));
    return this.mutate(workspaceId, (file) => {
      if (Number.isInteger(number)) file.nextId = Math.max(file.nextId, number + 1);
    });
  }

  /**
   * `touch: false` for bookkeeping (a PR snapshot) that should not count as the ask changing. `waitingOn` and `takenAt`
   * describe an ask in progress, so every way out of in progress clears them, and every way in stamps `takenAt`.
   * A change that counts (`touch`) ends the chance to undo the human's last act, unless it records that act.
   * `byHuman`: the human reopened the ask, so `onWaiting` stays silent.
   */
  async update(workspaceId: string, id: string, patch: AskPatch, { touch = true, byHuman = false } = {}): Promise<Ask> {
    let reopened = false;
    const updated = await this.mutate(workspaceId, (file) => {
      const index = file.asks.findIndex((ask) => ask.id === id);
      if (index < 0) throw new Error(`No ask ${id} in this workspace`);
      const current = file.asks[index]!;
      // One reading of the clock, so an ask taken in this update has takenAt equal to updatedAt.
      const now = this.now().toISOString();
      const next: Ask = {
        ...current,
        ...patch,
        actions: patch.actions ? withIds(patch.actions) : current.actions,
        updatedAt: touch ? now : current.updatedAt,
      };
      if (touch && !patch.undo) delete next.undo;
      // A change answers every reminder: the count of ignored ones starts over.
      if (touch) {
        delete next.remindAnsweredAt;
        delete next.ignoredReminders;
      }
      if (next.status !== "in_progress") {
        delete next.waitingOn;
        delete next.takenAt;
      } else if (current.status !== "in_progress") next.takenAt = now;
      reopened = !awaitsYou(current) && awaitsYou(next);
      file.asks[index] = next;
      return next;
    });
    if (reopened && !byHuman) this.announce(updated);
    return updated;
  }

  /** Puts back what the human's last act changed, as `undo.prev` recorded it, and forgets the act. */
  restore(workspaceId: string, id: string): Promise<Ask> {
    return this.mutate(workspaceId, (file) => {
      const index = file.asks.findIndex((ask) => ask.id === id);
      const current = file.asks[index];
      if (!current?.undo) throw new Error(`No ask ${id} to undo in this workspace`);
      const { undo, outcome, remindedAt, remindAnsweredAt, waitingOn, takenAt, ...rest } = current;
      const next: Ask = { ...rest, ...undo.prev };
      file.asks[index] = next;
      return next;
    });
  }

  /** Calls `listener` with the workspace after every write to it lands, so clients can re-read at once. */
  onChange(listener: (workspaceId: string) => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  /** Calls `listener` with each ask that starts waiting on the human, except when the human put it back themselves. */
  onWaiting(listener: (ask: Ask) => void): () => void {
    this.waitingListeners.add(listener);
    return () => {
      this.waitingListeners.delete(listener);
    };
  }

  private announce(ask: Ask): void {
    for (const listener of this.waitingListeners) listener(ask);
  }

  private workspaceIds(): string[] {
    this.known ??= new Set(
      readdirSync(this.dir)
        .filter((name) => name.endsWith(".json"))
        .map((name) => decodeURIComponent(name.slice(0, -".json".length))),
    );
    return [...this.known];
  }

  private path(workspaceId: string): string {
    return join(this.dir, `${encodeURIComponent(workspaceId)}.json`);
  }

  private read(workspaceId: string): WorkspaceFile {
    const cached = this.cache.get(workspaceId);
    if (cached) return cached;
    const path = this.path(workspaceId);
    const file: WorkspaceFile = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : { nextId: 1, asks: [] };
    this.cache.set(workspaceId, file);
    return file;
  }

  private mutate<T>(workspaceId: string, change: (file: WorkspaceFile) => T): Promise<T> {
    const run = async () => {
      const draft: WorkspaceFile = structuredClone(this.read(workspaceId));
      const result = change(draft);
      const path = this.path(workspaceId);
      writeFileSync(`${path}.tmp`, JSON.stringify(draft, null, 2));
      renameSync(`${path}.tmp`, path);
      this.cache.set(workspaceId, draft);
      this.known?.add(workspaceId);
      for (const listener of this.changeListeners) listener(workspaceId);
      return result;
    };
    const next = (this.locks.get(workspaceId) ?? Promise.resolve()).then(run, run);
    this.locks.set(workspaceId, next.catch(() => undefined));
    return next;
  }
}

function withIds(actions: Omit<Action, "id">[]): Action[] {
  return actions.map((action, index) => ({ ...action, id: `a${index + 1}` }));
}
