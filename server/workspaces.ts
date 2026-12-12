import type { PaseoApi } from "@getpaseo/client";

const PAGE = 200;

/** Workspace id → name for visible workspaces; background and archived ones are absent. */
export async function activeWorkspaces(
  api: Pick<PaseoApi, "workspaces">,
): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  let cursor: string | undefined;
  do {
    const { entries, pageInfo } = await api.workspaces.list({
      page: { limit: PAGE, cursor },
    });
    for (const workspace of entries) names.set(workspace.id, workspace.name);
    cursor = pageInfo.hasMore ? (pageInfo.nextCursor ?? undefined) : undefined;
  } while (cursor);
  return names;
}

/**
 * Whether a workspace is background (hidden from the sidebar, e.g. an Inbox review run). Nobody reads asks there,
 * and a nudge would start a turn that a plugin like paseo-inbox takes for the human stepping in.
 * Unknown or unreadable workspaces count as visible.
 */
export async function isBackground(api: Pick<PaseoApi, "workspaces">, workspaceId: string): Promise<boolean> {
  try {
    const workspace = await api.workspaces.ref(workspaceId).refresh();
    return workspace?.background === true;
  } catch (error) {
    console.error(`[asks] could not read workspace ${workspaceId}`, error);
    return false;
  }
}

/** Paseo's label on an agent a schedule started, naming the run (fullstackhouse/paseo#372). */
export const SCHEDULE_RUN_LABEL = "paseo.schedule-run";

/**
 * Whether a scheduled run's hidden workspace may come into the sidebar for an ask. A scheduled run starts hidden and is
 * kept only when it ends needing you (fullstackhouse/paseo#372), so its asks must be seen. Every other background
 * agent (Inbox runs, helpers, leads' children) stays hidden and gets no asks. False when the agent isn't a scheduled
 * run, the host can't move a workspace (no `features.workspaceBackgroundSet`), or a call fails.
 */
export async function mayShowScheduledRun(
  api: Pick<PaseoApi, "agents" | "workspaces">,
  agentId: string,
  workspaceId: string,
): Promise<boolean> {
  try {
    const agent = (await api.agents.ref(agentId).refresh())?.agent;
    return Boolean(agent?.labels?.[SCHEDULE_RUN_LABEL]?.trim() && api.workspaces.ref(workspaceId).setBackground);
  } catch (error) {
    console.error(`[asks] could not read scheduled run ${agentId}`, error);
    return false;
  }
}

/** Brings a scheduled run's hidden workspace into the sidebar for the ask its agent is creating; see `mayShowScheduledRun`. */
export async function showScheduledRun(
  api: Pick<PaseoApi, "agents" | "workspaces">,
  agentId: string,
  workspaceId: string,
): Promise<boolean> {
  if (!(await mayShowScheduledRun(api, agentId, workspaceId))) return false;
  try {
    return (await api.workspaces.ref(workspaceId).setBackground!(false)).background === false;
  } catch (error) {
    console.error(`[asks] could not show scheduled run ${agentId}`, error);
    return false;
  }
}

/** Paseo's label naming the agent that started an agent (`PARENT_AGENT_ID_LABEL` in @getpaseo/protocol). */
export const PARENT_AGENT_ID_LABEL = "paseo.parent-agent-id";
/** Lead → child → grandchild is the deepest chain seen; the cap only guards against a label cycle. */
const MAX_ANCESTORS = 5;

export interface Ancestry {
  /** The agent's parent on this host, or null when it has none or the parent runs elsewhere. */
  parentOf(agentId: string): Promise<string | null>;
  workspaceOf(agentId: string): Promise<string | null>;
  isBackground(workspaceId: string): Promise<boolean>;
}

/**
 * Where an agent's asks show besides its own workspace (`Ask.parentWorkspaceId`): the workspace of its nearest
 * ancestor on this host whose workspace is visible. Leads start children in workspaces of their own, often background
 * ones, and the human reads the lead's panel. Null when there is no such ancestor, or it shares the agent's workspace.
 */
export async function parentWorkspace(ancestry: Ancestry, agentId: string, ownWorkspaceId: string): Promise<string | null> {
  let current = agentId;
  for (let depth = 0; depth < MAX_ANCESTORS; depth++) {
    const parent = await ancestry.parentOf(current);
    if (!parent || parent === agentId) return null;
    const workspaceId = await ancestry.workspaceOf(parent);
    if (!workspaceId) return null;
    if (!(await ancestry.isBackground(workspaceId))) return workspaceId === ownWorkspaceId ? null : workspaceId;
    current = parent;
  }
  return null;
}

/** The parent named by an agent's labels, if that parent runs on this host. */
export async function parentOnThisHost(api: Pick<PaseoApi, "agents">, agentId: string): Promise<string | null> {
  try {
    const parent = (await api.agents.ref(agentId).refresh())?.agent.labels?.[PARENT_AGENT_ID_LABEL]?.trim();
    if (!parent) return null;
    // A parent on another host (`paseo.parent-server-id`) isn't found here, and its panel isn't this plugin's.
    return (await api.agents.ref(parent).refresh()) ? parent : null;
  } catch (error) {
    console.error(`[asks] could not read the parent of agent ${agentId}`, error);
    return null;
  }
}
