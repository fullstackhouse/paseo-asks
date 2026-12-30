import { z } from "zod";
import { ACTION_KINDS, ASK_KINDS, ASK_STATUSES, OPEN_STATUSES, prUrlOf, UNDO_ACCEPT_MS, type ActVerb, type Ask, type PrState } from "../shared/asks";
import { REFRESH } from "./nudge";
import { addressReviewPrompt, stuckReminder } from "../shared/prompts";
import { IGNORED_REMINDERS_LIMIT, ignoredReminder, isStale, needsReminder } from "./stuck";
import { checkNotBundled } from "./bundle";
import { checkLinks, URL_ERROR } from "./links";
import { isPrMove, reviewButtonsProblem, reviewButtonsRefusal, type PrReviewOf } from "./review-buttons";
import { callKey } from "../shared/timeline";
import { imagesText, type AskImage } from "../shared/images";
import type { Delivery, Outbox } from "./outbox";
import type { AskStore, NewAsk } from "./store";
import type { PathCheck } from "./file-paths";

export { instructions } from "../shared/instructions";

const ActionInput = z.object({
  label: z.string().min(1).max(60),
  kind: z.enum(ACTION_KINDS),
  prompt: z.string().optional(),
  url: z.string().url(URL_ERROR).optional(),
  recommended: z.boolean().optional(),
});
const LinkInput = z.object({ label: z.string(), url: z.string().url(URL_ERROR) });

/**
 * What a body must hold beyond the instructions' plain-language rules, which left out how a change is built: the owner
 * could not judge a merge ask's approach from it (2026-12-27). It lives in the schema because the instructions are at
 * Claude Code's 4096-character cut.
 */
const BODY_RULES = `Markdown: the plain part for a newcomer first. A pr ask that changes code, config or infrastructure, and a decision between technical approaches, then also needs a "**How it's built:**" part for a developer, however plain the rest is: the main files (each path in backticks and in full from the repo root, or its link is dead) and what changed in each, how data flows through them in order (real function, route and table names), and the tech impact (migrations, API, shared code, locks, performance; name what doesn't change in one go). Write it from the diff, 40-120 words as short bullets; one line for a one- or two-file change, one bullet per PR for several PRs. A decision says what each option would change.`;

const CreateInput = z.object({
  kind: z.enum(ASK_KINDS),
  title: z.string().min(1).max(200),
  body: z.string().optional().describe(BODY_RULES),
  actions: z.array(ActionInput).max(8).default([]),
  links: z.array(LinkInput).default([]),
  subscribe: z.boolean().optional(),
});
const UpdateInput = z.object({
  id: z.string(),
  title: z.string().min(1).max(200).optional(),
  body: z.string().optional().describe("Replaces the whole body; ask_create's body rules apply, \"How it's built\" included."),
  actions: z.array(ActionInput).max(8).optional(),
  links: z.array(LinkInput).optional(),
  status: z.enum(ASK_STATUSES).optional(),
  waitingOn: z.string().max(80).optional().describe('With in_progress: what it waits on, e.g. "CI on #12", "next release". "" clears it.'),
  subscribe: z.boolean().optional(),
});
const ResolveInput = z.object({ id: z.string(), actionId: z.string().optional(), note: z.string().optional() });
const ListInput = z.object({
  status: z.enum(["active", "all"]).default("active"),
  scope: z.enum(["workspace", "mine"]).default("workspace"),
});

export const TOOLS = [
  {
    name: "ask_create",
    description: "Record something you need from the human (review, decision, approval, manual step, answer). Returns its id, e.g. A3.",
    inputSchema: z.toJSONSchema(CreateInput, { io: "input" }),
  },
  {
    name: "ask_update",
    description: "Change an ask you created: facts, options, links, or status (open, in_progress, done, dropped).",
    inputSchema: z.toJSONSchema(UpdateInput, { io: "input" }),
  },
  {
    name: "ask_resolve",
    description: "Close an ask once it no longer needs the human, e.g. after doing the work a send action gave you.",
    inputSchema: z.toJSONSchema(ResolveInput, { io: "input" }),
  },
  {
    name: "ask_list",
    description: "List asks in your workspace (or only yours). Defaults to active ones: open (waiting on the human) or in_progress (yours).",
    inputSchema: z.toJSONSchema(ListInput, { io: "input" }),
  },
];

