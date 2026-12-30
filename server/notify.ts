import { awaitsYou, type Ask } from "../shared/asks";
import { firstParagraph } from "../shared/spoken";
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
  send(notification: AskNotification): Promise<unknown>;
}

/** Tells the human about asks that started waiting on them; the host picks the device. */
export class AskNotifier {
  private readonly waiting = new Map<string, { asks: Map<string, Pick<Ask, "workspaceId" | "id">>; timer: ReturnType<typeof setTimeout> }>();

  constructor(
    private readonly current: (workspaceId: string, id: string) => Ask | undefined,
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
    const asks = [...batch.asks.values()].flatMap(({ workspaceId, id }) => this.current(workspaceId, id) ?? []).filter(awaitsYou);
    const [first] = asks;
    if (!first) return;
    // An agent's asks share its workspace. A child's show in its lead's, which is the one the human knows.
    const own = await this.host.workspace(first.workspaceId);
    const lead = first.parentWorkspaceId ? await this.host.workspace(first.parentWorkspaceId) : null;
    // The sidebar count leaves snoozed workspaces out too.
    if ([own, lead].some((workspace) => workspace && isSnoozed(workspace))) return;
    await this.host.send({ ...describeAsks(asks, (lead ?? own)?.name), open: { agentId } });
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
