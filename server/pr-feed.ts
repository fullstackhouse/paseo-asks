import type { PaseoApi } from "@getpaseo/client";
import type { Deployment, PrState } from "../shared/asks";
import { deploymentKey, summarizeDeployments, type DescribeDeployments } from "./deployments";
import { PrReadFailed, PrReadsPaused, PrReadsUnavailable, prStateOf, type FetchPrs } from "./github";
import type { HostChangeRequestRead, HostDeployment, HostSubscription } from "./host-sdk";

/** How long a PR whose description read failed waits before it is read again. */
const DESCRIBE_RETRY_MS = 10 * 60_000;

interface Entry {
  subscription: Promise<HostSubscription | null>;
  read: HostChangeRequestRead | null;
}

/**
 * The host's deployments in the shape `summarizeDeployments` reads (it was written for GitHub's GraphQL nodes).
 * `descriptions` fills in what a host without `description` leaves out, by `deploymentKey`.
 */
export function deploymentsOf(deployments: readonly HostDeployment[], descriptions?: ReadonlyMap<string, string | null>): Deployment[] {
  return summarizeDeployments(
    deployments.map((deployment) => ({
      environment: deployment.environment,
      description: "description" in deployment ? deployment.description : descriptions?.get(deploymentKey(deployment)),
      createdAt: deployment.createdAt,
      latestStatus: { state: deployment.state, logUrl: deployment.logUrl ?? null },
      statuses: { nodes: deployment.url ? [{ environmentUrl: deployment.url }] : [] },
    })),
  );
}

/** Each undescribed link that had a description on the last snapshot, under the same URL, takes that label back. */
function keepLabels(deployments: Deployment[], before: readonly Deployment[] | undefined): Deployment[] {
  const labels = new Map((before ?? []).filter((entry) => entry.described && entry.url).map((entry) => [entry.url!, entry.label] as const));
  return deployments.map((entry) => {
    const label = !entry.described && entry.url ? labels.get(entry.url) : undefined;
    return label ? { ...entry, label, described: true } : entry;
  });
}

/**
 * PR state for PR asks from the host's PR service (`paseo.changeRequests.subscribe`, fullstackhouse/paseo#285): one
 * subscription per watched PR, with its deployments. The host reads each PR once for every subscriber in the daemon, at
 * the pace it needs, and pushes changes; `onChange` tells the watcher which PRs changed so it compares and notifies at
 * once. Nothing here polls GitHub.
 */
export class PrFeed {
  private readonly entries = new Map<string, Entry>();
  /** Per PR, each deployment's description by `deploymentKey`, for hosts whose PR service doesn't send them. */
  private readonly descriptions = new Map<string, Map<string, string | null>>();
  /** Per PR, when its last description read failed; it isn't read again for `DESCRIBE_RETRY_MS`. */
  private readonly describeFailedAt = new Map<string, number>();
  private warned = false;

  constructor(
    private readonly paseo: () => PaseoApi | null,
    private readonly onChange: (urls: string[]) => void = () => undefined,
    /** Reads the PR's deployment descriptions from GitHub (`ghDeploymentDescriptions`). */
    private readonly describe?: DescribeDeployments,
    private readonly now: () => number = Date.now,
  ) {}

  /** Each URL's PR state, following any not followed yet. `previous` keeps deployments a read without them lacks. */
  readonly fetch: FetchPrs = async (urls, previous) => {
    const subscribe = this.subscriber();
    if (!subscribe) throw new PrReadsUnavailable("Host lacks changeRequests.subscribe");
    await Promise.all(urls.map((url) => this.follow(url, subscribe)));
    const reads = urls.map((url) => this.entries.get(url)?.read ?? null);
    const paused = reads.find((read) => read && !read.ok && read.reason === "paused");
    if (paused && !paused.ok) throw new PrReadsPaused(paused.retryAt);
    const descriptions = await Promise.all(urls.map((url, index) => this.describedBy(url, reads[index])));
    const results = new Map<string, PrState | Error>();
    urls.forEach((url, index) => {
      const read = reads[index];
      if (!read) return void results.set(url, new PrReadFailed("the host returned no result"));
      if (!read.ok) return void results.set(url, new PrReadFailed(read.error));
      const state: PrState = { ...prStateOf(read), headSha: read.headSha };
      const before = previous.get(url);
      if (read.deployments) {
        const described = descriptions[index];
        const deployments = deploymentsOf(read.deployments, described ?? this.descriptions.get(url));
        // While descriptions can't be read, a link keeps the label it had, so labels don't flip to hosts and back.
        return void results.set(url, { ...state, deployments: described === null ? keepLabels(deployments, before?.deployments) : deployments, deploymentsAt: state.fetchedAt });
      }
      // No deployments in this read (a host that doesn't send them): the last ones stand while the head commit does.
      const kept = before?.headSha === read.headSha ? before : undefined;
      results.set(url, kept?.deployments ? { ...state, deployments: kept.deployments, deploymentsAt: kept.deploymentsAt } : state);
    });
    return results;
  };