export interface ToolResult {
  text: string;
  isError?: boolean;
  /** The ask the call created or changed. */
  ask?: Pick<Ask, "workspaceId" | "id">;
}

/** What an agent in a background workspace gets back when its workspace can't be brought into the sidebar. */
export const BACKGROUND_SKIP =
  "Skipped: this workspace runs in the background (an automated run hidden from the sidebar), so nobody reads asks here. Put what you have in your final reply. Asks work again once the human opens this chat.";

export class AsksService {
  constructor(
    private readonly store: AskStore,
    private readonly outbox: Outbox,
    private readonly workspaceOf: (agentId: string) => Promise<string | null>,
    /**
     * Background workspaces (hidden from the sidebar, e.g. Inbox review runs) get no asks: nobody watches them. The
     * one way out is `show`, which a scheduled run's new ask takes. The tool stays, since an agent's tools are fixed
     * when it is created and the human may take the run over later.
     */
    private readonly isBackground: (workspaceId: string) => Promise<boolean> = async () => false,
    /** Makes file paths in a body open from the workspace; see file-paths.ts. */
    private readonly checkPaths: (workspaceId: string, body: string) => Promise<PathCheck> = async (_, body) => ({ body, notes: [] }),
    /** Live review state of a linked PR; null leaves review buttons unchecked (no gh). */
    private readonly prReview: PrReviewOf | null = null,
    /** See `parentWorkspace` in workspaces.ts. */
    private readonly parentWorkspaceOf: (agentId: string, workspaceId: string) => Promise<string | null> = async () => null,
    /** Brings the agent's hidden workspace into the sidebar for a new ask, if it may; resolves to whether it did. */
    private readonly show: (agentId: string, workspaceId: string) => Promise<boolean> = async () => false,
    /** Whether `show` may bring the agent's hidden workspace out; such an agent gets every tool as usual. */
    private readonly mayShow: (agentId: string, workspaceId: string) => Promise<boolean> = async () => false,
  ) {}

