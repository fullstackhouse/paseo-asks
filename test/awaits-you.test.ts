import { describe, expect, it } from "vitest";
import { awaitsYou, waitingByWorkspace, waitingCount, type PrState, type Ask } from "../shared/asks";

import { askQueue, listedUnder, nextWaitingAsk } from "../client/queue";

const pr = (state: PrState["state"]): PrState => ({
  number: 1,
  url: "https://github.com/o/r/pull/1",
  state,
  isDraft: false,
  reviewDecision: null,
  checks: "passing",
  mergeable: "MERGEABLE",
  fetchedAt: "2026-11-09T00:00:00Z",
});

describe("awaitsYou", () => {
  it("counts open asks", () => {
    expect(awaitsYou({ status: "open" })).toBe(true);
  });

  it("skips asks the agent is working on or that are closed", () => {
    for (const status of ["in_progress", "done", "dropped"] as const)
      expect(awaitsYou({ status })).toBe(false);
  });
});

describe("waitingCount", () => {
  const asks = [
    { status: "open", workspaceId: "w1" },
    { status: "open", workspaceId: "w2" },
    { status: "open", workspaceId: "w2", pr: pr("MERGED") },
    { status: "in_progress", workspaceId: "w1" },
  ] as const;

  it("counts asks waiting on you", () => {
    expect(waitingCount(asks, new Set())).toBe(3);
  });

  it("leaves out asks in snoozed workspaces", () => {
    expect(waitingCount(asks, new Set(["w2"]))).toBe(1);
    expect(waitingCount(asks, new Set(["w1", "w2"]))).toBe(0);
  });
});