  /** Unsubscribes PRs no open ask watches any more. */
  async retain(urls: Iterable<string>): Promise<void> {
    const keep = new Set(urls);
    const done: Promise<unknown>[] = [];
    for (const [url, entry] of this.entries) {
      if (keep.has(url)) continue;
      this.entries.delete(url);
      this.descriptions.delete(url);
      this.describeFailedAt.delete(url);
      done.push(entry.subscription.then((subscription) => subscription?.unsubscribe()).catch(() => undefined));
    }
    await Promise.all(done);
  }

  async close(): Promise<void> {
    await this.retain([]);
  }

  /**
   * The PR's deployment descriptions, read again from GitHub only when a deployment it hasn't seen shows up.
   * COMPAT(deploymentDescriptions): the host's PR service sends no description (fullstackhouse/paseo `fsh`, 2026-12);
   * a host that sends them needs no read.
   */
  private async describedBy(url: string, read: HostChangeRequestRead | null): Promise<Map<string, string | null> | undefined | null> {
    if (!read?.ok) return undefined;
    const deployments = read.deployments ?? [];
    if (!this.describe || !deployments.length || deployments.some((deployment) => "description" in deployment)) return undefined;
    const cached = this.descriptions.get(url);
    if (cached && deployments.every((deployment) => cached.has(deploymentKey(deployment)))) return cached;
    // A read that keeps failing (no access, an outage) costs one call per retry period, not one per pass.
    const failedAt = this.describeFailedAt.get(url);
    if (failedAt !== undefined && this.now() - failedAt < DESCRIBE_RETRY_MS) return null;
    try {
      const known = await this.describe(url, read.headSha);
      // GitHub returns the head's newest 20, as the host reads them: one it didn't return stays undescribed rather than
      // asked for on every pass.
      for (const deployment of deployments) if (!known.has(deploymentKey(deployment))) known.set(deploymentKey(deployment), null);
      this.descriptions.set(url, known);
      this.describeFailedAt.delete(url);
      return known;
    } catch (error) {
      this.describeFailedAt.set(url, this.now());
      console.error(`[asks] deployment descriptions of ${url}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  private async follow(url: string, subscribe: Subscribe): Promise<void> {
    const existing = this.entries.get(url);
    if (existing) return void (await existing.subscription);
    const entry: Entry = { subscription: Promise.resolve(null), read: null };
    entry.subscription = subscribe({ urls: [url], priority: "background", include: ["deployments"] }, (update) => {
      const read = update.results.find((result) => result.url === url) ?? update.results[0];
      if (!read) return;
      entry.read = read;
      this.onChange([url]);
    }).then(
      (subscription) => {
        entry.read = subscription.initial.results[0] ?? null;
        return subscription;
      },
      (error: unknown) => {
        // Not kept: the next pass subscribes again.
        if (this.entries.get(url) === entry) this.entries.delete(url);
        console.error(`[asks] following ${url}: ${error instanceof Error ? error.message : String(error)}`);
        return null;
      },
    );
    this.entries.set(url, entry);
    await entry.subscription;
  }

  private subscriber(): Subscribe | null {
    const api = this.paseo();
    const changeRequests = api?.changeRequests;
    // COMPAT(changeRequestSubscriptions): hosts before fullstackhouse/paseo#285 have no subscribe.
    if (changeRequests?.subscribe) return changeRequests.subscribe.bind(changeRequests);
    if (api && !this.warned) {
      this.warned = true;
      console.error("[asks] this Paseo can't follow pull requests for plugins; update it for live PR status on asks");
    }
    return null;
  }
}

type Subscribe = NonNullable<NonNullable<PaseoApi["changeRequests"]>["subscribe"]>;
