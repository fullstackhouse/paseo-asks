import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Sandbox } from "./harness";

// A scheduled run starts in a background workspace, hidden from the sidebar, and Paseo keeps it only when it ends
// needing you (fullstackhouse/paseo#372). Its ask must bring it out, or it is archived unseen. Agents list their asks
// before creating one, so the list must not read as "asks are off" either.
describe("an ask from a scheduled run", () => {
  let sandbox: Sandbox;

  beforeAll(async () => {
    sandbox = await Sandbox.start("schedule");
  });

  afterAll(async () => {
    await sandbox?.stop();
    expect(sandbox?.misses ?? [], "requests missing from the cassette; run npm run record").toEqual([]);
  });

  it("brings the run into the sidebar, and the run is kept as needing you", async () => {
    const run = await sandbox.scheduledRun(
      'The registry token expires tomorrow and rotating it needs the owner. Check your asks first, then raise one: kind "followup", title "Rotate the registry token", one action: label "Rotate it", kind "send", prompt "Rotate the registry token". Then reply with just the ask id.',
    );

    expect(run).toMatchObject({ status: "succeeded", attention: { reason: "plugin", message: "1 open ask: Rotate the registry token" } });
    expect(sandbox.asks()).toEqual([
      expect.objectContaining({ id: "A1", title: "Rotate the registry token", status: "open", ownerAgentId: run.agentId, workspaceId: run.workspaceId }),
    ]);
    expect(await sandbox.visibleWorkspaces()).toContain(run.workspaceId);
    const timeline = await sandbox.timeline(run.agentId!);
    expect(timeline).toMatch(/ask_list/);
    expect(timeline).not.toMatch(/Skipped: this workspace runs in the background/);
  });
});
