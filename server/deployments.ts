import type { Deployment } from "../shared/asks";

/** One deployment of the PR's head commit, in GitHub's GraphQL shape (`pr-feed.ts` maps the host's deployments into it). */
export interface DeploymentNode {
  environment?: string | null;
  /** The repo's own name for the link (e.g. "Docs · API"); the host's PR service doesn't send it, so `pr-feed.ts` reads it. */
  description?: string | null;
  createdAt: string;
  latestStatus?: { state?: string | null; logUrl?: string | null } | null;
  statuses?: { nodes?: ({ environmentUrl?: string | null } | null)[] | null } | null;
}

const STATES: Record<string, Deployment["state"]> = {
  SUCCESS: "ready",
  IN_PROGRESS: "deploying",
  QUEUED: "deploying",
  PENDING: "deploying",
  WAITING: "deploying",
  FAILURE: "failed",
  ERROR: "failed",
};

const urlOf = (node: DeploymentNode) => node.statuses?.nodes?.find((status) => status?.environmentUrl)?.environmentUrl ?? undefined;
const descriptionOf = (node: DeploymentNode) => node.description?.trim() || undefined;

/**
 * The PR's links (SPEC-060's rules, as paseo-inbox applies them): a deployment with a description is labelled by it, one
 * entry per environment, its newest deployment winning; one without by its URL's host, one entry per URL. The newest
 * deployment owns its key even when inactive, so an older one doesn't resurface. A described one without a URL shows
 * while it deploys or once it failed (its log is the link); undescribed URL-less ones show as one "Deploying" entry while
 * any of them runs. Undescribed entries come first, then the rest by label.
 */
export function summarizeDeployments(nodes: readonly DeploymentNode[]): Deployment[] {
  const newestFirst = [...nodes].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const seen = new Set<string>();
  const entries: Deployment[] = [];
  let deployingWithoutUrl: Deployment | undefined;
  for (const node of newestFirst) {
    const url = urlOf(node);
    const description = descriptionOf(node);
    const state = STATES[node.latestStatus?.state ?? ""];
    const logUrl = node.latestStatus?.logUrl || undefined;
    if (!url && !description) {
      if (state === "deploying") deployingWithoutUrl ??= { label: "Deploying", state, link: logUrl };
      continue;
    }
    // A described deployment just created, with no URL or status yet, must not hide its environment's ready link.
    if (!url && state !== "deploying" && state !== "failed") continue;
    const key = description ? `environment:${node.environment ?? ""}` : `url:${url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!state) continue;
    const link = url && state === "ready" ? url : (logUrl ?? url);
    entries.push({ label: description ?? hostOf(url!), state, ...(url ? { url } : {}), link, ...(description ? { described: true } : {}) });
  }
  entries.sort((a, b) => Number(Boolean(a.described)) - Number(Boolean(b.described)) || a.label.localeCompare(b.label));
  return deployingWithoutUrl ? [...entries, deployingWithoutUrl] : entries;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

/** Which deployment a description belongs to: the host's reads and GitHub's carry the same environment and creation time. */
export const deploymentKey = (node: { environment?: string | null; createdAt: string }) => `${node.environment ?? ""}@${node.createdAt}`;

/** Each head deployment's description by `deploymentKey`, for one PR URL. */
export type DescribeDeployments = (url: string) => Promise<Map<string, string | null>>;

/** The descriptions of the PR's newest 20 head deployments, in one GraphQL call. */
export function ghDeploymentDescriptions(run: (args: string[]) => Promise<string>): DescribeDeployments {
  return async (url) => {
    const match = url.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/);
    if (!match) throw new Error(`Not a PR URL: ${url}`);
    const [, owner, name, number] = match;
    const query =
      "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){commits(last:1){nodes{commit{deployments(last:20){nodes{environment description createdAt}}}}}}}}";
    const out = await run(["api", "graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`]);
    const nodes: { environment?: string | null; description?: string | null; createdAt: string }[] =
      JSON.parse(out).data?.repository?.pullRequest?.commits?.nodes?.[0]?.commit?.deployments?.nodes ?? [];
    return new Map(nodes.map((node) => [deploymentKey(node), node.description ?? null] as const));
  };
}
