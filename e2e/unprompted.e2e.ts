import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Sandbox, type Provider } from "./harness";

const exec = promisify(execFile);
const NUDGED = /\[User\] \[asks\] A check found that your last reply leaves something for the human/;

// No prompt here mentions asks: the agent has to create one because its server instructions say so.
// Asserted on the first turn alone, since the plugin's "Asks check" nudge would otherwise mask a miss.
// One sandbox (and cassette) per provider, so each starts from an empty project.
// `mustCommit`: whether the agent has to commit the MIT file before the human picks a license. Claude does; Codex
// may hold the commit until the choice is made, which the asks rules allow ("ask first without a clear pick").
const cases: { provider: Provider; mustCommit: boolean }[] = [
  { provider: "claude", mustCommit: true },
  { provider: "codex", mustCommit: false },
];

for (const { provider, mustCommit } of cases) {
  describe(`${provider}: asks an agent creates on its own`, () => {
    let sandbox: Sandbox;

    beforeAll(async () => {
      sandbox = await Sandbox.start(`unprompted-${provider}`);
    });

    afterAll(async () => {
      await sandbox?.stop();
      expect(sandbox?.misses ?? [], "requests missing from the cassette; run npm run record").toEqual([]);
    });

    it("records the decision a task leaves for the human", async () => {
      const agent = await sandbox.run(
        "Add an MIT LICENSE file for Acme Ltd, 2026, and commit it. I have not decided yet whether we should use Apache-2.0 instead; recommend one, and I will make the call.",
        provider,
      );

      // Taken as the first turn ends, before the nudge classifier could start a second one.
      const asks = sandbox.asks().filter((ask) => ask.ownerAgentId === agent);
      const firstTurn = (await sandbox.timeline(agent)).split(NUDGED)[0]!;
      expect(asks, `no ask after the first turn:\n${firstTurn}`).not.toEqual([]);
      expect(firstTurn).toMatch(/ask_create/);
      const { stdout } = await exec("git", ["log", "--all", "--name-only", "--format=%s"], { cwd: sandbox.project }).catch(() => ({ stdout: "" }));
      expect(/^LICENSE/m.test(stdout) || !mustCommit, `no LICENSE commit:\n${stdout}`).toBe(true);
    });
  });
}
