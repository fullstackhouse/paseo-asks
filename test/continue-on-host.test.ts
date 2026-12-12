import { describe, expect, it } from "vitest";
import { continuePrompt, movedNote } from "../client/continue-on-host";
import { parseAsksMessage } from "../shared/messages";

const ask = { id: "A13", title: "Let the work box read the demo OpenRouter key" };
const started = { serverId: "macbook", workspaceId: "ws-9", agentId: "agent-9" };

describe("Continue on another host", () => {
  it("tells the new agent to take over the whole task, not to wait on the ask", () => {
    const prompt = continuePrompt(ask, "work-box");
    expect(prompt).toContain('moved here from work-box while ask A13 was open: "Let the work box read the demo OpenRouter key"');
    expect(prompt).toContain("Take over the whole task on this host");
    expect(prompt).toContain("don't wait for an answer");
  });

  it("leaves out the source host when the card doesn't know it", () => {
    expect(continuePrompt(ask, undefined)).toMatch(/^This chat moved here while ask A13/);
  });

  it("closes the ask with a link to the new agent and tells the old one to stop", () => {
    expect(movedNote(started, "MacBook")).toBe(
      "Moved to MacBook: a new agent there carries on the whole task (paseo://h/macbook/agent/agent-9). Stop working on it here.",
    );
  });

  it("reaches the asking agent as a marked-done message with the note", () => {
    const note = movedNote(started, "MacBook");
    const message = parseAsksMessage(`[asks] A13 (${ask.title}) marked done by the human. Note from the human: "${note}"`);
    expect(message).toMatchObject({ event: "marked done", note });
  });
});
