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

/** Which environment a deployment belongs to: descriptions are kept per environment, as links are. */
export const environmentKey = (node: { environment?: string | null }) => node.environment ?? "";

/** Each environment's description (its newest deployment's), for one PR URL and the head commit the host read. */
export type DescribeDeployments = (url: string, headSha: string) => Promise<Map<string, string | null>>;

/**
 * The descriptions of the head commit's newest 20 deployments (the host reads the same 20), in one GraphQL call. A PR
 * outside github.com has none to read: an empty map, so its links keep host labels without a retry per pass.
 */
export function ghDeploymentDescriptions(run: (args: string[]) => Promise<string>): DescribeDeployments {
  return async (url, headSha) => {
    const match = url.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/\d+/);
    if (!match) return new Map();
    const [, owner, name] = match;
    const query =
      "query($owner:String!,$name:String!,$sha:GitObjectID!){repository(owner:$owner,name:$name){object(oid:$sha){... on Commit{deployments(last:20){nodes{environment description createdAt}}}}}}";
    const out = await run(["api", "graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-f", `sha=${headSha}`]);
    const nodes: { environment?: string | null; description?: string | null; createdAt: string }[] =
      JSON.parse(out).data?.repository?.object?.deployments?.nodes ?? [];
    // Oldest first, so an environment's newest deployment wins.
    return new Map(nodes.map((node) => [environmentKey(node), node.description ?? null] as const));
  };
}
