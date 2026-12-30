import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { ImageSchema, MAX_IMAGES } from "./images";

export const ASK_KINDS = ["decision", "review", "pr", "followup", "action", "question"] as const;
export const ASK_STATUSES = ["open", "in_progress", "done", "dropped"] as const;
export const ACTION_KINDS = ["send", "resolve", "open"] as const;

export const ActionSchema = z.object({
  id: z.string(),
  label: z.string().min(1).max(60),
  kind: z.enum(ACTION_KINDS),
  prompt: z.string().optional(),
  url: z.string().url().optional(),
  recommended: z.boolean().optional(),
});
export type Action = z.infer<typeof ActionSchema>;

export const LinkSchema = z.object({ label: z.string(), url: z.string().url() });

export const OutcomeSchema = z.object({
  actionId: z.string().optional(),
  label: z.string().optional(),
  note: z.string().optional(),
  by: z.enum(["human", "agent"]),
  at: z.string(),
});

/**
 * A link deployed for the PR's head commit: one per environment when `described` (the label is the deployment's
 * description), else one per URL (the label is its host). `link` is where tapping it goes.
 */
export const DeploymentSchema = z.object({
  label: z.string(),
  state: z.enum(["ready", "deploying", "failed"]),
  url: z.string().optional(),
  link: z.string().optional(),
  described: z.boolean().optional(),
});
export type Deployment = z.infer<typeof DeploymentSchema>;

export const PrStateSchema = z.object({
  number: z.number(),
  url: z.string(),
  state: z.enum(["OPEN", "MERGED", "CLOSED"]),
  isDraft: z.boolean(),
  reviewDecision: z.string().nullable(),
  checks: z.enum(["passing", "failing", "pending", "none"]),
  /** Some check failed. GitHub also fails a PR for a cancelled check, which the host doesn't count as failed. */
  failedCheck: z.boolean().optional(),
  mergeable: z.string(),
  /** Unset when the deployments lookup failed or predates this field; empty when the head commit has none. */
  deployments: z.array(DeploymentSchema).optional(),
  /** The head commit `deployments` describe; unset on snapshots from before deployments were skipped. */
  headSha: z.string().optional(),
  /** When `deployments` were last looked up; unset on snapshots from before deployments were skipped. */
  deploymentsAt: z.string().optional(),
  fetchedAt: z.string(),
});
export type PrState = z.infer<typeof PrStateSchema>;

