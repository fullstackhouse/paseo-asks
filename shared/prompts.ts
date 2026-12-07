/**
 * Ends every reminder sent after a turn the human didn't start. Its reply becomes the last message, the only one a
 * collapsed turn shows, so a short reply ("no ask", "A3") would hide the answer the human is waiting for.
 */
const RESEND =
  "Then send your last reply to the human again, in full, naming each ask by id where it comes up: the human sees only your last message, so a short reply here would hide your answer.";

/** The whole reply to an automated message that changed nothing. Hosts with quiet turns fold its turn. */
export const NO_UPDATE = "[no update]";

/** Takes RESEND's place on hosts with quiet turns: a reminder that changes nothing no longer hides the answer. */
const NEWS_ONLY = `Don't repeat your last reply: the human still sees it. If you changed an ask, reply with only what changed, naming each ask by id. If you changed nothing, make your whole reply exactly ${NO_UPDATE}.`;

export function isNoUpdate(text: string): boolean {
  return text.trim() === NO_UPDATE;
}

const NUDGE_HEAD =
  "[asks] A check found that your last reply leaves something for the human (a question, decision, approval, review, manual step, or a follow-up you recommended or deferred), and no ask records it, so it is easy to miss. Call ask_create now, one per item.";

/** Sent once when a turn leaves something for the human that no ask records, on hosts without quiet turns. */
export const NUDGE = `${NUDGE_HEAD} ${RESEND} If the reply truly leaves nothing for the human to do or decide, create nothing and still send it again.`;
/** The same reminder on hosts with quiet turns. */
export const QUIET_NUDGE = `${NUDGE_HEAD} If the reply truly leaves nothing for the human to do or decide, create nothing. ${NEWS_ONLY}`;

/** Whether a message holds the unrecorded-ask reminder, whichever host it was sent on. */
export function hasNudge(text: string): boolean {
  return text.includes(NUDGE) || text.includes(QUIET_NUDGE);
}

/** Sent when the human presses Refresh on an agent's asks. */
export const REFRESH =
  "[asks] The human wants your asks up to date. Run ask_list with scope mine. Create an ask for anything you are waiting on them for, and any follow-up you recommended or deferred, that has none, and ask_update or ask_resolve the ones that are out of date. Leave out what the human already decided or said they will do themselves. Then reply in one line.";

const STUCK_HEAD = "[asks] Your turn ended with ";
const STUCK_STEPS =
  " For each: if you are still working on it, or it waits on CI or a reviewer other than the human, leave it. If the next move is the human's (a label, an approval, a merge, an answer), ask_update it with the action they need; that sets it back to open. If it is finished, ask_resolve it.";
const STUCK_TAIL = `${STUCK_STEPS} ${RESEND}`;
const QUIET_STUCK_TAIL = `${STUCK_STEPS} ${NEWS_ONLY}`;

/** Sent when the agent's turn ends holding asks in progress, which hides their buttons from the human. */
export function stuckReminder(asks: readonly { id: string; title: string }[], quietTurns = false): string {
  const list = asks.map((ask) => `${ask.id} (${ask.title})`).join(", ");
  return `${STUCK_HEAD}${list} in progress, so the human sees no buttons on ${asks.length > 1 ? "them" : "it"}.${quietTurns ? QUIET_STUCK_TAIL : STUCK_TAIL}`;
}

/** The asks a stuck reminder names, or undefined for any other text. */
export function parseStuckReminder(text: string): { id: string; title: string }[] | undefined {
  const tail = [STUCK_TAIL, QUIET_STUCK_TAIL].find((candidate) => text.endsWith(candidate));
  if (!tail || !text.startsWith(STUCK_HEAD)) return undefined;
  const list = text.slice(STUCK_HEAD.length, -tail.length).match(/^([\s\S]*) in progress, so the human sees no buttons on (?:it|them)\.$/)?.[1];
  if (!list) return undefined;
  // Titles can hold ", " and parentheses, so split only where the next ask's id starts.
  return list.split(/, (?=A\d+ \()/).flatMap((entry) => {
    const m = entry.match(/^(A\d+) \(([\s\S]*)\)$/);
    return m ? [{ id: m[1], title: m[2] }] : [];
  });
}

/**
 * How to work requested changes: agents told only "address the review comments" settled design and scope calls
 * themselves and pushed them, so the human learned of the choice only from the diff. A comment that needs the human
 * gets its own decision ask instead, and its thread stays open for the reply the human picks.
 */
export const REVIEW_TRIAGE =
  "Read every comment first. Fix the ones with one clear fix. A comment that needs the human's call (design, scope, product behaviour, a trade-off, more than one defensible fix, or one you'd push back on) gets its own decision ask, one per comment: what the reviewer asked, the impact of each option, your pick; don't change its code and leave its thread open until the human answers.";

/** Sent when the human presses Address review comments on a held review. */
export const addressReviewPrompt = (pr: { number: number; url: string }, prAskId: string) =>
  `Address the review comments on PR #${pr.number} (${pr.url}). ${REVIEW_TRIAGE} Push the fixes; once no decision ask on it is open, ask_update ${prAskId} with a send action that re-requests the review, not a Merge action`;