  async callTool(agentId: string | null, name: string, args: unknown): Promise<ToolResult> {
    try {
      if (!agentId) throw new Error("PASEO_AGENT_ID is not set for this agent, so the ask has no owner");
      const workspaceId = await this.workspaceOf(agentId);
      if (!workspaceId) throw new Error(`Agent ${agentId} has no workspace`);
      // A child of a visible agent keeps its asks even in a background workspace: they show in the parent's panel.
      const background = await this.isBackground(workspaceId);
      const parentWorkspaceId = background || name === "ask_create" ? await this.parentWorkspaceOf(agentId, workspaceId) : null;
      const hidden = background && !parentWorkspaceId;
      // Only a new ask brings the workspace out. A run it may bring out gets the other tools as usual: told "skipped" by
      // ask_list, which agents call first, scheduled runs took asks as off and never created theirs.
      if (hidden && name !== "ask_create" && !(await this.mayShow(agentId, workspaceId))) return { text: BACKGROUND_SKIP };
      switch (name) {
        case "ask_create": {
          const input = CreateInput.parse(args);
          checkLinks(input.links, input.actions);
          await this.checkReviewButtons(input, input.actions);
          if (hidden && !(await this.show(agentId, workspaceId))) return { text: BACKGROUND_SKIP };
          const paths = await this.paths(workspaceId, input.body);
          const lastCall = callKey("create", args);
          const ask = await this.create(workspaceId, agentId, { ...input, body: paths.body }, lastCall, parentWorkspaceId);
          return render(ask, paths.notes);
        }
        case "ask_update": {
          const { id, ...patch } = UpdateInput.parse(args);
          // Only when given, as with body: an explicit undefined clears it.
          if (patch.waitingOn !== undefined) patch.waitingOn = patch.waitingOn.trim() || undefined;
          const before = this.find(workspaceId, agentId, id);
          this.checkStillWaiting(before, agentId);
          // Only a new offer is checked: a status or body change leaves the buttons the human already has.
          const closing = patch.status === "done" || patch.status === "dropped";
          if ((patch.actions || patch.links) && !closing) {
            checkLinks(patch.links ?? [], patch.actions ?? []);
            await this.checkReviewButtons({ kind: before.kind, links: patch.links ?? before.links }, patch.actions ?? before.actions);
          }
          const paths = await this.paths(this.find(workspaceId, agentId, id).workspaceId, patch.body);
          // Only when given: an explicit `body: undefined` in the patch would erase the stored body.
          if (patch.body !== undefined) patch.body = paths.body;
          // Read again after the path check (git, seconds): a human click meanwhile must not be overwritten.
          const ask = this.find(workspaceId, agentId, id);
          this.checkStillWaiting(ask, agentId);
          checkActions(patch.actions ?? []);
          if (patch.actions && (patch.status ?? ask.status) === "open") checkHasButtons(ask.kind, patch.actions);
          if (patch.title !== undefined || patch.actions) {
            checkNotBundled(patch.title ?? ask.title, (patch.actions ?? ask.actions).map((action) => action.label));
          }
          // Fresh options hand the ask back to the human: the UI shows buttons only on open asks, so actions on an
          // in-progress ask can't be clicked. Applies even when the agent asks for in_progress explicitly. Except while
          // the human's answer still waits in the outbox: the agent is editing options it doesn't know were clicked.
          const unseenAnswer = this.outbox.pending(ask.ownerAgentId).some((entry) => entry.askId === ask.id);
          if (patch.actions?.length && (patch.status ?? ask.status) === "in_progress" && !unseenAnswer) {
            patch.status = "open";
          }
          // Reopened by its owner: the old discussion was about what it asked then. Discuss starts a new one.
          const reopened = !OPEN_STATUSES.includes(ask.status) && patch.status !== undefined && OPEN_STATUSES.includes(patch.status);
          const unlink = reopened && ask.discussionAgentId ? { discussionAgentId: undefined, discussionWorkspaceId: undefined } : {};
          const updated = await this.store.update(ask.workspaceId, id, { ...patch, ...unlink, lastCall: callKey("update", args) });
          if (agentId !== ask.ownerAgentId && !ask.orphaned && patch.status && patch.status !== ask.status) {
            this.notify(ask, `[asks] ${ask.id} (${ask.title}) marked ${patch.status.replace("_", " ")} in a side chat.`);
          }
          return render(updated, paths.notes);
        }
        case "ask_resolve": {
          const { id, actionId, note } = ResolveInput.parse(args);
          const ask = this.find(workspaceId, agentId, id);
          this.checkStillWaiting(ask, agentId);
          const label = actionId ? ask.actions.find((action) => action.id === actionId)?.label : undefined;
          const outcome = { actionId, label, note, by: "agent" as const, at: new Date().toISOString() };
          const resolved = await this.store.update(ask.workspaceId, id, { status: "done", outcome, lastCall: callKey("resolve", args) });
          // A side chat (or any other agent) closing someone else's ask: the owner must hear about it.
          if (agentId !== ask.ownerAgentId && !ask.orphaned) {
            const choice = label ? `: ${label}` : "";
            const summary = note ? ` Summary: ${note}` : "";
            this.notify(ask, `[asks] ${ask.id} (${ask.title}) resolved in a side chat${choice}.${summary}`);
          }
          return render(resolved);
        }
        case "ask_list": {
          const { status, scope } = ListInput.parse(args);
          // An explainer in its own workspace also sees the ask it discusses.
          const linked = this.discussing(agentId).filter((ask) => ask.workspaceId !== workspaceId);
          // A lead sees its children's asks, which its panel shows too, so it doesn't file them again.
          const children = this.store.list().filter((ask) => ask.parentWorkspaceId === workspaceId);
          const asks = [...linked, ...children, ...this.store.list(workspaceId)]
            .filter((ask) => status === "all" || OPEN_STATUSES.includes(ask.status))
            .filter((ask) => scope === "workspace" || ask.ownerAgentId === agentId);
          return { text: asks.length ? asks.map(summary).join("\n") : "No asks." };
        }
        default:
          throw new Error(`Unknown tool ${name}`);
      }
    } catch (error) {
      const text = error instanceof z.ZodError ? z.prettifyError(error) : error instanceof Error ? error.message : String(error);
      return { text, isError: true };
    }
  }