export const AskSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  ownerAgentId: z.string(),
  kind: z.enum(ASK_KINDS),
  title: z.string(),
  body: z.string().optional(),
  actions: z.array(ActionSchema),
  links: z.array(LinkSchema),
  status: z.enum(ASK_STATUSES),
  outcome: OutcomeSchema.optional(),
  /** The owning agent is gone; nobody will hear about a resolution. */
  orphaned: z.boolean().optional(),
  /** Tell the owner when the linked PR changes (merged, closed, checks, review). */
  subscribe: z.boolean().optional(),
  /** Raised by the plugin for requested changes the human holds back; its PR is not polled for it. */
  heldReview: z.boolean().optional(),
  /** Live state of the first GitHub PR in links, refreshed by the plugin. */
  pr: PrStateSchema.optional(),
  /** The PR its owner was seen watching with the host's `subscribe_change_request`. */
  watchedPr: z.string().optional(),
  /**
   * The PR was merged or closed, which the owner's own watch reports too. Held until its chat shows that report, or the
   * report can no longer come.
   */
  pendingClose: z
    .object({
      /** What to tell the owner if its watch doesn't: "PR #30 merged". */
      change: z.string(),
      /** When the PR was last seen open: an earlier report is about an earlier close. */
      openAt: z.string(),
    })
    .optional(),
  /** When the owner was last reminded about this ask in progress: at the end of its turn, or by the human (Remind agent). */
  remindedAt: z.string().optional(),
  /** When the owner ended a turn after the last reminder without changing the ask: the reminder went unanswered. */
  remindAnsweredAt: z.string().optional(),
  /** Reminders the owner let pass since the ask last changed. The second one hands the ask back to the human. */
  ignoredReminders: z.number().optional(),
  /** When the human put it off on the cards (swipe left, Later): the cards leave it out, the list keeps it at the back. */
  putOffAt: z.string().optional(),
  /** The notification that told the human about this ask, until it is withdrawn. Asks raised together share one. */
  notificationId: z.string().optional(),
  /** In progress only: what the owner says the ask waits on ("CI on #12", "next release"). Cleared when it leaves in progress. */
  waitingOn: z.string().optional(),
  /** In progress only: when it last went in progress. Cleared when it leaves in progress. */
  takenAt: z.string().optional(),
  /** The agent the human talks this ask through with; it may resolve or update the ask from its own workspace. */
  discussionAgentId: z.string().optional(),
  /** The explainer's own workspace. Unset for a side chat in the ask's workspace (the fallback, and asks from before). */
  discussionWorkspaceId: z.string().optional(),
  /**
   * The workspace of the owner's nearest ancestor agent on this host with a visible workspace: a lead reads its own
   * panel, not each child's. Unset when the owner has no such ancestor, or it shares the ask's workspace.
   */
  parentWorkspaceId: z.string().optional(),
  /**
   * The human's last act, while it can still be undone: what it was, the fields it changed, as they were, and the
   * messages it queued. Any later change to the ask clears it.
   */
  undo: z
    .object({
      at: z.string(),
      /** What the human did, as the agent was told: `chose "Merge"`, `dropped it`. */
      what: z.string(),
      deliveryIds: z.array(z.string()),
      prev: z.object({
        status: z.enum(ASK_STATUSES),
        outcome: OutcomeSchema.optional(),
        remindedAt: z.string().optional(),
        remindAnsweredAt: z.string().optional(),
        waitingOn: z.string().optional(),
        takenAt: z.string().optional(),
        updatedAt: z.string(),
      }),
    })
    .optional(),
  /** callKey() of the latest agent call on this ask; its chat card stays live, older ones show their own snapshot. */
  lastCall: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Ask = z.infer<typeof AskSchema>;

export const OPEN_STATUSES: readonly Ask["status"][] = ["open", "in_progress"];

type Placed = Pick<Ask, "workspaceId" | "discussionWorkspaceId" | "parentWorkspaceId">;

/**
 * The workspaces an ask shows in: its own, its owner's parent's (see `parentWorkspaceId`), and the one it is being
 * explained in, so the human answers it there.
 */
export function workspacesOf(ask: Placed): string[] {
  return [...new Set([ask.workspaceId, ask.parentWorkspaceId, ask.discussionWorkspaceId].filter((id): id is string => !!id))];
}

export function showsIn(ask: Placed, workspaceId: string): boolean {
  return workspacesOf(ask).includes(workspaceId);
}

/** Waits on the human: open. A linked PR's state says nothing about it; the owner closes the ask when its work is done. */
export function awaitsYou(ask: Pick<Ask, "status">): boolean {
  return ask.status === "open";
}

/** The sidebar counter: asks waiting on you, leaving out workspaces you snoozed. */
export function waitingCount(
  asks: readonly Pick<Ask, "status" | "workspaceId">[],
  snoozed: ReadonlySet<string>,
): number {
  return asks.filter((ask) => awaitsYou(ask) && !snoozed.has(ask.workspaceId)).length;
}

/** Per workspace: how many asks wait on you and the newest one's id, which changes when a new ask arrives. */
export function waitingByWorkspace(
  asks: readonly Pick<Ask, "id" | "status" | "workspaceId" | "discussionWorkspaceId" | "parentWorkspaceId" | "createdAt">[],
): Map<string, { count: number; newestId: string }> {
  const result = new Map<string, { count: number; newestId: string; newestAt: string }>();
  for (const ask of asks) {
    if (!awaitsYou(ask)) continue;
    for (const workspaceId of workspacesOf(ask)) {
      const entry = result.get(workspaceId);
      if (!entry) result.set(workspaceId, { count: 1, newestId: ask.id, newestAt: ask.createdAt });
      else {
        entry.count++;
        if (ask.createdAt > entry.newestAt) Object.assign(entry, { newestId: ask.id, newestAt: ask.createdAt });
      }
    }
  }
  return new Map([...result].map(([id, { count, newestId }]) => [id, { count, newestId }]));
}

