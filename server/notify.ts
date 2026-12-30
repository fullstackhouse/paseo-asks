import { awaitsYou, type Ask } from "../shared/asks";
import { firstParagraph } from "../shared/spoken";
import type { AskStore } from "./store";
import { isSnoozed, type SnoozableWorkspace } from "../shared/snooze";

/**
 * An agent's asks are told together once it has raised no more for this long: it writes them one after another, and
 * a phone should ring once for the batch.
 */
export const NOTIFY_DELAY_MS = 15_000;

export interface AskNotification {
  title: string;
  body: string;
  /** The chat shows the ask with its buttons, and the host stays silent while you are looking at that chat. */
  open: { agentId: string };
}

export interface NotifyHost {
  /** False until a hook or RPC hands over a daemon session (e.g. right after a reload). */
  ready(): boolean;
  workspace(id: string): Promise<(SnoozableWorkspace & { readonly name: string }) | null>;
  /** The sent notification's id, or null when the host raised none. */
  send(notification: AskNotification): Promise<string | null>;
  /** Takes a notification off the human's phones. */
  withdraw(notificationId: string): void;
}

/**
 * Tells the human about asks that started waiting on them, and takes a notification back once none of its asks do.
 * The host picks the device.
 */
export class AskNotifier {
  private readonly waiting = new Map<string, { asks: Map<string, Pick<Ask, "workspaceId" | "id">>; timer: ReturnType<typeof setTimeout> }>();
  /** Withdrawn, but still named on asks being written; an answer is several writes, each of which calls `settle`. */
  private readonly withdrawing = new Set<string>();

  constructor(
    private readonly store: Pick<AskStore, "get" | "list" | "update">,
    private readonly host: NotifyHost,
  ) {}

  add(ask: Pick<Ask, "workspaceId" | "id" | "ownerAgentId">): void {
    const batch = this.waiting.get(ask.ownerAgentId);
    if (batch) clearTimeout(batch.timer);
    const asks = batch?.asks ?? new Map();
    asks.set(`${ask.workspaceId}/${ask.id}`, { workspaceId: ask.workspaceId, id: ask.id });
    this.waiting.set(ask.ownerAgentId, { asks, timer: this.schedule(ask.ownerAgentId) });
  }

  stop(): void {
    for (const { timer } of this.waiting.values()) clearTimeout(timer);
    this.waiting.clear();
  }

  private schedule(agentId: string): ReturnType<typeof setTimeout> {
    return setTimeout(() => {
      this.flush(agentId).catch((error) => console.error(`[asks] could not notify about asks of agent ${agentId}`, error));
    }, NOTIFY_DELAY_MS);
  }

  private async flush(agentId: string): Promise<void> {
    const batch = this.waiting.get(agentId);
    if (!batch) return;
    if (!this.host.ready()) {
      batch.timer = this.schedule(agentId);
      return;
    }
    this.waiting.delete(agentId);
    // Read now, not when added: some may be answered already, and the agent may have reworded others.
    const asks = [...batch.asks.values()].flatMap(({ workspaceId, id }) => this.store.get(workspaceId, id) ?? []).filter(awaitsYou);
    const [first] = asks;
    if (!first) return;
    // An agent's asks share its workspace. A child's show in its lead's, which is the one the human knows.
    const own = await this.host.workspace(first.workspaceId);
    const lead = first.parentWorkspaceId ? await this.host.workspace(first.parentWorkspaceId) : null;
    // The sidebar count leaves snoozed workspaces out too.
    if ([own, lead].some((workspace) => workspace && isSnoozed(workspace))) return;
    const notificationId = await this.host.send({ ...describeAsks(asks, (lead ?? own)?.name), open: { agentId } });
    if (!notificationId) return;
    // On the ask, so an answer after a plugin restart still finds it. The human may have answered during the send:
    // each write is a change, so `settle` runs again with the id in place.
    for (const ask of asks) await this.store.update(ask.workspaceId, ask.id, { notificationId }, { touch: false });
  }

  /** After a change in a workspace: withdraws the notifications whose asks are all answered or closed. */
  async settle(workspaceId: string): Promise<void> {
    const asks = this.store.list(workspaceId);
    const ids = new Set(asks.flatMap((ask) => (ask.notificationId && !awaitsYou(ask) ? [ask.notificationId] : [])));
    for (const notificationId of ids) {
      const told = asks.filter((ask) => ask.notificationId === notificationId);
      if (this.withdrawing.has(notificationId) || told.some(awaitsYou)) continue;
      this.withdrawing.add(notificationId);
      try {
        this.host.withdraw(notificationId);
        for (const ask of told) await this.store.update(workspaceId, ask.id, { notificationId: undefined }, { touch: false });
      } finally {
        this.withdrawing.delete(notificationId);
      }
    }
  }
}

export function describeAsks(asks: readonly Ask[], workspaceName = ""): Pick<AskNotification, "title" | "body"> {
  if (asks.length === 1) {
    const [ask] = asks as [Ask];
    return { title: ask.title, body: [workspaceName, firstParagraph(ask.body ?? "")].filter(Boolean).join(": ") };
  }
  const count = `${asks.length} asks need you`;
  return { title: workspaceName ? `${count}: ${workspaceName}` : count, body: asks.map((ask) => `• ${ask.title}`).join("\n") };
}