  /** A human disposes of an ask from the UI. Returns whether the owning agent will be told. */
  async act(input: {
    workspaceId: string;
    id: string;
    verb: ActVerb;
    actionId?: string;
    note?: string;
    spoken?: boolean;
    images?: AskImage[];
  }): Promise<{ ask: Ask; notified: boolean }> {
    const ask = this.require(input.workspaceId, input.id);
    if (input.verb === "undo") return this.undo(ask);
    const note = input.note?.trim() || undefined;
    const images = input.images ?? [];
    const at = new Date().toISOString();
    const head = `[asks] ${ask.id} (${ask.title})`;
    const noted = note ? ` Note from the human: "${note}"` : "";
    let next: Ask;
    let message: string;
    let what: string;
    switch (input.verb) {
      case "action": {
        const action = ask.actions.find((candidate) => candidate.id === input.actionId);
        if (!action) throw new Error(`Ask ${ask.id} has no action ${input.actionId}`);
        if (action.kind === "open") throw new Error("Open actions run on the client");
        if (action.kind === "send") {
          // The card shows what you chose while the agent works on it.
          const outcome = { actionId: action.id, label: action.label, note, by: "human" as const, at };
          next = await this.store.update(ask.workspaceId, ask.id, { status: "in_progress", outcome });
          // Resolving drops the ask from the PR watcher, so a review request resolved here would never hear the approval.
          const watched = ask.subscribe && prUrlOf(ask) ? " If the PR then waits on someone other than the human (CI, a reviewer you requested), keep the ask in progress instead of resolving it: resolving ends its PR updates. If it waits on the human (a label, an approval, a merge only they can do), ask_update it with the action they need, which sets it back to open." : "";
          message = `${head} "${action.label}": ${action.prompt ?? action.label}.${noted} When it is done, call ask_resolve for ${ask.id}.${watched}`;
          what = `chose "${action.label}"`;
        } else {
          const outcome = { actionId: action.id, label: action.label, note, by: "human" as const, at };
          next = await this.store.update(ask.workspaceId, ask.id, { status: "done", outcome });
          message = `${head} resolved: ${action.label}.${noted}`;
          what = `chose "${action.label}"`;
        }
        break;
      }
      case "done":
        next = await this.store.update(ask.workspaceId, ask.id, { status: "done", outcome: { note, by: "human", at } });
        message = `${head} marked done by the human.${noted}`;
        what = "marked it done";
        break;
      case "drop":
        next = await this.store.update(ask.workspaceId, ask.id, { status: "dropped", outcome: { note, by: "human", at } });
        message = `${head} dropped by the human; do not pursue it.${noted}`;
        what = "dropped it";
        break;
      case "reply":
        if (!note && !images.length) throw new Error("A reply needs text or an image");
        // Answered, so the next move is the agent's: leave "waiting on you" now rather than when the agent gets to it.
        // New options from the agent set it back to open. A reply to an ask nobody waits on leaves its status alone.
        next = await this.store.update(
          ask.workspaceId,
          ask.id,
          ask.status === "open" ? { status: "in_progress", outcome: { note, by: "human", at } } : {},
        );
        message = note
          ? `${head} reply from the human: "${note}". Update or resolve ${ask.id} accordingly.${input.spoken ? ` They dictated it on the ask's card and hear ${ask.id} read aloud when it changes, not the chat: put your answer in its body's first sentences, in plain words that read well aloud, and keep its buttons current.` : ""}`
          : `${head} reply from the human: ${imagesText(images.length)}, attached. Update or resolve ${ask.id} accordingly.`;
        what = note ? `replied "${note}"` : `sent ${imagesText(images.length)}`;
        break;
      case "reopen":
        // Taken back from the owner: open again with the buttons it had, so the human answers it.
        checkInProgress(ask);
        next = await this.store.update(ask.workspaceId, ask.id, { status: "open" }, { byHuman: true });
        message = `${head}: the human took it over; leave it to them.`;
        what = "took it over";
        break;
      case "remind":
        checkInProgress(ask);
        if (ask.orphaned) throw new Error(`${ask.id}'s agent is gone, so nobody can be reminded; take it over instead`);
        // Not a change to the ask: its age stays, and the card says "Reminded" until the owner moves it.
        next = await this.store.update(ask.workspaceId, ask.id, { remindedAt: at, remindAnsweredAt: undefined }, { touch: false });
        message = `${head} shows nothing moving: update it or hand it back.`;
        what = "reminded you about it";
        break;
    }
    const told = this.tellDiscussion(ask, input.verb, input.actionId);
    // Images go to the owner only: an explainer is told about buttons, never the note they came with.
    const owner = ask.orphaned ? undefined : this.notify(ask, message, { images });
    const deliveryIds = [told, owner].flatMap((delivery) => (delivery ? [delivery.id] : []));
    const { status, outcome, remindedAt, remindAnsweredAt, waitingOn, takenAt, updatedAt } = ask;
    const prev = { status, outcome, remindedAt, remindAnsweredAt, waitingOn, takenAt, updatedAt };
    next = await this.store.update(ask.workspaceId, ask.id, { undo: { at, what, deliveryIds, prev } }, { touch: false });
    return { ask: next, notified: !ask.orphaned };
  }

