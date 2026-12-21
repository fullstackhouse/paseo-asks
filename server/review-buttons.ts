import type { HostChangeRequestRead } from "./host-sdk";
import { prUrlOf, type Action, type Ask } from "../shared/asks";

/** What decides which buttons of an ask on a PR that waits for a review can work. */
export interface PrReview {
  number: number;
  state: string;
  isDraft: boolean;
  reviewDecision: string | null;
  /** True when the human may merge past the review: an admin past branch protection, or a ruleset bypass actor. */
  viewerCanMergeAsAdmin: boolean;
  author: string | null;
  /** Reviews requested and not yet given. */
  reviewRequests: number;
}

export type PrReviewOf = (url: string) => Promise<PrReview>;

type ActionLike = Pick<Action, "kind" | "label" | "prompt">;

/**
 * "Merge" as the verb a clause starts with ("Merge (squash)", "QA, then merge when green", "Rebase and merge"), or
 * `gh pr merge`. Not a word in passing: "Wait for #12 to merge, then start", "Start phase 2 (after merge #12)",
 * "Close it, don't merge it", "Fix merge conflicts".
 */
const MERGE_VERB = /(?:^|[\n.,;:!?(]\s*|\b(?:then|and)\s+)(?:squash[- ]?)?merge\b(?![- ]conflicts?\b)|\bgh pr merge\b/i;
const REVIEW = /\breview\b/i;
// "Request review from alice", "Request review on PR #30 from @alice", "Ask bob for a review".
const REVIEWER = /\bfrom\s+@?([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\b|\bask\s+@?([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\s+(?:for|to)\b/i;
// "Merge PR #30 with squash once alice approves", "Merge (squash) when approved".
const WAITS_FOR_APPROVAL = /\b(?:once|when|after|if)\b[^\n]*\bapprov/i;
const NOT_A_PERSON = /^(?:copilot|me|myself|you|github|codeowners|someone|anyone|the|a|an|team|them)$/i;

const text = (action: ActionLike) => `${action.label}\n${action.prompt ?? ""}`;

/**
 * A send action that merges the PR. A review request that merges afterwards ("Request review from alice", prompt "…
 * then merge") is not one; "Merge (skip review)" is, so the label must name a reviewer to count as a request.
 */
export function isMergeAction(action: ActionLike): boolean {
  return action.kind === "send" && MERGE_VERB.test(text(action)) && !(REVIEW.test(action.label) && REVIEWER.test(action.label));
}

/** The reviewer a send action asks for, or null when it asks for nobody in particular (or for a bot). */
export function reviewerOf(action: ActionLike): string | null {
  if (action.kind !== "send" || !REVIEW.test(text(action)) || isMergeAction(action)) return null;
  for (const part of [action.label, action.prompt ?? ""]) {
    const match = part.match(REVIEWER);
    const login = match?.[1] ?? match?.[2];
    if (login) return NOT_A_PERSON.test(login) ? null : login;
  }
  return null;
}

const isBotReview = (action: ActionLike) => action.kind === "send" && REVIEW.test(text(action)) && /\bcopilot\b/i.test(text(action));

/**
 * Asks that carry a PR's next move: they get the review buttons. A follow-up that only mentions the PR does not, and
 * neither does a "review" ask about something else on it ("Check the preview of PR #30"): other kinds count only by
 * their actions.
 */
export function isPrMove(ask: Pick<Ask, "kind" | "links">, actions: readonly ActionLike[]): boolean {
  if (!prUrlOf(ask)) return false;
  if (ask.kind === "pr") return true;
  return actions.some((action) => isMergeAction(action) || reviewerOf(action) !== null || isBotReview(action));
}

/**
 * What cannot work among these buttons on a PR that waits for a review, or null when every one can. Only buttons whose
 * click cannot succeed are refused (SPEC-051): a merge the human cannot perform (no admin or ruleset bypass), and a
 * review request to Copilot or the author, whose review never counts toward the required one. Which buttons to offer is
 * the repo's delivery process's call, so none is required. A merge that waits for an approval works only once someone
 * is asked for it, on the PR or by a button beside it: otherwise the click waits on the human, who has to come back and
 * approve or label it (casteo #4112's "Merge once approved", on a PR whose author the repo lets skip review).
 */
export function reviewButtonsProblem(pr: PrReview, actions: readonly ActionLike[]): string | null {
  if (pr.state !== "OPEN" || pr.isDraft || pr.reviewDecision !== "REVIEW_REQUIRED") return null;
  const problems: string[] = [];
  const merges = pr.viewerCanMergeAsAdmin ? [] : actions.filter(isMergeAction);
  const merge = merges.find((action) => !WAITS_FOR_APPROVAL.test(text(action)));
  if (merge) problems.push(`"${merge.label}" merges a PR that still needs a review, and the human cannot merge past it (viewerCanMergeAsAdmin is false)`);
  const reviewAsked = pr.reviewRequests > 0 || actions.some((action) => reviewerOf(action) !== null);
  const waiting = reviewAsked ? undefined : merges.find((action) => WAITS_FOR_APPROVAL.test(text(action)));
  if (waiting) problems.push(`"${waiting.label}" waits for an approval nobody has been asked for, so the click leaves the human a second step`);
  const bot = actions.find(isBotReview);
  if (bot) problems.push(`"${bot.label}" asks Copilot, whose review does not count toward the required one`);
  const author = pr.author ? actions.map(reviewerOf).find((login) => login?.toLowerCase() === pr.author!.toLowerCase()) : undefined;
  if (author) problems.push(`${author} wrote the PR and cannot review it`);
  return problems.length ? problems.join("; ") : null;
}

export function reviewButtonsRefusal(pr: PrReview, problem: string): string {
  const author = pr.author ? ` or ${pr.author} (the author)` : "";
  return (
    `PR #${pr.number} is REVIEW_REQUIRED on GitHub: ${problem}. Nothing was saved. ` +
    `Drop the buttons that cannot work. If the repo lets this PR merge without a review (its author on a bypass list such as reviewBypassAuthors in .ai/agentic.config.json, or a merge queue that takes it unapproved), offer that move and name it: "Queue via merge-queue (skips review)", its prompt naming the label to add. ` +
    `Otherwise offer review requests that name a person, never Copilot${author}; a merge that waits for that approval goes beside them.`
  );
}

/** The PR's review decision and who may merge past it, in one GraphQL call. */
export function ghPrReviewOf(run: (args: string[]) => Promise<string>): PrReviewOf {
  return async (url) => {
    const match = url.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/);
    if (!match) throw new Error(`Not a PR URL: ${url}`);
    const [, owner, name, number] = match;
    const query =
      "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){number state isDraft reviewDecision viewerCanMergeAsAdmin author{login} reviewRequests{totalCount}}}}";
    const out = await run(["api", "graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`]);
    const pr = JSON.parse(out).data?.repository?.pullRequest;
    if (!pr) throw new Error(`No PR at ${url}`);
    return {
      number: pr.number,
      state: pr.state,
      isDraft: Boolean(pr.isDraft),
      reviewDecision: pr.reviewDecision || null,
      viewerCanMergeAsAdmin: Boolean(pr.viewerCanMergeAsAdmin),
      author: pr.author?.login ?? null,
      reviewRequests: pr.reviewRequests?.totalCount ?? 0,
    };
  };
}

/**
 * The same facts from the host's PR read (fullstackhouse/paseo#285 adds author, review requests and admin merge), so
 * checking an ask's buttons costs no GitHub call of its own. `fallback` covers hosts without them.
 * COMPAT(changeRequestSubscriptions): drop `fallback` and `ghPrReviewOf` once every host has #285.
 */
export function hostPrReviewOf(read: () => ((urls: string[]) => Promise<HostChangeRequestRead[]>) | null, fallback: PrReviewOf | null): PrReviewOf {
  return async (url) => {
    const reader = read();
    const [result] = reader ? await reader([url]) : [];
    if (result?.ok && result.reviewRequestCount !== undefined) {
      return {
        number: result.number,
        state: result.state.toUpperCase(),
        isDraft: result.isDraft,
        reviewDecision: result.reviewDecision ? result.reviewDecision.toUpperCase() : null,
        viewerCanMergeAsAdmin: result.viewerCanMergeAsAdmin ?? false,
        author: result.author ?? null,
        reviewRequests: result.reviewRequestCount,
      };
    }
    if (fallback) return fallback(url);
    if (result && !result.ok) throw new Error(result.error);
    throw new Error(`No review facts for ${url}`);
  };
}
