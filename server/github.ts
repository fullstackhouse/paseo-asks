import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { OPEN_STATUSES, prUrlOf, type Ask, type Deployment, type PrState } from "../shared/asks";
import { deployChips, memberLabel } from "../shared/deployments";
import type { HostChangeRequestRead } from "./host-sdk";

// The daemon is often launched from the Dock with a bare PATH, so after PATH look where gh usually lives.
const GH_CANDIDATES = ["/opt/homebrew/bin/gh", "/usr/local/bin/gh", "/usr/bin/gh"];

/** The daemon's own gh first, as the host's PR reads use it, then the usual install locations. */
export function findGh(path = process.env.PATH ?? ""): string | null {
  const onPath = path.split(delimiter).filter(Boolean).map((dir) => join(dir, "gh"));
  return [...onPath, ...GH_CANDIDATES].find((candidate) => existsSync(candidate)) ?? null;
}

/**
 * Each URL's PR state for one pass, read together. `previous` is each URL's last snapshot, so unchanged deployments can be
 * kept. A failure of the whole pass (a host pause, no host) throws; one PR's failure is its Error in the map.
 */
export type FetchPrs = (urls: readonly string[], previous: ReadonlyMap<string, PrState>) => Promise<Map<string, PrState | Error>>;

/** The host reports its own failure for this URL, such as a forge it can't read. */
export class PrReadFailed extends Error {}

/** No PR can be read this pass: no daemon session yet, or a host older than `changeRequests.subscribe`. */
export class PrReadsUnavailable extends Error {}

/**
 * The host holds GitHub reads to stay under the rate limit until `retryAt`. The pause covers every PR, so the pass
 * stops and each ask keeps its last snapshot.
 */
export class PrReadsPaused extends Error {
  constructor(readonly retryAt: number | undefined) {
    super(`Paseo paused GitHub reads${retryAt ? ` until ${new Date(retryAt).toISOString()}` : ""}`);
  }
}

const REVIEW_DECISIONS = { approved: "APPROVED", changes_requested: "CHANGES_REQUESTED", review_required: "REVIEW_REQUIRED" } as const;
const MERGEABLE = { mergeable: "MERGEABLE", conflicting: "CONFLICTING", unknown: "UNKNOWN" } as const;

/** The host's read in the shape asks stores, minus deployments. */
export function prStateOf(read: Extract<HostChangeRequestRead, { ok: true }>, fetchedAt = new Date()): PrState {
  return {
    number: read.number,
    url: read.url,
    state: read.state === "merged" ? "MERGED" : read.state === "closed" ? "CLOSED" : "OPEN",
    isDraft: read.isDraft,
    reviewDecision: read.reviewDecision ? REVIEW_DECISIONS[read.reviewDecision] : null,
    mergeable: MERGEABLE[read.mergeable ?? "unknown"],
    checks: read.checksState,
    ...(read.checks.some((check) => check.state === "failing") ? { failedCheck: true } : {}),
    fetchedAt: fetchedAt.toISOString(),
  };
}

interface PrChange {
  text: string;
  /** The host's own watch (`subscribe_change_request`) reports this change too. */
  watched?: boolean;
}

/**
 * What changed between two snapshots, in words an agent can act on; null when nothing it cares about did. `only` keeps
 * the changes that the host's own watch reports too ("watched"), or the rest ("unwatched").
 */
export function describePrChange(
  before: PrState,
  after: PrState,
  { review = true, only }: { review?: boolean; only?: "watched" | "unwatched" } = {},
): string | null {
  const changes = prChanges(before, after, review).filter(({ watched }) => !only || (only === "watched") === Boolean(watched));
  return changes.length ? `PR #${after.number} ${changes.map(({ text }) => text).join(", ")}` : null;
}

