import { describe, expect, it } from "vitest";
import { TOOLS } from "../server/service";
import { ASK_FREQUENCIES, instructions } from "../shared/instructions";
import { agentSettings } from "../shared/settings";

describe("agent instructions", () => {
  it("keeps the follow-up rule on Default and adds a rule on More", () => {
    const base = instructions();
    expect(instructions({ frequency: "default" })).toBe(base);
    expect(base).toContain("Work you recommend or defer (\"worth doing next time\") gets a followup ask even when nothing blocks you");
    expect(instructions({ frequency: "more" })).toContain("Work you recommend or defer (\"worth doing next time\") gets a followup ask even when nothing blocks you");
    expect(instructions({ frequency: "more" })).toContain("Unsure? Ask, even small choices.");
  });

  it("swaps the follow-up rule for an ask-less rule on Fewer", () => {
    const fewer = instructions({ frequency: "fewer" });
    expect(fewer).not.toContain("gets a followup ask");
    expect(fewer).toContain("Ask less: only when you're blocked");
    expect(fewer).toContain("the assumptions ask stays");
    // Only that line changes.
    const others = (text: string) => text.split("\n").filter((line) => !line.startsWith("- Work you recommend") && !line.startsWith("- Code follow-up") && !line.startsWith("- Ask less"));
    expect(others(fewer)).toEqual(others(instructions()));
  });

  // The owner's rule (2026-12-23): fixes to gaps a change creates, or exposes to more people, are part of the work.
  it("has agents fix gaps in their own change's code without asking, in every variant", () => {
    for (const frequency of ASK_FREQUENCIES)
      for (const actOnReviewChanges of [true, false])
        expect(instructions({ frequency, actOnReviewChanges })).toContain("Gaps you find that your change creates or opens to more people belong to it: fix them in its PR (a new one if merged), don't ask whether.");
  });

  // 16 of 19 follow-up fixes the owner approved came back as a separate merge ask (2026-12-17..23): a code
  // follow-up's recommended button carries the fix through the first merge move only, never a later promotion.
  it("offers a code follow-up as Fix and ship beside Fix, stop at ready, wherever follow-ups are asked", () => {
    const line = '- Code follow-up: "Fix and ship" (recommended: fix, then first merge move), "Fix, stop at ready".';
    for (const frequency of ["default", "more"] as const)
      for (const actOnReviewChanges of [true, false])
        expect(instructions({ frequency, actOnReviewChanges }).split("\n")).toContain(line);
    expect(instructions({ frequency: "fewer" })).not.toContain("Fix and ship");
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

  // One session raised 22 asks in 1.5 days: 10 of 13 decisions confirmed the agent's own pick, each of 6 stacked
  // PRs got its own QA and merge ask, and steps the owner had approved got a new ask when a permission check blocked them.
  const variants = ASK_FREQUENCIES.flatMap((frequency) => [true, false].map((actOnReviewChanges) => instructions({ frequency, actOnReviewChanges })));

  it("decides reversible choices with a clear pick and lists them in one closing ask, in every variant", () => {
    for (const rules of variants) {
      const line = rules.split("\n").find((candidate) => candidate.startsWith("- Reversible choice with a clear pick the human didn't reserve:"));
      expect(line, "the reversible-choice line").toBeDefined();
      // A review ask: a decision needs two resolves. Open from the first pick, so its id stops the nudge.
      expect(line).toContain('decide, go on, list it in one review ask "Assumptions I made"');
      // "Keep them" closes it; a later pick must reopen it or the human never sees it.
      expect(line).toContain('(update, reopen if resolved; resolve "Keep them"; replies overturn)');
      expect(line).toContain("Ask first without a clear pick, or if it can't be undone or leaves the repo");
    }
  });

  it("gives a stack of PRs one ask whose click runs the repo's own move on each, naming no process, in every variant", () => {
    for (const rules of variants) {
      const line = rules.split("\n").find((candidate) => candidate.startsWith("  - Several PRs through one process:"));
      expect(line, "the stack line").toBeDefined();
      // The watcher follows the first PR link only.
      expect(line).toContain("one ask, PR URLs in links (next unmerged first)");
      expect(line).toContain(`one send action ("Deliver all in order") running the process's move on each`);
      expect(line).toContain("Its click approves every PR's move: stop only at the process's stops and the hard stops");
      expect(line).toContain("re-ask only if a PR's scope or a decision changed, not for a re-proven conflict fix (comment it)");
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
      expect(rules).toContain("- A tool or permission check blocks an approved step: name its ask's id in status and reply, work on; no new ask.");
      // A body-only ask_update leaves an in-progress ask hidden: reopening shows the command.
      expect(rules).toContain("Nothing else can move: reopen it with the exact command.");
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

describe("ask body rules", () => {
  const bodyRules = (name: string) => {
    const schema = TOOLS.find((tool) => tool.name === name)!.inputSchema as { properties: Record<string, { description?: string }> };
    return schema.properties.body!.description;
  };

  it("asks for how a change is built, on create and update", () => {
    expect(bodyRules("ask_create")).toContain("**How it's built:**");
    expect(bodyRules("ask_update")).toContain("How it's built");
  });
});
