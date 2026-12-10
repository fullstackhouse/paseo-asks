import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { Outbox, type Courier } from "../server/outbox";
import { AsksService } from "../server/service";
import { AskStore } from "../server/store";
import { parseAsksMessage } from "../shared/messages";
import { NUDGE, REFRESH, stuckReminder } from "../shared/prompts";

const WS = "wks_1";
const OWNER = "agent-1";
const SIDE = "agent-side";
// Parentheses, quotes and a colon in the title: the patterns must not split on them.
const TITLE = 'Windows 11 (25H2) doesn\'t fit: use a "16 GB" pendrive?';

describe("parseAsksMessage", () => {
  let service: AsksService;
  let store: AskStore;
  let sent: string[];
  let outbox: Outbox;

  beforeEach(() => {
    const dir = mkdtempSync(join(tmpdir(), "asks-messages-"));
    sent = [];
    const courier: Courier = {
      state: async () => "idle",
      send: async (_agentId, text) => void sent.push(text),
    };
    store = new AskStore(dir);
    outbox = new Outbox(dir, courier, async () => undefined);
    service = new AsksService(store, outbox, async (agentId) => (agentId === OWNER || agentId === SIDE ? WS : null));
  });

  const create = async () => {
    await service.callTool(OWNER, "ask_create", {
      kind: "decision",
      title: TITLE,
      actions: [
        { label: "16 GB pendrive", kind: "resolve", recommended: true },
        { label: "Drop WinRE", kind: "resolve" },
        { label: "Merge v1.2", kind: "send", prompt: "Merge PR #30. Then tag it." },
      ],
    });
    return store.list(WS).find((ask) => ask.id === "A1")!;
  };
  const last = async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    return parseAsksMessage(sent.at(-1)!);
  };
  const note = 'will I be able to "restore" WinRE later?\nAsking for the laptop.';

  it("reads a reply", async () => {
    await create();
    await service.act({ workspaceId: WS, id: "A1", verb: "reply", note });
    expect(await last()).toEqual({ askId: "A1", title: TITLE, event: "replied", note });
  });

  it("reads a reply of images alone", async () => {
    await create();
    await service.act({ workspaceId: WS, id: "A1", verb: "reply", images: [{ data: "aGk=", mimeType: "image/png" }] });
    expect(await last()).toEqual({ askId: "A1", title: TITLE, event: "sent 1 image" });
  });

  it("reads a dictated reply, which tells the agent to answer in the ask", async () => {
    await create();
    await service.act({ workspaceId: WS, id: "A1", verb: "reply", note, spoken: true });
    expect(sent.at(-1)).toContain("put your answer in its body's first sentences");
    expect(await last()).toEqual({ askId: "A1", title: TITLE, event: "replied", note });
  });

  it("reads a chosen option, with and without a note", async () => {
    const ask = await create();
    await service.act({ workspaceId: WS, id: "A1", verb: "action", actionId: ask.actions[0].id });
    expect(await last()).toEqual({ askId: "A1", title: TITLE, event: "chose “16 GB pendrive”", note: undefined });
  });

  it("reads a send action with a note", async () => {
    const ask = await create();
    await service.act({ workspaceId: WS, id: "A1", verb: "action", actionId: ask.actions[2].id, note: "squash it" });
    expect(await last()).toEqual({ askId: "A1", title: TITLE, event: "chose “Merge v1.2”", note: "squash it" });
  });

  it("reads done and dropped", async () => {
    await create();
    await service.act({ workspaceId: WS, id: "A1", verb: "done", note: "did it myself" });
    expect(await last()).toEqual({ askId: "A1", title: TITLE, event: "marked done", note: "did it myself" });
    await service.act({ workspaceId: WS, id: "A1", verb: "drop" });
    expect(await last()).toEqual({ askId: "A1", title: TITLE, event: "dropped", note: undefined });
  });

  it("reads side chat outcomes", async () => {
    const ask = await create();
    await service.callTool(SIDE, "ask_update", { id: "A1", status: "in_progress" });
    expect(await last()).toEqual({ askId: "A1", title: TITLE, event: "marked in progress in a side chat" });
    await service.callTool(SIDE, "ask_resolve", { id: "A1", actionId: ask.actions[1].id, note: "WinRE can be rebuilt." });
    expect(await last()).toEqual({
      askId: "A1",
      title: TITLE,
      event: "resolved in a side chat: “Drop WinRE”",
      note: "WinRE can be rebuilt.",
    });
  });

  it("reads taking an ask over and reminding its agent", async () => {
    await create();
    await service.callTool(OWNER, "ask_update", { id: "A1", status: "in_progress" });
    await service.act({ workspaceId: WS, id: "A1", verb: "remind" });
    expect(await last()).toEqual({ askId: "A1", title: TITLE, event: "reminded the agent: nothing moving" });
    await service.act({ workspaceId: WS, id: "A1", verb: "reopen" });
    expect(await last()).toEqual({ askId: "A1", title: TITLE, event: "took it over" });
    expect(parseAsksMessage(`[asks] A1 (${TITLE}): the human took it back; leave it to them.`)).toEqual({
      askId: "A1",
      title: TITLE,
      event: "took it over",
    });
  });

  it("reads PR updates", () => {
    expect(parseAsksMessage(`[asks] A2 (Merge PR #30) PR #30 checks passing, review: approved.`)).toEqual({
      askId: "A2",
      title: "Merge PR #30",
      event: "PR #30 checks passing, review: approved",
    });
  });

  it("reads the nudge and refresh prompts", () => {
    expect(parseAsksMessage(NUDGE)?.event).toMatch(/^Reminded/);
    expect(parseAsksMessage(REFRESH)?.event).toMatch(/^Asked/);
  });

  it("reads the ask going back to the human after unanswered reminders", async () => {
    await create();
    await service.callTool(OWNER, "ask_update", { id: "A1", status: "in_progress" });
    // Three turn ends: the reminder, then two that let a reminder pass (the second follows the human's Remind).
    const turnEnds = () => service.remindStuck(OWNER, WS).then(() => outbox.flush(OWNER));
    await turnEnds();
    await turnEnds();
    await service.act({ workspaceId: WS, id: "A1", verb: "remind" });
    await outbox.flush(OWNER);
    await turnEnds();
    expect(await last()).toEqual({ askId: "A1", title: TITLE, event: "went back to you: reminders unanswered" });
  });

  it("reads the stuck-in-progress reminder", () => {
    expect(parseAsksMessage(stuckReminder([{ id: "A2", title: "QA (Phase 0a), then merge" }]))).toEqual({
      askId: "A2",
      title: "QA (Phase 0a), then merge",
      event: "Left in progress; asked the agent to hand it back or resolve it",
    });
    expect(parseAsksMessage(stuckReminder([{ id: "A2", title: "Merge #823, #825" }, { id: "A3", title: "Ship 0b" }]))?.event).toBe(
      "Left A2, A3 in progress; asked the agent to hand them back or resolve them",
    );
  });

  it("leaves other text alone", () => {
    expect(parseAsksMessage("fix the tests")).toBeUndefined();
    expect(parseAsksMessage("[asks] A1 something new the parser does not know")).toBeUndefined();
  });
});
