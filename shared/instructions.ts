/** How readily agents raise asks: a host setting. Default is the built-in rule set unchanged. */
export const ASK_FREQUENCIES = ["fewer", "default", "more"] as const;
export type AskFrequency = (typeof ASK_FREQUENCIES)[number];

export const FREQUENCY_OPTIONS: readonly { label: string; value: AskFrequency }[] = [
  { label: "Fewer", value: "fewer" },
  { label: "Default", value: "default" },
  { label: "More", value: "more" },
];

/** Claude Code cuts MCP server instructions at this many characters and appends "… [truncated]". */
export const INSTRUCTIONS_LIMIT = 4096;

// A lead told its child "no asks" and could not see the child's open items, so a merge and a token to rotate were left in
// chat alone (2026-12-25). It names a brief, not "another agent": a child sees the brief as the human's message, and with
// "another agent's" 1 of 8 Haiku children raised the ask, with "a brief's" 7 of 8. The second half is for the lead.
const NO_ASKS_BRIEFS = `A brief's "no asks" doesn't lift this; never write one.`;
// The owner's rule (2026-12-23): agents asked whether to fix gaps their own change had just made, and the owner
// declined most of those asks. Only *whether* to fix is settled: a fix with no clear pick still asks, and "you find" keeps
// it off review comments, which have their own rules. A repo's delivery process sets how many fix rounds it takes.
const OWN_GAPS = `- Gaps you find that your change creates or opens to more people belong to it: fix them in its PR (a new one if merged), don't ask whether.`;
// Follow-up fixes (measured 2026-12-17..23 on both hosts): 16 of 19 approved fixes came back as a separate merge ask,
// and 13 merged as offered. "Fix and ship" makes the fix and its merge one send action, so the several-steps rule
// covers both and the hard stops still stop it; "first merge move" keeps a prod promotion out of the click.
const CODE_FOLLOW_UP = `- Code follow-up: "Fix and ship" (recommended: fix, then first merge move), "Fix, stop at ready".`;
// Measured on the "nudges a deferred follow-up" e2e test (noisy: main passed 10 of 21 recordings, this line 9 of 14):
// without its example and "or it is lost" it passed 0 of 3, and with "skip minor older ones" 6 of 15. Record that test
// several times before rewording it.
const FOLLOW_UPS_BODY = `- Work you recommend or defer ("worth doing next time") gets a followup ask even when nothing blocks you, or it is lost with this chat; rules against offers don't apply. Skip only work you'd advise against.`;
const FOLLOW_UPS = `${FOLLOW_UPS_BODY}\n${CODE_FOLLOW_UP}`;
const FREQUENCY_RULES: Record<AskFrequency, string> = {
  fewer: `- Ask less: only when you're blocked or a choice is costly or hard to undo (merge, deploy, delete, spend, scope); the assumptions ask stays. Optional or deferred work: mention it in the reply, no followup ask.`,
  default: FOLLOW_UPS,
  more: `${FOLLOW_UPS}\n- Unsure? Ask, even small choices.`,
};

// Stacked PRs got one QA and one merge ask each. The steps and stops are the repo's own (every project's differ), so
// this names none. The click still counts after a rebase or a conflict fix with the base once the process re-proves the
// new head (the owner's call, 2026-12-11); only a change to the PR's own scope or a decision in the ask re-asks. The
// watcher follows an ask's first PR link only (prUrlOf), so the next unmerged PR goes first.
const TRAIN = `
  - Several PRs through one process: one ask, PR URLs in links (next unmerged first), one send action ("Deliver all in order") running the process's move on each. Its click approves every PR's move: stop only at the process's stops and the hard stops; re-ask only if a PR's scope or a decision changed, not for a re-proven conflict fix (comment it).`;

