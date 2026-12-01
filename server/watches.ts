import type { PaseoApi } from "@getpaseo/client";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { PrState } from "../shared/asks";

/**
 * How long after its watch ended a close may still reach the agent: the host collects a watch's changes for 30 seconds,
 * then queues them for up to 10 more. After that only a running turn holds them back.
 */
export const CLOSE_GRACE_MS = 60_000;
/** How long the agent must have been idle: the host delivers its queue within seconds of a turn's end. */
export const CLOSE_IDLE_MS = 15_000;

// The host lists a `subscribe_change_request` watch as background work under this id (`daemonItemId` in fullstackhouse/paseo).
const WATCH_ID = "daemon:change-request-watch:";
const PAGE_SIZE = 50;

const key = (agentId: string, url: string) => `${agentId} ${url.toLowerCase()}`;

interface TimelineEntry {
  timestamp: string;
  item: AgentTimelineItem;
}

/**
 * The PRs agents watch themselves with the host's `subscribe_change_request`, which reports some of the changes asks
 * reports. Whenever the host can't say, the answer is no: a repeated alert beats a lost one.
 */
export class AgentWatches {
  private readonly following = new Map<string, () => void>();
  private readonly known = new Set<string>();

  constructor(private readonly paseo: () => PaseoApi | null) {}

  /** Follows these agents' watches live, so one that starts and ends between two passes is not missed. */
  follow(agentIds: Iterable<string>): void {
    for (const agentId of agentIds) {
      if (this.following.has(agentId)) continue;
      const work = this.paseo()?.agents.ref(agentId).backgroundWork;
      if (!work?.subscribe) continue;
      this.following.set(agentId, () => undefined);
      const stop = work.subscribe((items) => this.note(agentId, items), {
        // Failing to read the current list keeps the subscription; `isActive` reads the list again when it matters.
        onError: () => undefined,
      });
      this.following.set(agentId, stop);
    }
  }

  /** Stops following every other agent. */
  retain(agentIds: ReadonlySet<string>): void {
    for (const [agentId, stop] of this.following) {
      if (agentIds.has(agentId)) continue;
      this.following.delete(agentId);
      stop();
    }
  }

  /** Whether the agent watches the PR right now. */
  async isActive(agentId: string, url: string): Promise<boolean> {
    try {
      const items = (await this.paseo()?.agents.ref(agentId).backgroundWork?.list()) ?? [];
      this.note(agentId, items);
      return items.some(({ id }) => id.toLowerCase() === (WATCH_ID + url).toLowerCase());
    } catch {
      // An agent that never had background work has no list to read.
      return false;
    }
  }

  /** Whether the agent was seen watching the PR since the plugin started. */
  wasActive(agentId: string, url: string): boolean {
    return this.known.has(key(agentId, url));
  }

  /**
   * Whether the agent's chat holds its watch's report that the PR was merged or closed, from `since` on. Nothing else
   * proves it arrived: a watch also ends when the agent unsubscribes, which withdraws a report not sent yet.
   */
  async reportedClose(agentId: string, pr: Pick<PrState, "url" | "state">, since: string): Promise<boolean> {
    const timeline = this.paseo()?.agents.ref(agentId).timeline;
    if (!timeline) return false;
    const from = Date.parse(since);
    let page = await timeline.refetch({ direction: "tail", limit: PAGE_SIZE });
    for (;;) {
      const entries: readonly TimelineEntry[] = page.entries;
      const recent = entries.filter(({ timestamp }) => Date.parse(timestamp) >= from);
      if (recent.some(({ item }) => reportsClose(item, pr))) return true;
      if (recent.length < entries.length || !page.hasOlder || !page.startCursor) return false;
      page = await timeline.refetch({ direction: "before", cursor: page.startCursor, limit: PAGE_SIZE });
    }
  }

  private note(agentId: string, items: readonly { id?: string }[]): void {
    for (const { id } of items) {
      if (id?.startsWith(WATCH_ID)) this.known.add(key(agentId, id.slice(WATCH_ID.length)));
    }
  }
}

/** Mirrors the update `change-request-watches` sends in fullstackhouse/paseo: the PR on the first line, then its changes. */
function reportsClose(item: AgentTimelineItem, pr: Pick<PrState, "url" | "state">): boolean {
  if (item.type !== "tool_call" || item.name !== "change_request_update" || item.detail.type !== "plain_text") return false;
  const [head, ...changes] = (item.detail.text ?? "").split("\n");
  return (
    head?.toLowerCase() === `paseo change request update for ${pr.url}`.toLowerCase() &&
    changes.includes(`Change request ${pr.state === "MERGED" ? "merged" : "closed"}.`)
  );
}
