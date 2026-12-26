import { describe, expect, it, vi } from "vitest";
import { ACT_VERBS, actOnAsk, discussAsk, locateAsk, type Ask } from "../shared/asks";
import { replyAgent, sendFor, withHost } from "../client/hosted";

const ask = (id: string, workspaceId: string): Ask => ({
  id,
  workspaceId,
  ownerAgentId: "agent-1",
  kind: "decision",
  title: id,
  actions: [{ id: "a1", label: "Merge", kind: "send" }],
  links: [],
  status: "open",
  createdAt: "2026-12-01T10:00:00Z",
  updatedAt: "2026-12-01T10:00:00Z",
});

/** Two hosts with the same workspace and ask ids, each recording what reached it. */
function hosts() {
  const calls: { serverId: string; contract: string; input: unknown }[] = [];
  const local = vi.fn(async (_input: unknown) => "local");
  const getRpc = vi.fn((serverId: string) => ({
    rpc: async (contract: unknown, input: unknown) => {
      calls.push({ serverId, contract: (contract as { name: string }).name, input });
      return serverId;
    },
  }));
  return { calls, local, getRpc };
}

describe("sendFor", () => {
  const onA = withHost(ask("A3", "wks_1"), "srv_a");
  const onB = withHost(ask("A3", "wks_1"), "srv_b");

  it("sends every act verb only to the ask's own host, even when another host has the same ids", async () => {
    const { calls, local, getRpc } = hosts();
    for (const verb of ACT_VERBS) {
      await sendFor(onB, true, actOnAsk, { workspaceId: "wks_1", id: "A3", verb }, local, getRpc);
    }
    expect(calls.map((call) => call.serverId)).toEqual(ACT_VERBS.map(() => "srv_b"));
    expect(calls.map((call) => (call.input as { verb: string }).verb)).toEqual([...ACT_VERBS]);
    expect(local).not.toHaveBeenCalled();
  });

  it("sends Discuss, Show in chat (locate) and undo to the host that took the answer", async () => {
    const { calls, local, getRpc } = hosts();
    await sendFor(onA, true, discussAsk, { workspaceId: "wks_1", id: "A3" }, local, getRpc);
    await sendFor(onA, true, locateAsk, { workspaceId: "wks_1", id: "A3" }, local, getRpc);
    await sendFor({ ...onA }, true, actOnAsk, { workspaceId: "wks_1", id: "A3", verb: "undo" }, local, getRpc);
    expect(calls).toEqual([
      { serverId: "srv_a", contract: "asks.discuss", input: { workspaceId: "wks_1", id: "A3" } },
      { serverId: "srv_a", contract: "asks.locate", input: { workspaceId: "wks_1", id: "A3" } },
      { serverId: "srv_a", contract: "asks.act", input: { workspaceId: "wks_1", id: "A3", verb: "undo" } },
    ]);
  });

  it("takes a fresh handle for every call", async () => {
    const { local, getRpc } = hosts();
    await sendFor(onA, true, actOnAsk, {}, local, getRpc);
    await sendFor(onA, true, actOnAsk, {}, local, getRpc);
    expect(getRpc).toHaveBeenCalledTimes(2);
  });

  it("never falls back to the selected host when the ask's host is offline", async () => {
    const local = vi.fn(async () => "local");
    const offline = Object.assign(new Error("Paseo host is disconnected: srv_b"), { code: "host_disconnected" });
    const getRpc = vi.fn(() => {
      throw offline;
    });
    await expect(sendFor(onB, true, actOnAsk, {}, local, getRpc)).rejects.toBe(offline);
    expect(local).not.toHaveBeenCalled();
  });

  it("passes a failure through once, without retrying it", async () => {
    const local = vi.fn(async () => "local");
    const lost = Object.assign(new Error("lost"), { code: "DAEMON_CONNECTION_LOST", outcome: "unknown" });
    const rpc = vi.fn(async () => {
      throw lost;
    });
    await expect(sendFor(onA, true, actOnAsk, {}, local, () => ({ rpc }))).rejects.toBe(lost);
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it("refuses an ask without a host on the every-host list", async () => {
    const { calls, local, getRpc } = hosts();
    await expect(sendFor(ask("A3", "wks_1"), true, actOnAsk, {}, local, getRpc)).rejects.toThrow(/nothing was sent/);
    expect(calls).toEqual([]);
    expect(local).not.toHaveBeenCalled();
  });

  it("keeps workspace panels, pills, chat cards and older apps on the installation's own RPC", async () => {
    const { calls, local, getRpc } = hosts();
    await expect(sendFor(ask("A3", "wks_1"), false, actOnAsk, { verb: "done" }, local, getRpc)).resolves.toBe("local");
    await expect(sendFor(ask("A3", "wks_1"), false, actOnAsk, { verb: "done" }, local, undefined)).resolves.toBe("local");
    expect(local).toHaveBeenCalledWith({ verb: "done" });
    expect(calls).toEqual([]);
  });
});

describe("replyAgent", () => {
  it("is the asking agent, on the ask's own host when it came from another", () => {
    expect(replyAgent(ask("A1", "ws"), false)).toEqual({ agentId: ask("A1", "ws").ownerAgentId, hostId: undefined });
    expect(replyAgent(withHost(ask("A1", "ws"), "laptop"), false)?.hostId).toBe("laptop");
  });

  it("is nobody while the host can't be read, or once the agent is archived", () => {
    expect(replyAgent(ask("A1", "ws"), true)).toBeUndefined();
    expect(replyAgent({ ...ask("A1", "ws"), orphaned: true }, false)).toBeUndefined();
  });
});