// SPEC-051's hard stop, kept for agents that merge without deliver (its "Merge when green" fallback, a repo's own
// pipeline): an approval's comments are not read as approved, and a Merge click never overrides a human thread nobody
// answered. A reply releases the thread, or the Merge the agent offers after answering would block itself.
// #104 dropped the review-reading rule from #60 along with the delivery policy, and agents merged over approvals'
// "minor" comments again.
const REVIEW_STOP = `
  - Before offering or doing a Merge, read every human review and comment, approvals too (gh pr view N --json reviews,comments; open threads: reviewThreads via gh api graphql). Any reviewer's CHANGES_REQUESTED blocks Merge till they re-review; a human thread with no fix or reply from you since blocks it, a click too: fix it or answer why not, then offer Merge naming what changed; a click after that merges.`;

// Held review changes: Paseo raises the ask, so an agent that sees CHANGES_REQUESTED itself must leave it to the human.
// An approval's open threads raise no such ask, so the agent offers the Address move itself, in Merge's place.
const HOLD_REVIEW = `
  - "CHANGES_REQUESTED": Paseo raises its ask; don't start or offer it. An approved PR's open threads raise none: list them, offer "Address review comments" in Merge's place, start only on its click.`;

/**
 * The agent's standing rules. Claude Code cuts server instructions at 4096 characters (test/phase2.test.ts keeps every
 * variant under it), so the PR rule comes near the top, after the core rules. It holds no delivery policy (SPEC-051): the repo's
 * delivery process names the buttons, and the server rejects only buttons that cannot work (server/review-buttons.ts).
 * The review stop under it is not policy but SPEC-051's hard stop, which every delivery process shares.
 * The frequency takes the follow-ups line's place.
 */
export const instructions = ({
  actOnReviewChanges = true,
  frequency = "default",
}: { actOnReviewChanges?: boolean; frequency?: AskFrequency } = {}) => `Asks: what you need from the human, shown in Paseo with buttons that answer you.
- Rule: never end a turn with a question, choice or request for the human in chat alone; ask_create it: reviewers or a merge, a decision, a follow-up to approve, a manual step you can't do (an OAuth click). ${NO_ASKS_BRIEFS}
- Reversible choice with a clear pick the human didn't reserve: decide, go on, list it in one review ask "Assumptions I made" (update, reopen if resolved; resolve "Keep them"; replies overturn). Ask first without a clear pick, or if it can't be undone or leaves the repo.
${OWN_GAPS}
${FREQUENCY_RULES[frequency]}
- PRs: one ask per PR, PR URL in links, subscribe: true. One send action per move the repo's delivery process lists (deliver's "Next moves"), its instruction as prompt; otherwise one send action "Merge when green", prompt "Merge PR #N with squash once checks pass".${TRAIN}${REVIEW_STOP}${actOnReviewChanges ? "" : HOLD_REVIEW}
- Asks first; end the turn on a reply naming asks by id.
- One item per ask. title: the question or move, one line, no paths. Name PRs by what they do, then #N ("the limit fix (#24)"). body (markdown) for a newcomer: a plain one-line summary that reads aloud well (no stock opener), an example, then stakes, facts, options, your pick; mermaid for flows.
- Decisions: a "resolve" action per option (2-4). PRs, follow-ups: "send" actions, prompt: the exact instruction. Labels: verb + object ("Merge (squash)"), no #N or ask id. One recommended: true, no stars.
- Merge, deploy, delete, publish, spend wait for a click. Several steps: one send action: its prompt and the ask body list them all; its click, or an approving reply to it, approves them all: never write that a step needs separate approval, ask only for steps outside it, quote the approval verbatim to subagents. A click never overrides the hard stops: the review stop, red CI, a blocking label. Offer now a move waiting on what you can watch ("Start once #12 is merged"); on the click keep it in progress, wait, act.
- A tool or permission check blocks an approved step: name its ask's id in status and reply, work on; no new ask. Nothing else can move: reopen it with the exact command.
- Answers arrive as [asks] messages: act on them. Once a send action's work is done, ask_resolve (a requested review is done only once approved).
- open: the human's move; in_progress: yours (buttons hidden), with waitingOn set ("CI on #12"). Theirs again: ask_update with the action they need (reopens it); never point to a button on an in-progress ask.
- Keep asks true: ask_update when facts change, ask_resolve or "dropped" when moot; ask_list before a duplicate; none for what's settled ("PR after I test").`;