// `watched` mirrors `describeUpdate` in fullstackhouse/paseo's change-request-watches. It reports no reopening, preview
// or review decision. A new review shows up there without its verdict, so no review decision counts as watched: an
// approval would lose its reminder to read the comments, and requested changes the rule for working them. "Review
// required" comes from a push that dismissed an approval, not from a review.
function prChanges(before: PrState, after: PrState, review: boolean): PrChange[] {
  const changes: PrChange[] = [];
  if (before.state !== after.state) {
    if (after.state === "OPEN") changes.push({ text: "reopened" });
    else changes.push({ text: after.state === "MERGED" ? "merged" : "closed without merging", watched: true });
  }
  if (before.checks !== after.checks && after.checks === "passing") changes.push({ text: "checks passing", watched: true });
  // The watch names the checks that failed, so it says nothing when none did.
  if (before.checks !== after.checks && after.checks === "failing") changes.push({ text: "checks failing", watched: after.failedCheck });
  if (before.deployments) changes.push(...readyLinks(before.deployments, after.deployments ?? []).map((text) => ({ text })));
  if (review && before.reviewDecision !== after.reviewDecision && after.reviewDecision) {
    const decision = `review: ${after.reviewDecision.toLowerCase().replace(/_/g, " ")}`;
    // An approval often carries comments; agents told only "approved" offered Merge without reading them.
    const unread = after.reviewDecision === "APPROVED" && after.state === "OPEN";
    // Told only "changes requested", agents settled the reviewer's design and scope calls themselves.
    const requested = after.reviewDecision === "CHANGES_REQUESTED";
    changes.push({
      text: unread
        ? `${decision} (read the review body and comments before offering Merge)`
        : requested
          ? `${decision} (a comment that needs the human's call gets its own decision ask with its impact; fix the rest)`
          : decision,
    });
  }
  return changes;
}

/**
 * A link's identities across snapshots: its URL, and its label when described (one per environment, which may move to a
 * new URL). Both count, so a link whose label changes kind (a snapshot from before descriptions, a failed read) isn't
 * reported as newly ready.
 */
const linkKeys = (entry: Deployment) => [`url:${entry.url ?? ""}`, ...(entry.described ? [`label:${entry.label}`] : [])];

/**
 * The links that became ready, one line per card chip (`deployChips`): "preview ready: <url>" for a preview,
 * "Docs ready: <url>" for a described link, and for a group "Atlas (5) ready" once all of it is, else the members that
 * just became ready ("Atlas ready: Orders, Stock").
 */
function readyLinks(before: readonly Deployment[], after: readonly Deployment[]): string[] {
  const wasReady = new Set(before.filter((entry) => entry.state === "ready").flatMap(linkKeys));
  const newlyReady = (entry: Deployment) => entry.state === "ready" && !linkKeys(entry).some((key) => wasReady.has(key));
  return deployChips(after).flatMap((chip) => {
    if (chip.kind === "link") {
      const { entry } = chip;
      if (!newlyReady(entry)) return [];
      return [entry.described ? `${entry.label} ready: ${entry.url}` : `preview ready: ${entry.url}`];
    }
    const fresh = chip.entries.filter(newlyReady);
    if (!fresh.length) return [];
    if (chip.entries.every((entry) => entry.state === "ready")) return [`${chip.label} (${chip.entries.length}) ready`];
    return [`${chip.label} ready: ${fresh.map(memberLabel).join(", ")}`];
  });
}

export function changesNewlyRequested(before: PrState, after: PrState): boolean {
  return before.reviewDecision !== "CHANGES_REQUESTED" && after.reviewDecision === "CHANGES_REQUESTED";
}

export function watchedAsks(asks: readonly Ask[]): Ask[] {
  return asks.filter((ask) => {
    const url = prUrlOf(ask);
    if (!url || !OPEN_STATUSES.includes(ask.status)) return false;
    // A held review's ask links the same PR as the PR ask it came from, so polling it would only repeat that call.
    if (ask.heldReview) return false;
    // A merged PR never changes again. Agents leave merged PR asks open by the hundred, and polling them spent the
    // GitHub quota every other gh user on the machine shares. A relinked ask's snapshot is its old PR, so it still polls.
    return !(ask.pr?.state === "MERGED" && ask.pr.url === url);
  });
}