/** Asks wait in a queue: the one waiting longest comes first, and updates don't move an ask. */
export function oldestFirst(a: Pick<Ask, "createdAt">, b: Pick<Ask, "createdAt">): number {
  return a.createdAt.localeCompare(b.createdAt);
}

/**
 * A workspace's Overview order: oldest first, as a queue, so updates don't move an ask. Follow-ups, work for later, go
 * after the asks you can act on now. The Asks screen uses it inside each workspace (`askQueue`).
 */
export function overviewOrder(a: Pick<Ask, "createdAt" | "kind">, b: Pick<Ask, "createdAt" | "kind">): number {
  return Number(a.kind === "followup") - Number(b.kind === "followup") || oldestFirst(a, b);
}

/** One waiting ask as the host's Overview lists it. Mirrors the host's `PluginWorkspaceSummaryEntry`. */
export interface AskEntry {
  id: string;
  title: string;
  detail?: string;
  /**
   * The ask's owner, so the host can tell which agent's status card it records. FSH hosts from
   * fullstackhouse/paseo#268; older hosts ignore it.
   */
  agentId?: string;
}

export type WaitTone = "success" | "warning" | "danger" | "muted";

/** One ask in progress as the host's Overview lists it under In progress. Mirrors the host's `PluginWorkspaceInProgressEntry`. */
export interface InProgressEntry {
  id: string;
  title: string;
  /** What it waits on, e.g. "CI running"; the row shows only its age when omitted. */
  waitingOn?: string;
  tone?: WaitTone;
  /** The owner; its running turn counts as movement. */
  agentId?: string;
  /** A subscribed ask whose PR is open: the PR watcher will report back. */
  watched?: boolean;
  /** A watched ask whose PR waits on a requested review (no checks running): it waits on a person, not machines. */
  waitingOnReview?: boolean;
  /** Epoch ms of its last change. */
  updatedAt: number;
}

/**
 * A workspace's asks as the host summary shows them: what waits on you, in `overviewOrder`,
 * and what its agents hold in progress, least recently changed first.
 */
export interface WorkspaceAsks {
  count: number;
  newestId?: string;
  entries: AskEntry[];
  inProgress: InProgressEntry[];
}

/** What an ask in progress waits on: `text` for its row, `line` for its facts line. */
export interface WaitingOn {
  text: string;
  tone: WaitTone;
  line: string;
}

/**
 * The owner's own `waitingOn` wins. Otherwise an ask on a PR reads it from the PR snapshot the watcher keeps:
 * merged, checks running, or waiting for a review. Undefined when nothing says.
 */
export function waitingOnOf(ask: Pick<Ask, "waitingOn" | "pr">): WaitingOn | undefined {
  if (ask.waitingOn) return { text: ask.waitingOn, tone: "muted", line: `Waits on ${ask.waitingOn}` };
  const { pr } = ask;
  if (pr?.state === "MERGED") return { text: "merged · waiting on the agent", tone: "muted", line: `PR #${pr.number} merged · waiting on the agent` };
  if (pr?.state !== "OPEN") return undefined;
  if (pr.checks === "pending") return { text: "CI running", tone: "success", line: `Waits on CI for #${pr.number}` };
  if (pr.reviewDecision === "REVIEW_REQUIRED") return { text: "review requested", tone: "muted", line: `Waits on a review of #${pr.number}` };
  return undefined;
}

/** Something outside the owner will report back: the watcher tells a live owner when the open PR changes. */
export function isWatched(ask: Pick<Ask, "subscribe" | "orphaned" | "pr">): boolean {
  return Boolean(ask.subscribe && !ask.orphaned && ask.pr?.state === "OPEN");
}

export function inProgressEntry(
  ask: Pick<Ask, "id" | "title" | "ownerAgentId" | "waitingOn" | "pr" | "subscribe" | "orphaned" | "updatedAt">,
): InProgressEntry {
  const waiting = waitingOnOf(ask);
  const watched = isWatched(ask);
  return {
    id: ask.id,
    title: ask.title,
    ...(waiting && { waitingOn: waiting.text, tone: waiting.tone }),
    agentId: ask.ownerAgentId,
    watched,
    waitingOnReview: watched && ask.pr?.checks !== "pending" && ask.pr?.reviewDecision === "REVIEW_REQUIRED",
    updatedAt: Date.parse(ask.updatedAt),
  };
}

