import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AskNotifier, NOTIFY_DELAY_MS, type AskNotification } from "../server/notify";
import { Outbox } from "../server/outbox";
import { AsksService } from "../server/service";
import { AskStore } from "../server/store";

const WS = "wks_1";
const AGENT = "agent-1";
const followup = (title: string, body?: string) => ({
  kind: "followup",
  title,
  body,
  actions: [{ label: "Do it", kind: "send", prompt: "Do it" }],
});

describe("notifications for asks", () => {
  let store: AskStore;
  let service: AsksService;
  let notifier: AskNotifier;
  let sent: AskNotification[];
  let ready: boolean;
  let snoozed: Set<string>;
  let withdrawn: string[];

  beforeEach(() => {
    vi.useFakeTimers();
    store = new AskStore(mkdtempSync(join(tmpdir(), "asks-notify-")));
    // The agent stays mid-turn, so answers wait in the outbox and it does nothing on its own.
    const outbox = new Outbox(mkdtempSync(join(tmpdir(), "asks-notify-")), { state: async () => "running", send: async () => {} });
    service = new AsksService(store, outbox, async (agentId) => (agentId === AGENT ? WS : "wks_2"));
    sent = [];
    ready = true;
    snoozed = new Set();
    withdrawn = [];
    notifier = new AskNotifier(store, {
      ready: () => ready,
      workspace: async (id) => ({ id, name: `Name of ${id}`, snoozedAt: snoozed.has(id) ? "2026-12-30T00:00:00Z" : null }),
      send: async (notification) => `n${sent.push(notification)}`,
      withdraw: (notificationId) => withdrawn.push(notificationId),
    });
    store.onChange((workspaceId) => void notifier.settle(workspaceId));
    store.onWaiting((ask) => notifier.add(ask));
  });
  afterEach(() => {
    notifier.stop();
    vi.useRealTimers();
  });

  const raise = async (title: string, body?: string, agent = AGENT) => {
    const result = await service.callTool(agent, "ask_create", followup(title, body));
    expect(result.isError).toBeFalsy();
  };
  const pass = () => vi.advanceTimersByTimeAsync(NOTIFY_DELAY_MS);

  it("tells the human about a new ask, opening its agent's chat", async () => {
    await raise("Rotate the token", "The **token** expires tomorrow.\n\nDetails.");
    expect(sent).toEqual([]);
    await pass();
    expect(sent).toEqual([{ title: "Rotate the token", body: "Name of wks_1: The token expires tomorrow.", open: { agentId: AGENT } }]);
    await pass();
    expect(sent).toHaveLength(1);
  });

  it("sends one for asks an agent raises together, and one per agent", async () => {
    await raise("First");
    await vi.advanceTimersByTimeAsync(NOTIFY_DELAY_MS - 1);
    await raise("Second");
    await raise("Elsewhere", undefined, "agent-2");
    await pass();
    expect(sent).toEqual([
      { title: "2 asks need you: Name of wks_1", body: "• First\n• Second", open: { agentId: AGENT } },
      { title: "Elsewhere", body: "Name of wks_2", open: { agentId: "agent-2" } },
    ]);
  });

  it("says nothing about an ask answered or closed meanwhile", async () => {
    await raise("Answered");
    await raise("Resolved");
    await service.act({ workspaceId: WS, id: "A1", verb: "action", actionId: "a1" });
    await service.callTool(AGENT, "ask_resolve", { id: "A2" });
    await pass();
    expect(sent).toEqual([]);
  });

  it("tells again when the agent hands an ask back, not when it edits an open one", async () => {
    await raise("Merge");
    await pass();
    await service.callTool(AGENT, "ask_update", { id: "A1", body: "New facts." });
    await pass();
    expect(sent).toHaveLength(1);
    await service.callTool(AGENT, "ask_update", { id: "A1", status: "in_progress" });
    await service.callTool(AGENT, "ask_update", { id: "A1", status: "open", title: "Merge now" });
    await pass();
    expect(sent.map(({ title }) => title)).toEqual(["Merge", "Merge now"]);
  });

  it("stays silent when the human puts the ask back: Undo, taking it over, archiving its agent", async () => {
    await raise("Merge");
    await pass();
    await service.act({ workspaceId: WS, id: "A1", verb: "action", actionId: "a1" });
    await service.act({ workspaceId: WS, id: "A1", verb: "undo" });
    await service.act({ workspaceId: WS, id: "A1", verb: "action", actionId: "a1" });
    await service.act({ workspaceId: WS, id: "A1", verb: "reopen" });
    await service.act({ workspaceId: WS, id: "A1", verb: "action", actionId: "a1" });
    await service.releaseOwner(AGENT);
    expect(store.get(WS, "A1")?.status).toBe("open");
    await pass();
    expect(sent).toHaveLength(1);
  });

  it("withdraws a notification once all its asks are answered or closed", async () => {
    await raise("First");
    await raise("Second");
    await raise("Elsewhere", undefined, "agent-2");
    await pass();
    await service.act({ workspaceId: WS, id: "A1", verb: "action", actionId: "a1" });
    await pass();
    expect(withdrawn).toEqual([]);
    await service.callTool(AGENT, "ask_resolve", { id: "A2" });
    await pass();
    expect(withdrawn).toEqual(["n1"]);
    // Later changes to the same asks don't withdraw it again.
    await service.callTool(AGENT, "ask_resolve", { id: "A1" });
    await pass();
    expect(withdrawn).toEqual(["n1"]);
  });

  it("withdraws each notification of an ask that came back", async () => {
    await raise("Merge");
    await pass();
    await service.callTool(AGENT, "ask_update", { id: "A1", status: "in_progress" });
    await service.callTool(AGENT, "ask_update", { id: "A1", status: "open" });
    await pass();
    await service.act({ workspaceId: WS, id: "A1", verb: "done" });
    await pass();
    expect(withdrawn).toEqual(["n1", "n2"]);
  });

  it("keeps the ask's age and Undo when it records the notification", async () => {
    await raise("Merge");
    const before = store.get(WS, "A1")!;
    await pass();
    expect(store.get(WS, "A1")).toEqual({ ...before, notificationId: "n1" });
    await service.act({ workspaceId: WS, id: "A1", verb: "done" });
    await vi.advanceTimersByTimeAsync(10);
    expect(store.get(WS, "A1")?.notificationId).toBeUndefined();
    await service.act({ workspaceId: WS, id: "A1", verb: "undo" });
    expect(store.get(WS, "A1")?.status).toBe("open");
  });

  it("leaves snoozed workspaces out", async () => {
    snoozed.add(WS);
    await raise("Later");
    await pass();
    expect(sent).toEqual([]);
  });

  it("waits for a daemon session after a reload", async () => {
    ready = false;
    await raise("Early");
    await pass();
    expect(sent).toEqual([]);
    ready = true;
    await pass();
    expect(sent).toHaveLength(1);
  });
});