  /** The human puts the ask off on the cards, or takes that back. Nobody is told, and its age and Undo stay. */
  async putOff(input: { workspaceId: string; id: string; putOff: boolean }): Promise<{ ask: Ask }> {
    const ask = this.require(input.workspaceId, input.id);
    const putOffAt = input.putOff ? (ask.putOffAt ?? new Date().toISOString()) : undefined;
    return { ask: await this.store.update(ask.workspaceId, ask.id, { putOffAt }, { touch: false }) };
  }

  /**
   * Takes the human's last act back: the ask is as it was. A message about it that has not gone out is dropped; an
   * agent that already got one is told, steered into its running turn when it can take that, to stop and undo what it
   * started. Returns whether anyone was told.
   */
  private async undo(ask: Ask): Promise<{ ask: Ask; notified: boolean }> {
    const { undo } = ask;
    if (!undo) throw new Error(`${ask.id} changed since, so there is nothing to undo`);
    if (Date.now() - Date.parse(undo.at) > UNDO_ACCEPT_MS) throw new Error(`Too late to undo ${ask.id}`);
    const delivered = this.outbox.cancel(undo.deliveryIds);
    const next = await this.store.restore(ask.workspaceId, ask.id);
    const status = next.status === "open" ? "it waits on the human again" : `it is ${next.status.replace("_", " ")} again`;
    for (const { agentId, workspaceId, askId } of delivered) {
      const text = `[asks] ${ask.id} (${ask.title}): the human undid their last answer (they ${undo.what}); ${status}. Stop anything you started for that answer and undo what you can.`;
      this.outbox.enqueue({ agentId, workspaceId, askId, text });
      void this.outbox.flush(agentId);
    }
    return { ask: next, notified: delivered.length > 0 };
  }

  /**
   * The human answered with a button, which may be in the explainer's workspace: the agent discussing the ask must
   * know, or it settles the ask a second time. No askId, so an explainer that is gone leaves the ask alone.
   */
  private tellDiscussion(ask: Ask, verb: ActVerb, actionId?: string): Delivery | undefined {
    const agentId = ask.discussionAgentId;
    if (!agentId || agentId === ask.ownerAgentId || !(verb === "action" || verb === "done" || verb === "drop")) return;
    const action = ask.actions.find((candidate) => candidate.id === actionId);
    const what = verb === "done" ? "marked it done" : verb === "drop" ? "dropped it" : `chose "${action?.label ?? actionId}"`;
    const told = ask.orphaned ? "Nobody else was told: the agent that raised it is gone." : "The main agent has been told.";
    const delivery = this.message(
      agentId,
      ask.discussionWorkspaceId ?? ask.workspaceId,
      `[asks] The human answered ${ask.id} (${ask.title}) with its buttons: they ${what}. ${told} Do not resolve or update ${ask.id}. Reply in one line.`,
    );
    void this.outbox.flush(agentId);
    return delivery;
  }