const KIND_LABELS: Record<Ask["kind"], string> = {
  decision: "Decision",
  review: "Review",
  pr: "PR",
  followup: "Follow-up",
  action: "Action",
  question: "Question",
};

/** A short facts line for an ask, e.g. "Decision · 2 options" or "PR #30". */
export function askDetail(ask: Pick<Ask, "kind" | "actions" | "pr" | "orphaned">): string {
  const options = ask.actions.filter((action) => action.kind === "resolve").length;
  const parts = [
    ask.kind === "pr" && ask.pr ? `PR #${ask.pr.number}` : KIND_LABELS[ask.kind],
    ask.kind === "decision" && options > 0 ? `${options} option${options === 1 ? "" : "s"}` : "",
    ask.orphaned ? "agent archived" : "",
  ];
  return parts.filter(Boolean).join(" · ");
}

/**
 * Every workspace with any ask (any status), so one with nothing waiting reports 0 instead of nothing.
 * Like `waitingCount`, asks in snoozed workspaces don't wait on you. Their asks in progress still list: they are
 * information, not a call to act. An ask in progress lists only in its own workspace, where its owner runs.
 */
export function workspaceAsks(
  asks: readonly Pick<
    Ask,
    | "id"
    | "title"
    | "kind"
    | "actions"
    | "pr"
    | "orphaned"
    | "status"
    | "workspaceId"
    | "discussionWorkspaceId"
    | "parentWorkspaceId"
    | "createdAt"
    | "updatedAt"
    | "ownerAgentId"
    | "waitingOn"
    | "subscribe"
  >[],
  snoozed: ReadonlySet<string>,
): Map<string, WorkspaceAsks> {
  const result = new Map<string, WorkspaceAsks>();
  const waiting = new Map<string, (typeof asks)[number][]>();
  // Oldest first, so the last waiting ask seen is the newest (`newestId`).
  for (const ask of [...asks].sort(oldestFirst)) {
    for (const workspaceId of workspacesOf(ask)) {
      let workspace = result.get(workspaceId);
      if (!workspace) result.set(workspaceId, (workspace = { count: 0, entries: [], inProgress: [] }));
      if (ask.status === "in_progress" && workspaceId === ask.workspaceId) workspace.inProgress.push(inProgressEntry(ask));
      // Snoozing the ask's own workspace quiets it in the explainer's too, as the sidebar count does.
      if (!awaitsYou(ask) || snoozed.has(workspaceId) || snoozed.has(ask.workspaceId)) continue;
      workspace.count++;
      workspace.newestId = ask.id;
      const list = waiting.get(workspaceId) ?? [];
      list.push(ask);
      waiting.set(workspaceId, list);
    }
  }
  for (const [workspaceId, workspace] of result) {
    workspace.entries = (waiting.get(workspaceId) ?? [])
      .sort(overviewOrder)
      .map((ask) => ({ id: ask.id, title: ask.title, detail: askDetail(ask), agentId: ask.ownerAgentId }));
    workspace.inProgress.sort((a, b) => a.updatedAt - b.updatedAt);
  }
  return result;
}

export const listAsks = defineRpc({
  name: "asks.list",
  input: z.object({ workspaceId: z.string().optional(), includeClosed: z.boolean().optional() }),
  output: z.object({
    asks: z.array(AskSchema),
    /** Workspace id → display name, filled when listing every workspace. */
    workspaceNames: z.record(z.string(), z.string()).optional(),
  }),
});

export const ACT_VERBS = ["action", "done", "drop", "reply", "reopen", "remind", "undo"] as const;
export type ActVerb = (typeof ACT_VERBS)[number];

/** How long the toast after an act offers Undo. */
export const UNDO_WINDOW_MS = 6_000;
/** How long the server takes an undo: the toast's window plus time for the undo call. */
export const UNDO_ACCEPT_MS = UNDO_WINDOW_MS + 2_000;

