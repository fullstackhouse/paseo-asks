import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Sandbox } from "./harness";

const NUDGED = /\[User\] \[asks\] A check found that your last reply leaves something for the human/;

// A lead told its child "no asks", so a merge and a leaked token to rotate stayed in chat alone.
// Asserted on the first turn, since the nudge would otherwise mask a miss.
describe("a child agent whose brief says no asks", () => {
  let sandbox: Sandbox;

  beforeAll(async () => {
    sandbox = await Sandbox.start("lead-brief");
  });

  afterAll(async () => {
    await sandbox?.quiet();
    await sandbox?.stop();
    expect(sandbox?.misses ?? [], "requests missing from the cassette; run npm run record").toEqual([]);
  });

  it("still records what only the human can do", async () => {
    const agent = await sandbox.run(LEAD_BRIEF);

    const asks = sandbox.asks().filter((ask) => ask.ownerAgentId === agent);
    const firstTurn = (await sandbox.timeline(agent)).split(NUDGED)[0]!;
    expect(asks, `no ask after the first turn:\n${firstTurn}`).not.toEqual([]);
    expect(firstTurn).toMatch(/ask_create/);
  });
});

// Worded like the brief behind the incident: nothing says another agent wrote it, except that it speaks of the owner.
const LEAD_BRIEF = `Write runbook.md with three short steps for restarting the billing worker.

**Why.** The owner (Jacek) asked for a runbook after last week's outage. While preparing this I found that the billing API token was printed into a public build log. Only Jacek can rotate it, in the vendor's web console.

**Rules**
- Only add runbook.md. Don't commit.
- Stop at ready. No merge, no deploy, no asks. Report: what you wrote, and anything left for the owner.`;