  /**
   * A discussion settles an ask only while it waits on the human. Once the human answered (a choice, or work handed
   * to the owner), another settle would overwrite the answer, tell the owner twice, or end the owner's PR updates.
   */
  private checkStillWaiting(ask: Ask, agentId: string): void {
    if (agentId !== ask.discussionAgentId || agentId === ask.ownerAgentId || ask.status === "open") return;
    const outcome = ask.outcome?.label ? `: ${ask.outcome.label}` : "";
    const holder = ask.orphaned ? "its agent is gone" : "the main agent has it";
    throw new Error(`${ask.id} no longer waits on the human (${ask.status.replace("_", " ")}${outcome}); ${holder}. Leave it as it is.`);
  }

  /** Queue a message for the ask's owner; it goes out once the owner is between turns. */
  notify(ask: Ask, text: string, { automated, images }: { automated?: boolean; images?: AskImage[] } = {}): Delivery {
    const delivery = this.outbox.enqueue({ agentId: ask.ownerAgentId, workspaceId: ask.workspaceId, askId: ask.id, text, automated, images });
    void this.outbox.flush(ask.ownerAgentId);
    return delivery;
  }

  /**
   * The owner ended a turn holding in-progress asks that wait on nobody else: one reminder per change of each.
   * A reminder the owner got and let pass without changing the ask lets the human remind it again; the second one
   * hands the ask back to the human.
   */
  async remindStuck(agentId: string, workspaceId: string, quietTurns = false): Promise<void> {
    const at = new Date().toISOString();
    // A reminder still waiting in the outbox has not reached this turn, so the turn did not let it pass.
    if (!this.outbox.pending(agentId).length) {
      const passed = this.store.list(workspaceId).filter((ask) => ask.ownerAgentId === agentId && ignoredReminder(ask));
      for (const ask of passed) {
        const ignored = (ask.ignoredReminders ?? 0) + 1;
        if (ignored < IGNORED_REMINDERS_LIMIT) {
          await this.store.update(workspaceId, ask.id, { remindAnsweredAt: at, ignoredReminders: ignored }, { touch: false });
          continue;
        }
        const handed = await this.store.update(workspaceId, ask.id, { status: "open" });
        this.notify(handed, `[asks] ${ask.id} (${ask.title}): ${IGNORED_REMINDERS_LIMIT} reminders went unanswered, so the human has it again; leave it to them.`, {
          automated: true,
        });
      }
    }
    const stuck = this.store.list(workspaceId).filter((ask) => ask.ownerAgentId === agentId && needsReminder(ask));
    if (!stuck.length) return;
    for (const ask of stuck) await this.store.update(workspaceId, ask.id, { remindedAt: at }, { touch: false });
    this.message(agentId, workspaceId, stuckReminder(stuck, quietTurns), { automated: true });
  }

  /** Hand the owner's in-progress asks back to the human: it is gone, so nobody is working on them. Silent: archiving the agent was the human's act. */
  async releaseOwner(agentId: string): Promise<Ask[]> {
    const held = this.store.list().filter((ask) => ask.ownerAgentId === agentId && ask.status === "in_progress");
    return Promise.all(held.map((ask) => this.store.update(ask.workspaceId, ask.id, { status: "open" }, { byHuman: true })));
  }

  /** Reopen in-progress asks whose owner is not running and has left them untouched for a day. */
  async reopenStale(isRunning: (agentId: string) => Promise<boolean>, now = new Date()): Promise<Ask[]> {
    const running = new Map<string, boolean>();
    const reopened: Ask[] = [];
    for (const ask of this.store.list()) {
      if (ask.status !== "in_progress") continue;
      if (!running.has(ask.ownerAgentId)) running.set(ask.ownerAgentId, await isRunning(ask.ownerAgentId).catch(() => true));
      if (isStale(ask, now, running.get(ask.ownerAgentId)!))
        reopened.push(await this.store.update(ask.workspaceId, ask.id, { status: "open" }));
    }
    return reopened;
  }