/**
 * A human disposes of an ask: run one of its actions, mark it done, drop it, or reply. On an ask in progress:
 * `reopen` takes it over from the owner, `remind` asks the owner to update it or hand it back. `undo` takes the last
 * act back (`UNDO_ACCEPT_MS`): messages still waiting are dropped, and agents that already got one are told to stop.
 */
export const actOnAsk = defineRpc({
  name: "asks.act",
  input: z.object({
    workspaceId: z.string(),
    id: z.string(),
    verb: z.enum(ACT_VERBS),
    actionId: z.string().optional(),
    note: z.string().optional(),
    /** A reply dictated on an ask card: the human hears the ask read aloud instead of reading the chat. */
    spoken: z.boolean().optional(),
    /** Pasted or picked with the note; they go to the owner with its message. */
    images: z.array(ImageSchema).max(MAX_IMAGES).optional(),
  }),
  output: z.object({ ask: AskSchema, notified: z.boolean() }),
});

/**
 * The human puts an ask off (`putOff: true`, swipe left or Later) or takes that back (Undo). Only the human's queue
 * changes: the agent isn't told and the ask's age stays.
 */
export const putOffAsk = defineRpc({
  name: "asks.put_off",
  input: z.object({ workspaceId: z.string(), id: z.string(), putOff: z.boolean() }),
  output: z.object({ ask: AskSchema }),
});

/**
 * Open (or reopen) the discussion of one ask: an explainer in a workspace of its own, or a read-only side chat in the
 * ask's workspace when that can't be created. `note` is the human's first message to it.
 */
export const discussAsk = defineRpc({
  name: "asks.discuss",
  input: z.object({ workspaceId: z.string(), id: z.string(), note: z.string().optional() }),
  output: z.object({ agentId: z.string(), workspaceId: z.string().optional(), created: z.boolean() }),
});

export const TimelinePositionSchema = z.object({ epoch: z.string(), seq: z.number().int().nonnegative() });
export type TimelinePosition = z.infer<typeof TimelinePositionSchema>;

/** Where an ask was last created or updated in its owner's chat, so "Show in chat" scrolls there. No position: open the chat at its end. */
export const locateAsk = defineRpc({
  name: "asks.locate",
  input: z.object({ workspaceId: z.string(), id: z.string() }),
  output: z.object({ agentId: z.string(), position: TimelinePositionSchema.optional() }),
});

/** The title of the workspace an ask is explained in; the card names it, so both read the same. */
export function discussionTitle(ask: Pick<Ask, "id" | "title">): string {
  const head = `Explain ${ask.id}: `;
  const max = 60;
  return ask.title.length + head.length <= max ? head + ask.title : `${head}${ask.title.slice(0, max - head.length - 1).trimEnd()}…`;
}

/** Ask an agent to bring its asks up to date. Sent now if it is idle or can take a steer, otherwise when its turn ends. */
export const refreshAsks = defineRpc({
  name: "asks.refresh",
  input: z.object({ agentId: z.string() }),
  output: z.object({ sent: z.boolean() }),
});

const PR_URL = /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+/;

/** A GitHub PR's URL without trailing parts (`/files`, `#discussion…`), or undefined for any other link. */
export function prLinkOf(url: string): string | undefined {
  return url.match(PR_URL)?.[0];
}

/** The PR to preview in Paseo when this link is opened: only a bare PR URL. A comment, file or commit link opens on GitHub, since the preview can't show it. */
export function prPreviewOf(url: string): string | undefined {
  const pr = prLinkOf(url);
  return pr && /^\/?$/.test(url.slice(pr.length)) ? pr : undefined;
}

export function prUrlOf(ask: Pick<Ask, "links">): string | undefined {
  return ask.links.map((link) => prLinkOf(link.url)).find(Boolean);
}

/**
 * Whether the human can remind the owner: never reminded since the ask last changed, or the owner has ended a turn
 * since the last reminder without moving the ask. Not while a reminder is still on its way or being answered.
 */
export function canRemind(ask: Pick<Ask, "remindedAt" | "remindAnsweredAt" | "updatedAt">): boolean {
  if (!ask.remindedAt || ask.remindedAt < ask.updatedAt) return true;
  return Boolean(ask.remindAnsweredAt && ask.remindAnsweredAt >= ask.remindedAt);
}
