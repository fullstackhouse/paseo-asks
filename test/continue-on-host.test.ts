import { describe, expect, it } from "vitest";
import { continuePrompt, movedNote } from "../client/continue-on-host";
import { parseAsksMessage } from "../shared/messages";

const ask = { id: "A13", title: "Let the work box read the demo OpenRouter key" };
const started = { serverId: "macbook", workspaceId: "ws-9", agentId: "agent-9" };

describe("Fork in a new workspace", () => {
  it("tells the new agent to take over only the ask, not to wait on it", () => {
    const prompt = continuePrompt(ask, "work-box");
    expect(prompt).toContain('forked here from work-box to take over ask A13: "Let the work box read the demo OpenRouter key"');
    expect(prompt).toContain("Work on that ask only; the original agent keeps everything else in its workspace.");
    expect(prompt).not.toContain("task");
    expect(prompt).toContain("don't wait for an answer");
  });

  it("leaves out the source host when the card doesn't know it", () => {
    expect(continuePrompt(ask, undefined)).toMatch(/^This chat was forked here to take over ask A13/);
  });

  it("closes the ask with a link to the new agent and keeps the old one on the rest of its workspace", () => {
    expect(movedNote(started, "MacBook")).toBe(
      "Only this ask moved to MacBook: a new agent there takes it over (paseo://h/macbook/agent/agent-9). Stop working on this ask here and carry on with everything else in this workspace.",
    );
  });

  it("reaches the asking agent as a marked-done message with the note", () => {
    const note = movedNote(started, "MacBook");
    const message = parseAsksMessage(`[asks] A13 (${ask.title}) marked done by the human. Note from the human: "${note}"`);
    expect(message).toMatchObject({ event: "marked done", note });
  });
});