describe("main ask queue", () => {
  const snoozed = new Set(["later"]);
  const ask = (id: string, fields: Partial<Ask> = {}): Ask => ({
    id,
    workspaceId: "workspace",
    ownerAgentId: "agent",
    title: id,
    kind: "decision",
    status: "open",
    actions: [],
    links: [],
    createdAt: "2026-11-09T00:00:00Z",
    updatedAt: "2026-11-09T00:00:00Z",
    ...fields,
  });

  it("uses the sidebar attention rules and keeps snoozed asks accessible", () => {
    const asks = [
      ask("decision"),
      ask("pr", { pr: pr("OPEN") }),
      ask("working", { status: "in_progress" }),
      ask("merged", { pr: pr("MERGED") }),
      ask("closed", { pr: pr("CLOSED") }),
      ask("later", { workspaceId: "later" }),
      ask("working-later", { workspaceId: "later", status: "in_progress" }),
      ask("merged-working", { status: "in_progress", pr: pr("MERGED") }),
      ask("done", { status: "done" }),
      ask("dropped", { status: "dropped" }),
    ];
    const queue = askQueue(asks, snoozed);
    expect(queue.needs_you.map((item) => item.id)).toEqual(["decision", "pr", "merged", "closed"]);
    expect(queue.needs_you).toHaveLength(waitingCount(asks, snoozed));
    expect(queue.in_progress.map((item) => item.id)).toEqual(["working", "merged-working"]);
    expect(queue.other.map((item) => item.id)).toEqual(["later", "working-later"]);
  });

  it("orders a workspace's asks oldest first by creation, ignoring updates, without changing the input", () => {
    const at = (hour: number) => `2026-11-09T0${hour}:00:00Z`;
    const asks = [
      ask("second", { createdAt: at(1), updatedAt: at(3) }),
      ask("third", { createdAt: at(2), updatedAt: at(2) }),
      ask("first", { createdAt: at(0), updatedAt: at(0) }),
    ];
    expect(askQueue(asks, snoozed).needs_you.map((item) => item.id)).toEqual(["first", "second", "third"]);
    expect(asks.map((item) => item.id)).toEqual(["second", "third", "first"]);
  });

  it("keeps each workspace's asks together, groups by their oldest ask, follow-ups last inside a group", () => {
    const at = (hour: number) => `2026-11-09T0${hour}:00:00Z`;
    const asks = [
      ask("w1-pr", { workspaceId: "w1", createdAt: at(2) }),
      ask("w2-first", { workspaceId: "w2", createdAt: at(0) }),
      ask("w1-followup", { workspaceId: "w1", kind: "followup", createdAt: at(1) }),
      ask("w1-decision", { workspaceId: "w1", createdAt: at(3) }),
      ask("w2-last", { workspaceId: "w2", createdAt: at(4) }),
    ];
    expect(askQueue(asks, snoozed).needs_you.map((item) => item.id)).toEqual([
      "w2-first",
      "w2-last",
      "w1-pr",
      "w1-decision",
      "w1-followup",
    ]);
  });

  it("groups a background child's ask with the workspace it is listed under", () => {
    const at = (hour: number) => `2026-11-09T0${hour}:00:00Z`;
    const names = { lead: "Lead", w2: "Other work" };
    const asks = [
      ask("child", { workspaceId: "background", parentWorkspaceId: "lead", createdAt: at(2) }),
      ask("w2-ask", { workspaceId: "w2", createdAt: at(1) }),
      ask("lead-ask", { workspaceId: "lead", createdAt: at(0) }),
    ];
    const queue = askQueue(asks, snoozed, undefined, (item) => listedUnder(names, item));
    expect(queue.needs_you.map((item) => item.id)).toEqual(["lead-ask", "child", "w2-ask"]);
    expect(listedUnder({ background: "Background", lead: "Lead" }, asks[0]!)).toBe("background");
  });

  it("moves an ask back to Needs you when its workspace wakes", () => {
    const asks = [ask("later", { workspaceId: "later" })];
    expect(askQueue(asks, snoozed).needs_you).toHaveLength(0);
    expect(askQueue(asks, new Set()).needs_you).toHaveLength(1);
  });

  describe("next ask after an answer", () => {
    const rows = [
      ask("A1"),
      ask("A2", { status: "in_progress" }),
      ask("A3"),
      ask("A4", { workspaceId: "other" }),
    ];
    const next = (id: string, workspaceId = "workspace") => nextWaitingAsk(rows, { id, workspaceId })?.id;

    it("opens the next ask below that waits on you, skipping ones in progress", () => {
      expect(next("A1")).toBe("A3");
    });

    it("stays in the workspace until it has no ask waiting, then moves on", () => {
      expect(next("A3")).toBe("A1");
      expect(nextWaitingAsk([ask("A1", { status: "in_progress" }), ...rows.slice(1)], { id: "A3", workspaceId: "workspace" })?.id).toBe("A4");
    });

    it("doesn't stay in the workspace for an ask you put off", () => {
      const putOff = [ask("A1"), ask("B1", { workspaceId: "other" }), ask("A2", { putOffAt: "2026-11-09T05:00:00Z" })];
      expect(nextWaitingAsk(putOff, { id: "A1", workspaceId: "workspace" })?.id).toBe("B1");
      expect(nextWaitingAsk(putOff, { id: "B1", workspaceId: "other" })?.id).toBe("A2");
    });

    it("wraps to the first waiting ask above when none is left below", () => {
      expect(next("A4", "other")).toBe("A1");
    });

    it("matches the answered ask by workspace too", () => {
      expect(nextWaitingAsk([ask("A1", { workspaceId: "other" }), ask("A1")], { id: "A1", workspaceId: "workspace" })?.workspaceId).toBe("other");
    });

    it("opens nothing when the answered ask was the last one waiting", () => {
      expect(nextWaitingAsk([ask("A1"), ask("A2", { status: "in_progress" })], { id: "A1", workspaceId: "workspace" })).toBeUndefined();
    });
  });
});

describe("waitingByWorkspace", () => {
  const ask = (id: string, workspaceId: string, status: Ask["status"], createdAt: string) => ({
    id,
    workspaceId,
    status,
    createdAt,
  });

  it("counts open asks per workspace and keeps the newest id", () => {
    const result = waitingByWorkspace([
      ask("a1", "w1", "open", "2026-11-11T10:00:00Z"),
      ask("a2", "w1", "open", "2026-11-11T11:00:00Z"),
      ask("a3", "w1", "done", "2026-11-11T12:00:00Z"),
      ask("b1", "w2", "in_progress", "2026-11-11T09:00:00Z"),
    ]);
    expect([...result]).toEqual([["w1", { count: 2, newestId: "a2" }]]);
  });
});
