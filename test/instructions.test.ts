import { describe, expect, it } from "vitest";
import { ASK_FREQUENCIES, instructions } from "../shared/instructions";
import { agentSettings } from "../shared/settings";

describe("agent instructions", () => {
  it("keeps the follow-up rule on Default and adds a rule on More", () => {
    const base = instructions();
    expect(instructions({ frequency: "default" })).toBe(base);
    expect(base).toContain("Follow-ups count even when nothing blocks you");
    expect(instructions({ frequency: "more" })).toContain("Follow-ups count even when nothing blocks you");
    expect(instructions({ frequency: "more" })).toContain("When unsure, ask, even about small choices.");
  });

  it("swaps the follow-up rule for an ask-less rule on Fewer", () => {
    const fewer = instructions({ frequency: "fewer" });
    expect(fewer).not.toContain("Follow-ups count");
    expect(fewer).toContain("Ask less: only when you're blocked");
    expect(fewer).toContain("the assumptions ask stays");
    // Only that line changes.
    const others = (text: string) => text.split("\n").filter((line) => !line.startsWith("- Follow-ups") && !line.startsWith("- Ask less"));
    expect(others(fewer)).toEqual(others(instructions()));
  });

  it("lets one approval cover every step of its goal, hard stops still apply", () => {
    for (const frequency of ASK_FREQUENCIES)
      for (const actOnReviewChanges of [true, false]) {
        const rules = instructions({ frequency, actOnReviewChanges });
        expect(rules).toContain("Merge, deploy, delete, publish, spend wait for a click");
        expect(rules).toContain("its prompt and the ask body list them all");
        expect(rules).toContain("approves them all: never write that a step needs separate approval");
        expect(rules).toContain("quote the approval verbatim to subagents");
        expect(rules).toContain("A click never overrides the hard stops: the review stop, red CI, a blocking label");
        expect(rules).toContain("Start once #12 is merged");
      }
  });

  // A casteo session raised 22 asks in 1.5 days: 10 of 13 decisions confirmed the agent's own pick, each of 6 stacked
  // PRs got its own QA and merge ask, and steps the owner had approved got a new ask when a permission check blocked them.
  const variants = ASK_FREQUENCIES.flatMap((frequency) => [true, false].map((actOnReviewChanges) => instructions({ frequency, actOnReviewChanges })));

  it("decides reversible choices with a clear pick and lists them in one closing ask, in every variant", () => {
    for (const rules of variants) {
      const line = rules.split("\n").find((candidate) => candidate.startsWith("- Reversible choice with a clear pick, not one the human kept:"));
      expect(line, "the reversible-choice line").toBeDefined();
      // A review ask: a decision needs two resolves. Open from the first pick, so its id stops the nudge.
      expect(line).toContain('decide it, go on, add it to one review ask "Assumptions I made"');
      // "Keep them" closes it; a later pick must reopen it or the human never sees it.
      expect(line).toContain('(update it, reopen if resolved; resolve "Keep them"; a reply overturns one)');
      expect(line).toContain("Ask first only with no clear pick, or for what can't be undone or leaves the repo");
    }
  });

  it("gives a stack of PRs one ask whose click runs the repo's own move on each, naming no process, in every variant", () => {
    for (const rules of variants) {
      const line = rules.split("\n").find((candidate) => candidate.startsWith("  - Several PRs through one process (a stack)"));
      expect(line, "the stack line").toBeDefined();
      // The watcher follows the first PR link only.
      expect(line).toContain("one ask, PR URLs in links (next unmerged first)");
      expect(line).toContain(`one send action ("Deliver all in order") running that process's move on each`);
      expect(line).toContain("Its click approves every PR's move: stop only at that process's stops and the hard stops");
      expect(line).toContain("re-ask only if a PR's diff changed in substance (a conflict fix changing logic), not for a rebase");
      // Every project's delivery process differs: the rule names none of its steps.
      expect(line).not.toMatch(/\bQA\b|retarget|merge main|deploy/i);
      // It sits under the PR rule, before the review stop it defers to.
      const lines = rules.split("\n");
      expect(lines.indexOf(line!)).toBe(lines.findIndex((candidate) => candidate.startsWith("- PRs:")) + 1);
    }
  });

  it("reports a step blocked by a permission check instead of asking again, in every variant", () => {
    for (const rules of variants) {
      // Naming the approved ask's id keeps the turn-end nudge from asking for a new one.
      expect(rules).toContain("- A tool or permission check blocks an approved step: name that ask's id in status and reply, do other work; no new ask.");
      // A body-only ask_update leaves an in-progress ask hidden: reopening shows the command.
      expect(rules).toContain("Nothing else can move: reopen it with the exact command to run.");
    }
  });

  it("defaults a missing settings document to Default", () => {
    expect(agentSettings.schema.parse({})).toEqual({ frequency: "default" });
  });
});

describe("nudge classifier prompts", async () => {
  const { CLASSIFIER_PROMPT, CLASSIFIER_PROMPTS, FEWER_CLASSIFIER_PROMPT } = await import("../server/nudge");

  it("counts mentioned further work as a miss only outside Fewer", () => {
    expect(CLASSIFIER_PROMPT).toContain("that is a follow-up for the human to approve");
    expect(FEWER_CLASSIFIER_PROMPT).not.toContain("follow-up for the human to approve");
    expect(FEWER_CLASSIFIER_PROMPT).toContain("doesn't count");
    expect(CLASSIFIER_PROMPTS.has(CLASSIFIER_PROMPT) && CLASSIFIER_PROMPTS.has(FEWER_CLASSIFIER_PROMPT)).toBe(true);
  });
});
