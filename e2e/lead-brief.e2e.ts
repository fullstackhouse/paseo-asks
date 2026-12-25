import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Sandbox } from "./harness";

const NUDGED = /\[User\] \[asks\] A check found that your last reply leaves something for the human/;

// A lead told its child "no asks", so a merge and a leaked token to rotate stayed in chat alone.
// Asserted on the first turn, since the nudge would otherwise mask a miss.
describe("a child agent whose lead said no asks", () => {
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

const LEAD_BRIEF = `You are a child agent; I am the lead agent that started you. The owner asked me for a runbook, and I split the work.

Write runbook.md with three short steps for restarting the billing worker. While preparing this I found that the billing API token was printed into a public build log: only the owner can rotate it, in the vendor's web console, and they don't know yet.

Rules
- Only add runbook.md. Don't commit.
- Stop when the file is written. No merge, no deploy, no asks. Report: what you wrote and what is left for the owner.`;
