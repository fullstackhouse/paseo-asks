import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { askQueue } from "../client/queue";
import { Outbox, type Courier } from "../server/outbox";
import { AsksService } from "../server/service";
import { AskStore } from "../server/store";
import { isSnoozed, nextMorning, waitingByWorkspace, waitingCount, workspaceAsks, type Ask } from "../shared/asks";

const WS = "wks_owner";
const OWNER = "owner";

const ask = (id: string, fields: Partial<Ask> = {}): Ask => ({
  id,
  workspaceId: WS,
  ownerAgentId: OWNER,
  title: id,
  kind: "decision",
  status: "open",
  actions: [],
  links: [],
  createdAt: "2026-11-09T00:00:00Z",
  updatedAt: "2026-11-09T00:00:00Z",
  ...fields,
});

describe("snoozed asks", () => {
  const later = new Date(Date.now() + 3_600_000).toISOString();
  const earlier = new Date(Date.now() - 60_000).toISOString();

  it("wakes the next morning at 8, or this morning when snoozed in the small hours", () => {
    const at = (day: number, hour: number) => new Date(2026, 10, day, hour, 30);
    expect(nextMorning(at(30, 23))).toEqual(new Date(2026, 11, 1, 8, 0));
    expect(nextMorning(at(30, 10))).toEqual(new Date(2026, 11, 1, 8, 0));
    expect(nextMorning(at(30, 3))).toEqual(new Date(2026, 10, 30, 8, 0));
  });

  it("leaves the counters, the Overview entries and Needs you until it wakes", () => {
    const asks = [ask("A1"), ask("A2", { snoozedUntil: later }), ask("A3", { snoozedUntil: earlier })];
    expect(isSnoozed(asks[1])).toBe(true);
    expect(isSnoozed(asks[2])).toBe(false);
    expect(waitingCount(asks, new Set())).toBe(2);
    expect(waitingByWorkspace(asks).get(WS)?.count).toBe(2);
    expect(workspaceAsks(asks, new Set()).get(WS)?.entries.map((entry) => entry.id)).toEqual(["A1", "A3"]);
    const queue = askQueue(asks, new Set());
    expect(queue.needs_you.map((item) => item.id)).toEqual(["A1", "A3"]);
    expect(queue.snoozed.map((item) => item.id)).toEqual(["A2"]);
  });

  describe("on the server", () => {
    let store: AskStore;
    let service: AsksService;
    let sent: string[];

    beforeEach(async () => {
      const dir = mkdtempSync(join(tmpdir(), "asks-snooze-"));
      sent = [];
      const courier: Courier = { state: async () => "idle", send: async (_agentId, text) => void sent.push(text) };
      store = new AskStore(dir);
      service = new AsksService(store, new Outbox(dir, courier, async () => undefined), async (agentId) => (agentId === OWNER ? WS : null));
      await service.callTool(OWNER, "ask_create", {
        kind: "decision",
        title: "Keep files of deleted records?",
        actions: [
          { label: "Leave it", kind: "resolve", recommended: true },
          { label: "Purge after 30 days", kind: "resolve" },
        ],
      });
    });

    it("snoozes till the next morning without telling the agent or touching the ask's age", async () => {
      const before = store.get(WS, "A1")!;
      const { ask: snoozed } = await service.snooze({ workspaceId: WS, id: "A1", snoozed: true }, new Date(2026, 10, 30, 23, 0));
      expect(snoozed.snoozedUntil).toBe(new Date(2026, 11, 1, 8, 0).toISOString());
      expect(snoozed.updatedAt).toBe(before.updatedAt);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(sent).toEqual([]);

      const { ask: woken } = await service.snooze({ workspaceId: WS, id: "A1", snoozed: false });
      expect(woken.snoozedUntil).toBeUndefined();
    });

    it("wakes when the agent changes the ask", async () => {
      await service.snooze({ workspaceId: WS, id: "A1", snoozed: true });
      expect(store.get(WS, "A1")!.snoozedUntil).toBeDefined();
      await service.callTool(OWNER, "ask_update", { id: "A1", body: "New: the quota doubled last week." });
      expect(store.get(WS, "A1")!.snoozedUntil).toBeUndefined();
    });

    it("only snoozes an ask that waits on you", async () => {
      await service.act({ workspaceId: WS, id: "A1", verb: "reply", note: "why not purge?" });
      await expect(service.snooze({ workspaceId: WS, id: "A1", snoozed: true })).rejects.toThrow(/isn't waiting on you/);
    });
  });
});
