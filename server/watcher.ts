import { OPEN_STATUSES, prUrlOf, workspacesOf, type Ask, type PrState } from "../shared/asks";
import { RateLimited } from "./gh";
import { changesNewlyRequested, describePrChange, PrReadsPaused, PrReadsUnavailable, watchedAsks, type FetchPrs } from "./github";
import type { AsksService } from "./service";
import type { AskPatch, AskStore } from "./store";
import { CLOSE_GRACE_MS, CLOSE_IDLE_MS, type AgentWatches } from "./watches";

export interface OwnWatches {
  watches: AgentWatches;
  /** The agent is between turns, so the host can deliver what it queued. */
  isIdle: (agentId: string) => Promise<boolean>;
  now?: () => number;
}

/** Keeps each open PR ask's `pr` snapshot fresh and tells subscribed owners what changed. */
export class PrWatcher {
  private running: Promise<void> = Promise.resolve();
  /** The host pause last logged, so a pause is logged once however many passes hit it. */
  private loggedPause: number | undefined | null = null;
  /** Per ask with a held close: since when its owner's watch is gone, and since when its owner is also idle. */
  private readonly closeWaits = new Map<string, { gone: number; idle?: number }>();

  constructor(
    private readonly store: AskStore,
    private readonly service: AsksService,
    private readonly fetchPrs: FetchPrs,
    /** False when the human wants requested changes held as an ask rather than sent to the agent. */
    private readonly actOnReviewChanges: () => Promise<boolean> = async () => true,
    /** Ids of the workspaces that are not archived; null while the daemon can't be asked. */
    private readonly liveWorkspaces: () => Promise<ReadonlySet<string> | null> = async () => null,
    /** After a full pass: the PRs still watched, so the feed stops following the rest. */
    private readonly retain: (urls: string[]) => Promise<void> = async () => undefined,
    /** Without it, no owner counts as watching its PR. */
    private readonly own?: OwnWatches,
  ) {}

  refresh(only?: Pick<Ask, "workspaceId" | "id">): Promise<void> {
    this.running = this.running.then(() => this.refreshNow(only)).catch((error) => {
      console.error("[asks] PR refresh failed", error);
    });
    return this.running;
  }

  /** Drops each held close its owner's watch reported, and sends those it can no longer report. */
  settle(): Promise<void> {
    this.running = this.running.then(() => this.settleNow()).catch((error) => {
      console.error("[asks] settling PR closes failed", error);
    });
    return this.running;
  }

  private async settleNow(): Promise<void> {
    if (!this.own) return;
    for (const ask of this.store.list()) {
      if (ask.pendingClose) await this.settleClose(ask, ask.pendingClose, this.own);
    }
  }

  private async settleClose(ask: Ask, pending: NonNullable<Ask["pendingClose"]>, own: OwnWatches): Promise<void> {
    const waitKey = waitKeyOf(ask);
    const now = own.now?.() ?? Date.now();
    const finish = async (tell: boolean) => {
      this.closeWaits.delete(waitKey);
      await this.store.update(ask.workspaceId, ask.id, { pendingClose: undefined }, { touch: false });
      if (tell) this.service.notify(ask, `[asks] ${ask.id} (${ask.title}) ${pending.change}.`, { automated: true });
    };
    const { pr } = ask;
    if (!tellsOwner(ask) || !pr || pr.state === "OPEN" || prUrlOf(ask) !== pr.url) return finish(false);
    // A chat that can't be read proves nothing, so the alert goes out: a repeated alert beats a lost one.
    const reported = await own.watches.reportedClose(ask.ownerAgentId, pr, pending.openAt).catch(() => false);
    if (reported) return finish(false);
    // A live watch has yet to see the close, and reports it when it does.
    if (await own.watches.isActive(ask.ownerAgentId, pr.url)) return void this.closeWaits.delete(waitKey);
    const wait = this.closeWaits.get(waitKey) ?? { gone: now };
    this.closeWaits.set(waitKey, wait);
    // The report waits for the agent's turn to end.
    if (!(await own.isIdle(ask.ownerAgentId))) return void delete wait.idle;
    wait.idle ??= now;
    if (now - wait.gone >= CLOSE_GRACE_MS && now - wait.idle >= CLOSE_IDLE_MS) await finish(true);
  }

