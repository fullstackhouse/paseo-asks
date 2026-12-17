import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import { beforeEach, describe, expect, it } from "vitest";
import { Outbox, type AgentState, type Courier } from "../server/outbox";
import { AsksService } from "../server/service";
import { AskStore } from "../server/store";
import { AgentWatches, CLOSE_GRACE_MS } from "../server/watches";
import { PrWatcher } from "../server/watcher";
import type { PrState } from "../shared/asks";

const WS = "wks_1";
const OWNER = "owner";
const URL = "https://github.com/o/r/pull/30";
const WATCH = { id: `daemon:change-request-watch:${URL}`, kind: "monitor" };
const START = Date.parse("2026-12-01T10:00:00Z");

interface Row {
  timestamp: string;
  item: { type: string; name?: string; text?: string; detail?: { type: string; text: string } };
}

describe("an agent that also watches its ask's PR", () => {
  let store: AskStore;
  let outbox: Outbox;
  let sent: string[];
  let state: AgentState;
  let now: number;
  let next: PrState;
  /** The host: the agent's background work, its live listeners, and its timeline. */
  let work: { id: string; kind: string }[];
  let listeners: Set<(items: { id: string; kind: string }[]) => void>;
  let timeline: Row[];
  let listFails: boolean;
  let chatFails: boolean;
  let watcher: PrWatcher;
  let actOnReviews: boolean;

  const at = () => new Date(now).toISOString();
  const pr = (patch: Partial<PrState> = {}): PrState => ({
    number: 30,
    url: URL,
    state: "OPEN",
    isDraft: false,
    reviewDecision: null,
    checks: "pending",
    mergeable: "MERGEABLE",
    fetchedAt: at(),
    ...patch,
  });
  const api = () =>
    ({
      agents: {
        ref: () => ({
          backgroundWork: {
            list: async () => {
              if (listFails) throw new Error("Background work inventory is unavailable");
              return work;
            },
            subscribe: (listener: (items: typeof work) => void) => {
              listeners.add(listener);
              listener(work);
              return () => listeners.delete(listener);
            },
          },
          timeline: {
            refetch: async () => {
              if (chatFails) throw new Error("Agent not found");
              return { entries: timeline, hasOlder: false, startCursor: null };
            },
          },
        }),
      },
    }) as unknown as PaseoApi;

  const newWatcher = () =>
    new PrWatcher(
      store,
      service,
      async (urls) => new Map(urls.map((url) => [url, next])),
      async () => actOnReviews,
      undefined,
      undefined,
      { watches: new AgentWatches(() => api()), isIdle: async () => state === "idle", now: () => now },
    );
  let service: AsksService;

  beforeEach(async () => {
    now = START;
    const dir = mkdtempSync(join(tmpdir(), "asks-watches-"));
    store = new AskStore(dir);
    sent = [];
    state = "idle";
    work = [];
    listeners = new Set();
    timeline = [];
    listFails = false;
    chatFails = false;
    actOnReviews = true;
    next = pr();
    const courier: Courier = { state: async () => state, send: async (_agent, text) => void sent.push(text) };
    outbox = new Outbox(dir, courier);
    service = new AsksService(store, outbox, async () => WS);
    watcher = newWatcher();
    await service.callTool(OWNER, "ask_create", {
      kind: "pr", actions: [{ kind: "resolve", label: "Keep" }],
      title: "Merge PR #30",
      links: [{ label: "PR", url: URL }],
      subscribe: true,
    });
    await watcher.refresh();
  });

  const setWork = (items: typeof work) => {
    work = items;
    for (const listener of listeners) listener(items);
  };
  const startWatch = () => setWork([WATCH]);
  const endWatch = () => setWork([]);
  const change = async (patch: Partial<PrState>) => {
    now += 1_000;
    next = pr(patch);
    await watcher.refresh();
    await outbox.flush();
  };
  const watchReports = (line: string, url = URL) =>
    timeline.push({
      timestamp: at(),
      item: {
        type: "tool_call",
        name: "change_request_update",
        detail: { type: "plain_text", text: `Paseo change request update for ${url}\n${line}` },
      },
    });
  /** The plugin's regular ticks, every 20 seconds. */
  const tick = async (ms: number) => {
    for (const end = now + ms; now < end; ) {
      now += 20_000;
      await watcher.settle();
      await outbox.flush();
    }
  };

  it("reminds an owner whose stated wait the PR change may have ended, after a reply in chat alone", async () => {
    await service.callTool(OWNER, "ask_update", { id: "A1", status: "in_progress", waitingOn: "CI on #30" });
    await service.remindStuck(OWNER, WS);
    await outbox.flush();
    expect(sent).toEqual([]);
    await change({ checks: "passing" });
    expect(sent).toEqual(["[asks] A1 (Merge PR #30) PR #30 checks passing."]);
    expect(store.get(WS, "A1")).toMatchObject({ status: "in_progress" });
    expect(store.get(WS, "A1")?.waitingOn).toBeUndefined();
    // The owner answers "CI is green, ready for you to merge" in chat and leaves the ask as it is.
    sent.length = 0;
    await service.remindStuck(OWNER, WS);
    await outbox.flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("Your turn ended with A1 (Merge PR #30) in progress");
  });

  it("keeps the stated wait while the PR stays as it was", async () => {
    await service.callTool(OWNER, "ask_update", { id: "A1", status: "in_progress", waitingOn: "the reviewer on #30" });
    await change({});
    expect(store.get(WS, "A1")?.waitingOn).toBe("the reviewer on #30");
  });

  it("hears about checks from the watch alone", async () => {
    startWatch();
    await change({ checks: "failing", failedCheck: true });
    await change({ checks: "passing" });

    expect(sent).toEqual([]);
    expect(store.get(WS, "A1")?.pr).toMatchObject({ checks: "passing" });
  });

  it("still hears requested changes, with how to work them, while it watches", async () => {
    startWatch();
    await change({ reviewDecision: "CHANGES_REQUESTED" });

    expect(sent).toEqual([
      "[asks] A1 (Merge PR #30) PR #30 review: changes requested (a comment that needs the human's call gets its own decision ask with its impact; fix the rest).",
    ]);
  });

  it("still hears what the watch leaves out", async () => {
    startWatch();
    const preview = { label: "x.dev", url: "https://x.dev" };
    // GitHub fails the PR for a cancelled check, which the watch doesn't count as failed.
    await change({ checks: "failing" });
    await change({ checks: "failing", reviewDecision: "APPROVED" });
    await change({ checks: "failing", reviewDecision: "REVIEW_REQUIRED" });
    await change({ checks: "failing", reviewDecision: "REVIEW_REQUIRED", deployments: [] });
    await change({ checks: "failing", reviewDecision: "REVIEW_REQUIRED", deployments: [{ ...preview, state: "ready", link: preview.url }] });

    expect(sent.map((text) => text.replace("[asks] A1 (Merge PR #30) PR #30 ", ""))).toEqual([
      "checks failing.",
      "review: approved (read the review body and comments before offering Merge).",
      "review: review required.",
      "preview ready: https://x.dev.",
    ]);
  });

  it("hears everything from asks when it watches another PR, or the host can't say", async () => {
    setWork([{ ...WATCH, id: `${WATCH.id}1` }, { id: URL, kind: "shell" }]);
    await change({ checks: "passing" });
    startWatch();
    listFails = true;
    await change({ checks: "failing", failedCheck: true });

    expect(sent).toEqual([
      "[asks] A1 (Merge PR #30) PR #30 checks passing.",
      "[asks] A1 (Merge PR #30) PR #30 checks failing.",
    ]);
  });

  it("keeps holding requested changes back as an ask", async () => {
    actOnReviews = false;
    startWatch();
    await change({ reviewDecision: "CHANGES_REQUESTED" });

    expect(sent).toEqual([]);
    expect(store.get(WS, "A2")?.title).toBe("Address review comments on PR #30");
  });

  it.each([
    ["before asks sees it", true],
    ["after asks sees it", false],
  ])("hears about a merge once when its watch ends %s", async (_name, endsFirst) => {
    startWatch();
    if (endsFirst) endWatch();
    await change({ state: "MERGED", checks: "passing" });
    if (!endsFirst) endWatch();
    expect(sent).toEqual([]);

    // The watch collects its changes for 30 seconds, then waits for the agent's turn to end.
    state = "running";
    await tick(10 * 60_000);
    expect(sent).toEqual([]);
    watchReports("Checks passed on abc.\nChange request merged.");
    state = "idle";
    await tick(10 * 60_000);

    expect(sent).toEqual([]);
    expect(store.get(WS, "A1")?.pendingClose).toBeUndefined();
  });

  it("does not repeat a merge the watch reported before asks saw it", async () => {
    startWatch();
    endWatch();
    now += 60_000;
    watchReports("Change request merged.");
    // asks' last look at the open PR was before that report.
    next = pr({ state: "MERGED" });
    await watcher.refresh();
    await tick(10 * 60_000);
    expect(sent).toEqual([]);
  });

  it("still hears about a merge, and what came with it, when it stopped watching first", async () => {
    startWatch();
    await change({ checks: "pending" });
    endWatch();
    await change({ state: "MERGED", checks: "passing" });
    expect(sent).toEqual([]);

    await tick(CLOSE_GRACE_MS + 60_000);
    expect(sent).toEqual(["[asks] A1 (Merge PR #30) PR #30 merged, checks passing."]);
    await tick(10 * 60_000);
    expect(sent).toHaveLength(1);
  });

  it("still hears about it when it stopped watching after asks held the alert back", async () => {
    startWatch();
    await change({ state: "CLOSED" });
    await tick(10 * 60_000);
    expect(sent).toEqual([]);

    // Unsubscribing withdraws the update the watch had not sent yet.
    endWatch();
    await tick(CLOSE_GRACE_MS + 60_000);
    expect(sent).toEqual(["[asks] A1 (Merge PR #30) PR #30 closed without merging."]);
  });

  it("ignores another PR's close, and one from before the PR was reopened", async () => {
    startWatch();
    watchReports("Change request closed.");
    watchReports("Change request closed.", `${URL}1`);
    await change({ checks: "pending" });
    now += 1_000;
    watchReports("Change request closed.", `${URL}1`);
    endWatch();
    await change({ state: "CLOSED" });

    await tick(CLOSE_GRACE_MS + 60_000);
    expect(sent).toEqual(["[asks] A1 (Merge PR #30) PR #30 closed without merging."]);
  });

  it("reports a reopened PR and forgets the close it was holding", async () => {
    startWatch();
    await change({ state: "CLOSED" });
    endWatch();
    await change({ state: "OPEN" });
    await tick(10 * 60_000);
    expect(sent).toEqual(["[asks] A1 (Merge PR #30) PR #30 reopened."]);
  });

  it("waits anew when the PR closes again after being reopened", async () => {
    startWatch();
    await change({ state: "CLOSED" });
    endWatch();
    state = "running";
    await tick(5 * 60_000);
    await change({ state: "OPEN" });
    state = "idle";
    await outbox.flush();
    expect(sent).toEqual(["[asks] A1 (Merge PR #30) PR #30 reopened."]);
    sent = [];
    await change({ state: "CLOSED" });
    // Long enough for the first close's wait, not for a new one.
    await tick(40_000);
    expect(sent).toEqual([]);
    watchReports("Change request closed.");
    await tick(10 * 60_000);
    expect(sent).toEqual([]);
  });

  it("gives the host time to deliver its queue when a long turn ends", async () => {
    startWatch();
    await change({ state: "MERGED" });
    endWatch();
    state = "running";
    await tick(10 * 60_000);
    state = "idle";
    await watcher.settle();
    now += 1_000;
    await watcher.settle();
    await outbox.flush();
    expect(sent).toEqual([]);
  });

  it("sends a held alert when the agent's chat can't be read", async () => {
    startWatch();
    await change({ state: "MERGED" });
    endWatch();
    chatFails = true;
    await tick(CLOSE_GRACE_MS + 60_000);
    expect(sent).toEqual(["[asks] A1 (Merge PR #30) PR #30 merged."]);
  });

  it("drops a held alert once the ask is closed", async () => {
    startWatch();
    await change({ state: "MERGED" });
    endWatch();
    await service.callTool(OWNER, "ask_resolve", { id: "A1" });
    await tick(10 * 60_000);
    expect(sent).toEqual([]);
    expect(store.get(WS, "A1")?.pendingClose).toBeUndefined();
  });

  it("keeps a held alert across a plugin restart", async () => {
    startWatch();
    await change({ state: "MERGED" });
    endWatch();
    watcher = newWatcher();
    await tick(CLOSE_GRACE_MS + 60_000);
    expect(sent).toEqual(["[asks] A1 (Merge PR #30) PR #30 merged."]);
  });

  it("remembers across a restart that it watched the PR", async () => {
    startWatch();
    await change({ checks: "passing" });
    endWatch();
    watcher = newWatcher();
    await change({ state: "MERGED", checks: "passing" });
    watchReports("Change request merged.");
    await tick(10 * 60_000);
    expect(sent).toEqual([]);
  });

  it("notices a watch that started and ended between two passes", async () => {
    startWatch();
    endWatch();
    await change({ state: "MERGED" });
    watchReports("Change request merged.");
    await tick(10 * 60_000);
    expect(sent).toEqual([]);
  });

  it("is told about a merge at once when it never watched the PR", async () => {
    await change({ state: "MERGED" });
    expect(sent).toEqual(["[asks] A1 (Merge PR #30) PR #30 merged."]);
  });
});