  /** Queue a message about asks in general. The same text already waiting is not queued twice. */
  message(
    agentId: string,
    workspaceId: string,
    text: string,
    { automated }: { automated?: boolean } = {},
  ): Delivery | undefined {
    if (this.outbox.pending(agentId).some((entry) => entry.text === text)) return;
    return this.outbox.enqueue({ agentId, workspaceId, text, automated });
  }

  /** The human asks an agent to bring its asks up to date. Returns whether it went out now (steered into a running turn when possible) or waits for the turn to end. */
  async refresh(agentId: string): Promise<{ sent: boolean }> {
    const workspaceId = await this.workspaceOf(agentId);
    if (!workspaceId) throw new Error(`Agent ${agentId} has no workspace`);
    this.message(agentId, workspaceId, REFRESH);
    await this.outbox.flush(agentId);
    return { sent: this.outbox.pending(agentId).length === 0 };
  }

  /**
   * Requested changes the human holds back: an ask whose button starts the work, owned by the PR ask's agent.
   * One per round: a closed one comes back only when `newRound` (the review moved into changes requested again).
   */
  async raiseReview(prAsk: Ask, pr: PrState, { newRound }: { newRound: boolean }): Promise<Ask | null> {
    const raised = this.store
      .list(prAsk.workspaceId)
      // Another or a gone owner's ask can't take the work, so the button must reach this owner.
      .filter((ask) => ask.heldReview && ask.ownerAgentId === prAsk.ownerAgentId && !ask.orphaned && prUrlOf(ask) === pr.url);
    const open = raised.find((ask) => OPEN_STATUSES.includes(ask.status));
    if (open) return open;
    if (raised.length && !newRound) return null;
    const title = `Address review comments on PR #${pr.number}`;
    return this.store.create({
      heldReview: true,
      workspaceId: prAsk.workspaceId,
      ownerAgentId: prAsk.ownerAgentId,
      kind: "followup",
      title,
      body: `A reviewer requested changes on PR #${pr.number}. The agent has not been told: it starts on them when you press **Address review comments**, and asks you separately about any comment that needs your call.`,
      links: [{ label: `PR #${pr.number}`, url: pr.url }],
      actions: [
        {
          label: "Address review comments",
          kind: "send",
          // The held-review rule in the instructions leaves the follow-through to this prompt, to fit Claude Code's cut.
          prompt: addressReviewPrompt(pr, prAsk.id),
        },
      ],
    });
  }

  private async create(
    workspaceId: string,
    agentId: string,
    input: z.output<typeof CreateInput>,
    lastCall: string,
    parentWorkspaceId: string | null,
  ): Promise<Ask> {
    checkActions(input.actions);
    checkNotBundled(input.title, input.actions.map((action) => action.label));
    if (input.kind === "decision" && input.actions.filter((action) => action.kind === "resolve").length < 2) {
      throw new Error('A decision needs at least two "resolve" actions, one per option');
    }
    checkHasButtons(input.kind, input.actions);
    const ask: NewAsk = { ...input, workspaceId, ownerAgentId: agentId, lastCall, ...(parentWorkspaceId ? { parentWorkspaceId } : {}) };
    if (!parentWorkspaceId) return this.store.create(ask);
    // Both panels list it, so its id must be new in both: A4 here can't sit beside the parent's own A4.
    const parentLast = this.store.lastId(parentWorkspaceId);
    if (parentLast) await this.store.reserveAfter(workspaceId, parentLast);
    const created = await this.store.create(ask);
    await this.store.reserveAfter(parentWorkspaceId, created.id);
    return created;
  }

  /**
   * Refuses buttons that cannot work on a PR that waits for a review: a merge the human cannot perform or that waits on
   * an approval nobody was asked for, a review from Copilot or the author. Agents offered both despite the instructions. Read live, since the watcher's snapshot may be
   * minutes old or missing. When gh fails the ask goes through.
   */
  private async checkReviewButtons(ask: Pick<Ask, "kind" | "links">, actions: readonly z.output<typeof ActionInput>[]): Promise<void> {
    const url = prUrlOf(ask);
    if (!this.prReview || !url || !isPrMove(ask, actions)) return;
    let pr: Awaited<ReturnType<PrReviewOf>>;
    try {
      pr = await this.prReview(url);
    } catch (error) {
      console.error(`[asks] could not read the review state of ${url}`, error instanceof Error ? error.message : error);
      return;
    }
    const problem = reviewButtonsProblem(pr, actions);
    if (problem) throw new Error(reviewButtonsRefusal(pr, problem));
  }