  private async refreshNow(only?: Pick<Ask, "workspaceId" | "id">): Promise<void> {
    const watched = watchedAsks(this.store.list(only?.workspaceId)).filter((ask) => !only || ask.id === only.id);
    if (!watched.length) {
      if (!only) await this.retain([]);
      return;
    }
    // An archived workspace's asks are out of the human's queue, so their PRs would only spend the GitHub quota.
    // A restored workspace is followed again on the next pass. A single ask comes from a tool call, made in a visible
    // workspace. When the daemon can't list workspaces, the pass polls them all rather than none.
    const live = only
      ? null
      : await this.liveWorkspaces().catch((error) => {
          console.error("[asks] could not list workspaces; polling all PR asks", error);
          return null;
        });
    const asks = live ? watched.filter((ask) => workspacesOf(ask).some((id) => live.has(id))) : watched;
    if (!only) await this.retain([...new Set(asks.map((ask) => prUrlOf(ask)!))]);
    const owners = new Set(asks.filter(tellsOwner).map((ask) => ask.ownerAgentId));
    this.own?.watches.follow(owners);
    if (!only) this.own?.watches.retain(owners);
    if (!asks.length) return;
    const actOnReviews = await this.actOnReviewChanges();
    // Several asks often link one PR; each pass reads every PR once, in one host read.
    const urls = [...new Set(asks.map((ask) => prUrlOf(ask)!))];
    const snapshots = new Map<string, PrState>();
    for (const ask of asks) {
      if (ask.pr && ask.pr.url === prUrlOf(ask) && !snapshots.has(ask.pr.url)) snapshots.set(ask.pr.url, ask.pr);
    }
    let fetched: Map<string, PrState | Error>;
    try {
      fetched = await this.fetchPrs(urls, snapshots);
    } catch (error) {
      // The whole pass failed the same way; the next one after the reset picks it up.
      if (error instanceof RateLimited || error instanceof PrReadsUnavailable) return;
      if (error instanceof PrReadsPaused) {
        if (this.loggedPause !== error.retryAt) console.error(`[asks] ${error.message}; keeping the last PR snapshots`);
        this.loggedPause = error.retryAt;
        return;
      }
      console.error("[asks] PR refresh failed", error instanceof Error ? error.message : error);
      return;
    }
    for (const [url, result] of fetched) {
      if (result instanceof Error) console.error(`[asks] PR read failed for ${url}`, result.message);
    }
    for (const ask of asks) {
      const url = prUrlOf(ask)!;
      const result = fetched.get(url);
      if (!result || result instanceof Error) continue;
      let pr = result;
      // Held whenever changes are requested, not only on the change into it: the setting may have been turned off
      // afterwards, and agents told to wait for the Address ask must get one.
      const holdReview = !actOnReviews && pr.reviewDecision === "CHANGES_REQUESTED";
      // A relinked ask's snapshot belongs to its old PR: comparing would report e.g. a merged PR as reopened.
      const previous = ask.pr?.url === pr.url ? ask.pr : undefined;
      // A failed deployments lookup keeps the last known ones rather than blanking them until the next poll.
      if (!pr.deployments && previous?.deployments) pr = { ...pr, deployments: previous.deployments };
      const changed = previous && tellsOwner(ask) && describePrChange(previous, pr) !== null;
      const watching = changed && this.own ? await this.own.watches.isActive(ask.ownerAgentId, url) : false;
      const current = this.store.get(ask.workspaceId, ask.id);
      if (!current) continue;
      const watchedPr = watching || this.own?.watches.wasActive(current.ownerAgentId, url) ? url : current.watchedPr;
      // The host ends a watch when its PR closes and sends what it saw up to 30 seconds later, or when the agent's turn
      // ends, so a watch that is gone may still have this change on its way.
      const closed = previous?.state === "OPEN" && pr.state !== "OPEN";
      const held = closed && watchedPr === url;
      const review = !holdReview;
      const change = previous ? describePrChange(previous, pr, { review, only: watching || held ? "unwatched" : undefined }) : null;
      const heldChange = held && previous ? describePrChange(previous, pr, { review, only: "watched" }) : null;
      const patch: AskPatch = { pr };
      if (watchedPr !== current.watchedPr) patch.watchedPr = watchedPr;
      if (pr.state === "OPEN" && current.pendingClose) patch.pendingClose = undefined;
      // What the owner said it waits on ("CI on #12") may be what just changed. Kept, it would keep turning off the stuck
      // reminder (`waitsOnNamedParty`) after a reply that hands the PR to the human in chat alone.
      if (current.waitingOn && previous && describePrChange(previous, pr) !== null) patch.waitingOn = undefined;
      // Stored with the snapshot: a restart in between would otherwise lose the change.
      if (heldChange && previous && tellsOwner(current)) patch.pendingClose = { change: heldChange, openAt: previous.fetchedAt };
      // Each close waits on its own.
      if ("pendingClose" in patch) this.closeWaits.delete(waitKeyOf(current));
      await this.store.update(ask.workspaceId, ask.id, patch, { touch: false });
      // The human may have closed the ask while the PR was read.
      if (!tellsOwner(current)) continue;
      if (change) this.service.notify(current, `[asks] ${current.id} (${current.title}) ${change}.`, { automated: true });
      if (holdReview) await this.service.raiseReview(current, pr, { newRound: previous !== undefined && changesNewlyRequested(previous, pr) });
    }
  }
}

const waitKeyOf = (ask: Pick<Ask, "workspaceId" | "id">) => `${ask.workspaceId} ${ask.id}`;

/** The ask's owner is told when its PR changes. */
function tellsOwner(ask: Ask): boolean {
  return Boolean(ask.subscribe) && !ask.orphaned && OPEN_STATUSES.includes(ask.status);
}