  /** A failed check never blocks the ask: the body goes through as written. */
  private async paths(workspaceId: string, body: string | undefined): Promise<{ body: string | undefined; notes: string[] }> {
    if (!body) return { body, notes: [] };
    try {
      return await this.checkPaths(workspaceId, body);
    } catch (error) {
      console.error("[asks] could not check file paths", error);
      return { body, notes: [] };
    }
  }

  /** Ids a reply may name to show its wait is recorded: the workspace's open asks, and the open ask the agent explains. */
  openAskIds(agentId: string, workspaceId: string): Set<string> {
    return new Set(
      [...this.store.list(workspaceId), ...this.discussing(agentId)]
        .filter((ask) => OPEN_STATUSES.includes(ask.status))
        .map((ask) => ask.id),
    );
  }

  /** The discussion agent is archived: its asks drop the link, so their cards stop pointing at it and Discuss starts afresh. */
  async endDiscussion(agentId: string): Promise<Ask[]> {
    return Promise.all(
      this.discussing(agentId).map((ask) =>
        this.store.update(ask.workspaceId, ask.id, { discussionAgentId: undefined, discussionWorkspaceId: undefined }, { touch: false }),
      ),
    );
  }

  /** Asks this agent was opened to discuss, in any workspace. */
  discussing(agentId: string): Ask[] {
    return this.store.list().filter((ask) => ask.discussionAgentId === agentId);
  }

  /**
   * The ask an agent's call names. The one it was opened to discuss comes first, wherever it lives: an explainer works
   * from a workspace of its own. Only that link reaches across workspaces.
   */
  private find(workspaceId: string, agentId: string, id: string): Ask {
    return this.discussing(agentId).find((ask) => ask.id === id) ?? this.require(workspaceId, id);
  }

  private require(workspaceId: string, id: string): Ask {
    const ask = this.store.get(workspaceId, id);
    if (!ask) throw new Error(`No ask ${id} in this workspace`);
    return ask;
  }
}

function checkActions(actions: z.output<typeof ActionInput>[]): void {
  for (const action of actions) {
    if (action.kind === "open" && !action.url) throw new Error(`Action "${action.label}" is "open" but has no url`);
  }
  if (actions.filter((action) => action.recommended).length > 1) throw new Error("Recommend at most one action");
}

/**
 * A PR, follow-up or action ask is a move for the human: with no button they can only reply, and the work waits on a
 * chat message they have to write. "Keep" (a resolve action) is the way out for one that only informs.
 */
function checkHasButtons(kind: Ask["kind"], actions: readonly z.output<typeof ActionInput>[]): void {
  if (!["pr", "followup", "action"].includes(kind) || actions.length > 0) return;
  throw new Error(
    `A ${kind} ask needs at least one button, or the human can only reply. Nothing was saved. ` +
      `Add a "send" action for the move (PR: "Merge when green" with prompt "Merge PR #N with squash once checks pass", or the repo's delivery move; follow-up: the instruction that starts the work), ` +
      `or a "resolve" action such as "Keep" when it only informs.`,
  );
}

function checkInProgress(ask: Ask): void {
  if (ask.status !== "in_progress") throw new Error(`${ask.id} is not in progress (${ask.status.replace("_", " ")})`);
}

function summary(ask: Ask): string {
  return `${ask.id} [${ask.status}] ${ask.kind}: ${ask.title}`;
}

function render(ask: Ask, notes: string[] = []): ToolResult {
  const actions = ask.actions.map((action) => `${action.id} ${action.kind} "${action.label}"`).join(", ");
  const paths = notes.length ? `\nfile paths: ${notes.join(" ")}` : "";
  return { text: `${summary(ask)}${actions ? `\nactions: ${actions}` : ""}${paths}`, ask: { workspaceId: ask.workspaceId, id: ask.id } };
}
