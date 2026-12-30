import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Ask } from "../shared/asks";
import {
  combinedCount,
  countBadge,
  emptyText,
  hostNotices,
  isChecking,
  isCurrent,
  noticeText,
  queuedOutcomeText,
  readProblem,
  sendFailure,
  settle,
  seen,
  unknownHosts,
  type HostAsks,
} from "../client/all-hosts";
import { askKey, hostOf, routeFor, snoozeKey, withHost, workspaceKey } from "../client/hosted";
import { askQueue, nextWaitingAsk } from "../client/queue";
import { deckCards, markPutOff, readKey, resetPutOff, withHeld } from "../client/deck";
import { readDraft, writeDraft } from "../client/drafts";

const ask = (id: string, workspaceId: string, extra: Partial<Ask> = {}): Ask => ({
  id,
  workspaceId,
  ownerAgentId: "agent-1",
  kind: "question",
  title: `Title ${id}`,
  actions: [],
  links: [],
  status: "open",
  createdAt: "2026-12-01T10:00:00Z",
  updatedAt: "2026-12-01T10:00:00Z",
  ...extra,
});

const host = (serverId: string, label: string, asks: Ask[] | undefined, extra: Partial<HostAsks> = {}): HostAsks => ({
  serverId,
  label,
  connection: "online",
  asks: asks?.map((item) => withHost(item, serverId)),
  readAt: asks ? Date.parse("2026-12-01T14:02:00") : undefined,
  workspaceNames: {},
  snoozed: new Set(),
  ...extra,
});

describe("asks from two hosts with the same workspace and ask ids", () => {
  const onA = withHost(ask("A3", "wks_1"), "srv_a");
  const onB = withHost(ask("A3", "wks_1"), "srv_b");

  it("keeps them apart by host in every key the screen uses", () => {
    expect(askKey(onA)).not.toBe(askKey(onB));
    expect(readKey(onA)).not.toBe(readKey(onB));
    expect(snoozeKey(onA)).not.toBe(snoozeKey(onB));
  });

  it("leaves a single host's keys as they were", () => {
    expect(askKey(ask("A3", "wks_1"))).toBe("wks_1/A3");
    expect(snoozeKey(ask("A3", "wks_1"))).toBe("wks_1");
  });

  it("takes the host from the connection, not from anything in the ask", () => {
    const forged = { ...ask("A3", "wks_1"), serverId: "srv_b", host: { serverId: "srv_b" } } as Ask;
    expect(hostOf(forged)).toBeUndefined();
    // A reparse (JSON) drops the host; a spread keeps it.
    expect(hostOf(JSON.parse(JSON.stringify(onA)))).toBeUndefined();
    expect(hostOf({ ...onA })).toEqual({ serverId: "srv_a" });
  });

  it("lists both in the queue, opens the next one on the right host, and orders the deck by host too", () => {
    const queue = askQueue([onA, onB], new Set());
    expect(queue.needs_you).toHaveLength(2);
    expect(nextWaitingAsk(queue.needs_you, onA)).toBe(onB);
    resetPutOff();
    markPutOff(onA, true);
    expect(deckCards(queue.needs_you).map(askKey)).toEqual([askKey(onB)]);
    expect(withHeld([onA], [onA, onB], askKey(onB))[0]).toBe(onB);
  });

  it("keeps their reply drafts apart", () => {
    writeDraft("wks_1", "A3", "to a", "srv_a");
    writeDraft("wks_1", "A3", "to b", "srv_b");
    expect(readDraft("wks_1", "A3", "srv_a")).toBe("to a");
    expect(readDraft("wks_1", "A3", "srv_b")).toBe("to b");
    expect(readDraft("wks_1", "A3")).toBe("");
  });

  it("groups a workspace id on two hosts as two workspaces", () => {
    const later = (asked: Ask, createdAt: string) => withHost({ ...asked, createdAt }, hostOf(asked)?.serverId ?? "");
    const queue = askQueue([later(onA, "2026-12-01T12:00:00Z"), onB, later(onA, "2026-12-01T09:00:00Z")], new Set());
    expect(queue.needs_you.map((item) => [hostOf(item)?.serverId, item.createdAt])).toEqual([
      ["srv_a", "2026-12-01T09:00:00Z"],
      ["srv_a", "2026-12-01T12:00:00Z"],
      ["srv_b", "2026-12-01T10:00:00Z"],
    ]);
  });

  it("snoozes a workspace on one host only", () => {
    const queue = askQueue([onA, onB], new Set([workspaceKey("srv_a", "wks_1")]));
    expect(queue.other).toEqual([onA]);
    expect(queue.needs_you).toEqual([onB]);
  });
});

describe("routeFor", () => {
  it("sends an ask to the host it was read from", () => {
    expect(routeFor(withHost(ask("A1", "w"), "srv_b"), true)).toEqual({ kind: "host", serverId: "srv_b" });
    expect(routeFor(withHost(ask("A1", "w"), "srv_b"), false)).toEqual({ kind: "host", serverId: "srv_b" });
  });

  it("refuses an ask without a host on the every-host list instead of using the selected host", () => {
    expect(routeFor(ask("A1", "w"), true)).toEqual({ kind: "refuse" });
  });

  it("keeps workspace panels, pills and older apps on their own host", () => {
    expect(routeFor(ask("A1", "w"), false)).toEqual({ kind: "local" });
  });
});

describe("combinedCount and the sidebar badge", () => {
  it("adds up waiting asks on current hosts, each leaving out its own snoozed workspaces", () => {
    const hosts = [
      host("srv_a", "work-box", [ask("A1", "w1"), ask("A2", "w2"), ask("A3", "w1", { status: "in_progress" })], {
        snoozed: new Set(["w2"]),
      }),
      // w2 is snoozed on srv_a only.
      host("srv_b", "laptop", [ask("A1", "w1"), ask("A2", "w2")]),
    ];
    expect(combinedCount(hosts)).toEqual({ count: 3, uncounted: [], offline: [], loading: [] });
    expect(countBadge(combinedCount(hosts))).toMatchObject({ text: "3", warning: false });
  });

  it("counts only the asks the category filter keeps", () => {
    const hosts = [host("srv_a", "work-box", [ask("A1", "w1"), ask("A2", "w2")]), host("srv_b", "laptop", [ask("A1", "w1")])];
    expect(combinedCount(hosts, (item) => item.workspaceId === "w1")).toEqual({ count: 2, uncounted: [], offline: [], loading: [] });
  });

  it("warns, with an accessible label naming them, when a host can't be counted", () => {
    const hosts = [host("srv_a", "work-box", [ask("A1", "w1")]), host("srv_b", "laptop", undefined, { problem: { kind: "timeout" } })];
    const badge = countBadge(combinedCount(hosts));
    expect(badge).toMatchObject({ text: "1", warning: true });
    expect(badge.accessibilityLabel).toBe("1 waiting on you, not counted: laptop");
  });

  it("shows no warning for an offline host, and names it only in the accessible label", () => {
    const badge = countBadge(combinedCount([host("srv_a", "work-box", [ask("A1", "w1")]), host("srv_b", "laptop", undefined, { problem: { kind: "offline" } })]));
    expect(badge).toEqual({ text: "1", warning: false, loading: false, accessibilityLabel: "1 waiting on you, not counted: laptop" });
  });

  it("never reads as nothing waiting while an online host isn't known", () => {
    const silent = countBadge(combinedCount([host("srv_a", "a", [], {}), host("srv_b", "b", undefined, { problem: { kind: "timeout" } })]));
    expect(silent.text).toBeUndefined();
    expect(silent.warning).toBe(true);
    const loading = countBadge(combinedCount([host("srv_a", "a", []), host("srv_b", "b", undefined, { problem: { kind: "loading" } })]));
    expect(loading).toMatchObject({ warning: false, loading: true });
    expect(countBadge(combinedCount([host("srv_a", "a", [])]))).toMatchObject({ text: undefined, warning: false, loading: false });
  });

  it("does not count a host's out-of-date asks", () => {
    const hosts = [host("srv_a", "a", [ask("A1", "w")], { problem: { kind: "offline" } })];
    expect(combinedCount(hosts)).toEqual({ count: 0, uncounted: [], offline: ["a"], loading: [] });
  });

  it("counts two hosts with the same label separately and names both", () => {
    const hosts = [
      host("srv_a", "mac", [ask("A1", "w")]),
      host("srv_b", "mac", [ask("A1", "w")]),
      host("srv_c", "mac", undefined, { problem: { kind: "offline" } }),
    ];
    expect(combinedCount(hosts)).toEqual({ count: 2, uncounted: [], offline: ["mac"], loading: [] });
  });
});

describe("host notices", () => {
  it("names an offline host and whether its asks are known", () => {
    expect(noticeText(host("s", "work-box", undefined, { problem: { kind: "offline" } }))).toBe(
      "work-box is offline. What's waiting there isn't known.",
    );
    expect(noticeText(host("s", "work-box", [ask("A1", "w")], { problem: { kind: "offline" } }))).toBe(
      "work-box is offline. Showing its asks from 14:02.",
    );
  });

  it("shows no notice for an offline host, whether or not its asks were read before", () => {
    const problem = { kind: "offline" } as const;
    expect(hostNotices([host("a", "a", undefined, { problem }), host("b", "b", [ask("A1", "w")], { problem })])).toEqual([]);
  });

  it("says nothing while hosts read before are read again, and an empty view says it is checking", () => {
    const again = ["a", "b", "c"].map((id) => host(id, id, [ask("A1", "w")], { problem: { kind: "loading" } }));
    expect(hostNotices(again)).toEqual([]);
    expect(isChecking(again)).toBe(true);
    expect(isChecking([...again, host("d", "d", undefined, { problem: { kind: "offline" } })])).toBe(false);
    expect(isChecking([host("a", "a", [])])).toBe(false);
  });

  it("names every host read for the first time in one notice, after the ones in trouble", () => {
    const loading = ["a", "b"].map((id) => host(id, id, undefined, { problem: { kind: "loading" } }));
    expect(hostNotices([...loading, host("c", "c", undefined, { problem: { kind: "timeout" } })]).map((notice) => [notice.tone, notice.text])).toEqual([
      ["warning", "c isn't answering, so what's waiting there isn't known."],
      ["muted", "Loading asks from a and b…"],
    ]);
  });

  it("says what went wrong on one host for each failure", () => {
    expect(noticeText(host("s", "box", undefined, { problem: readProblem({ code: "plugin_unavailable" }) }))).toMatch(/^Asks isn't running on box/);
    expect(noticeText(host("s", "box", undefined, { problem: readProblem({ code: "invalid_response" }) }))).toMatch(/different version of Asks/);
    expect(noticeText(host("s", "box", undefined, { problem: readProblem({ code: "handler_error", message: "boom" }) }))).toBe(
      "Asks on box couldn't list its asks: boom",
    );
    expect(noticeText(host("s", "box", undefined, { problem: readProblem({ code: "timeout" }) }))).toMatch(/isn't answering/);
    expect(readProblem({ code: "host_disconnected" })).toEqual({ kind: "offline" });
    expect(readProblem({ code: "DAEMON_CONNECTION_LOST" })).toEqual({ kind: "offline" });
  });

  it("shows nothing for current hosts, so a single healthy host looks as it did", () => {
    expect(hostNotices([host("s", "box", [])])).toEqual([]);
    expect(isCurrent(host("s", "box", []))).toBe(true);
  });

  it("keeps the usual empty text only when every host answered", () => {
    expect(emptyText("Nothing waiting on you.", "None from the hosts that answered.", [])).toBe("Nothing waiting on you.");
    const unsure = emptyText("Nothing waiting on you.", "None from the hosts that answered.", ["a", "b"]);
    expect(unsure).toBe("None from the hosts that answered. What's waiting on a and b isn't known.");
    expect(unsure).not.toMatch(/nothing waiting/i);
    expect(unknownHosts([host("s", "a", undefined, { problem: { kind: "loading" } }), host("t", "b", [])])).toEqual(["a"]);
  });
});

describe("answers whose outcome is unknown", () => {
  const before = ask("A3", "w", { updatedAt: "2026-12-01T10:00:00Z" });

  it("reads a lost connection after sending as unknown, and keeps the text", () => {
    const failure = sendFailure({ code: "DAEMON_CONNECTION_LOST", outcome: "unknown" }, "work-box");
    expect(failure.unknown).toBe(true);
    expect(failure.message).toMatch(/^This may or may not have reached work-box: the connection dropped after it was sent\./);
    expect(sendFailure({ code: "invalid_response" }, "work-box").unknown).toBe(true);
  });

  it("says nothing was sent when the call never left", () => {
    expect(sendFailure({ code: "DAEMON_CONNECTION_LOST" }, "box")).toEqual({ unknown: false, message: "Nothing reached box: the connection dropped before it was sent." });
    expect(sendFailure({ code: "host_disconnected" }, "box").message).toBe("box is offline; nothing was sent.");
    expect(sendFailure({ code: "plugin_unavailable" }, "box").unknown).toBe(false);
  });

  it("treats a handler's error as unknown: the daemon's own plugin timeout answers it while the handler runs on", () => {
    const error = Object.assign(new Error("Request failed: Ask A3 not found"), { code: "handler_error" });
    expect(sendFailure(error, "box")).toMatchObject({ unknown: true, reason: "host_error" });
    expect(sendFailure(error, "box").message).toContain("Ask A3 not found");
  });

  it("settles as reached when the ask carries the undo record our act wrote", () => {
    const after = ask("A3", "w", {
      status: "in_progress",
      updatedAt: "2026-12-01T10:05:00Z",
      undo: { at: "2026-12-01T10:05:00Z", what: "marked it done", deliveryIds: [], prev: { status: "open", updatedAt: before.updatedAt } },
    });
    expect(settle({ verb: "done", before: seen(before), what: "marked it done" }, after)).toBe("reached");
  });

  it("finds no sign, never 'didn't reach', when the ask is exactly as the human saw it", () => {
    expect(settle({ verb: "reply", before: seen(before), what: 'replied "x"' }, { ...before })).toBe("no_sign");
  });

  it("can't settle once something else changed the ask", () => {
    const agentUpdate = ask("A3", "w", { updatedAt: "2026-12-01T10:07:00Z", title: "new" });
    expect(settle({ verb: "action", before: seen(before) }, agentUpdate)).toBe("changed");
    expect(settle({ verb: "action", before: seen(before) }, undefined)).toBe("closed");
  });

  it("settles an undo by whether the ask went back to the state the undo record held", () => {
    const answered = ask("A3", "w", {
      status: "in_progress",
      updatedAt: "2026-12-01T10:05:00Z",
      undo: { at: "2026-12-01T10:05:00Z", what: "chose", deliveryIds: [], prev: { status: "open", updatedAt: before.updatedAt } },
    });
    expect(settle({ verb: "undo", before: seen(answered) }, { ...before })).toBe("reached");
    expect(settle({ verb: "undo", before: seen(answered) }, { ...answered })).toBe("no_sign");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The store, against fake hosts

import { HostAsksStore, type HostClients, type HostRpc, type HostSummary } from "../client/host-store";

type Behaviour = "ok" | "hang" | { code: string; message?: string; outcome?: string } | "bad";

class FakeHost {
  asks: Ask[] = [];
  behaviour: Behaviour = "ok";
  reads = 0;
  subscribers = 0;
  releases = 0;
  supportsSubscribe = true;
  onEvent?: () => void;
  onClosed?: (closed: { error?: Error }) => void;
  snoozed = new Set<string>();
  snoozeListeners = 0;
  constructor(readonly serverId: string) {}
  /** The host closes the subscription, as Paseo does on a replaced connection. */
  close(error?: Error) {
    this.subscribers--;
    this.onClosed?.({ error });
  }
  /** `asks.act` calls this host got, and how it answers them. */
  acts: Record<string, unknown>[] = [];
  actBehaviour: "ok" | { code: string; message?: string; outcome?: string } = "ok";
  rpc(): HostRpc {
    return {
      rpc: async (contract, input) => {
        if (contract.name === "asks.act") {
          this.acts.push(input as Record<string, unknown>);
          const behaviour = this.actBehaviour;
          if (behaviour !== "ok") throw Object.assign(new Error(behaviour.message ?? behaviour.code), behaviour);
          const { id, workspaceId } = input as { id: string; workspaceId: string };
          const answered = this.asks.find((item) => item.id === id && item.workspaceId === workspaceId)!;
          return { ask: { ...answered, status: "done" }, notified: true };
        }
        this.reads++;
        const behaviour = this.behaviour;
        if (behaviour === "hang") return new Promise(() => undefined);
        if (behaviour === "bad") return { asks: [{ id: 3 }] };
        if (behaviour !== "ok") throw Object.assign(new Error(behaviour.message ?? behaviour.code), behaviour);
        return { asks: structuredClone(this.asks), workspaceNames: { w1: `${this.serverId} one` } };
      },
      subscribe: (_contract, _input, onEvent, options) => {
        if (!this.supportsSubscribe) throw new Error("no subscriptions");
        this.subscribers++;
        this.onEvent = onEvent;
        this.onClosed = options.onClosed;
        const handle = Object.assign(() => undefined, {
          ready: Promise.resolve(),
          release: async () => {
            this.subscribers--;
            this.releases++;
          },
        });
        return handle;
      },
    };
  }
}

function setup(...ids: string[]) {
  const fakes = new Map(ids.map((id) => [id, new FakeHost(id)]));
  const online = new Set(ids);
  const clients: HostClients = {
    rpc(serverId) {
      if (!fakes.has(serverId)) throw Object.assign(new Error("unknown"), { code: "host_unknown" });
      if (!online.has(serverId)) throw Object.assign(new Error("offline"), { code: "host_disconnected" });
      return fakes.get(serverId)!.rpc();
    },
    observeSnoozed(serverId, onChange) {
      const fake = fakes.get(serverId)!;
      fake.snoozeListeners++;
      onChange(new Set(fake.snoozed));
      return () => fake.snoozeListeners--;
    },
  };
  const store = new HostAsksStore(clients, { pollMs: 4000, timeoutMs: 10_000 });
  const summaries = (labels: Record<string, string> = {}): HostSummary[] =>
    [...fakes.keys()].map((serverId) => ({ serverId, label: labels[serverId] ?? serverId, status: online.has(serverId) ? "online" : "offline" }));
  return { fakes, online, store, summaries, host: (id: string) => store.getSnapshot().hosts.find((h) => h.serverId === id)! };
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe("HostAsksStore", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("lists every online host's asks, each with its host, as they arrive", async () => {
    const { fakes, store, summaries, host } = setup("srv_a", "srv_b");
    fakes.get("srv_a")!.asks = [ask("A1", "w1")];
    fakes.get("srv_b")!.asks = [ask("A1", "w1")];
    fakes.get("srv_b")!.behaviour = "hang";
    store.setHosts(summaries());
    store.retain();
    await flush();
    expect(host("srv_a").asks!.map((item) => hostOf(item)?.serverId)).toEqual(["srv_a"]);
    expect(host("srv_a").workspaceNames).toEqual({ w1: "srv_a one" });
    // The slow host doesn't hold the first one back; it shows as loading.
    expect(host("srv_b").problem).toEqual({ kind: "loading" });
    vi.advanceTimersByTime(10_000);
    expect(host("srv_b").problem).toEqual({ kind: "timeout" });
    expect(host("srv_a").problem).toBeUndefined();
  });

  it("follows each host with one change subscription and re-reads on its events", async () => {
    const { fakes, store, summaries, host } = setup("srv_a", "srv_b");
    store.setHosts(summaries());
    store.retain();
    await flush();
    expect([fakes.get("srv_a")!.subscribers, fakes.get("srv_b")!.subscribers]).toEqual([1, 1]);
    fakes.get("srv_a")!.asks = [ask("A9", "w1")];
    fakes.get("srv_a")!.onEvent!();
    await flush();
    expect(host("srv_a").asks!.map((item) => item.id)).toEqual(["A9"]);
    expect(host("srv_b").asks).toEqual([]);
  });

  it("polls as a backstop where a host has no subscription", async () => {
    const { fakes, store, summaries } = setup("srv_a");
    fakes.get("srv_a")!.supportsSubscribe = false;
    store.setHosts(summaries());
    store.retain();
    await flush();
    expect(fakes.get("srv_a")!.reads).toBe(1);
    vi.advanceTimersByTime(4000);
    await flush();
    expect(fakes.get("srv_a")!.reads).toBe(2);
  });

  it("gives each failure a notice on its own host while the others keep working", async () => {
    const { fakes, store, summaries, host } = setup("ok", "missing", "broken", "old");
    fakes.get("ok")!.asks = [ask("A1", "w")];
    fakes.get("missing")!.behaviour = { code: "plugin_unavailable" };
    fakes.get("broken")!.behaviour = { code: "handler_error", message: "boom" };
    fakes.get("old")!.behaviour = "bad";
    store.setHosts(summaries());
    store.retain();
    await flush();
    expect(host("ok").problem).toBeUndefined();
    expect(host("ok").asks).toHaveLength(1);
    expect(host("missing").problem).toEqual({ kind: "unavailable" });
    expect(host("broken").problem).toEqual({ kind: "failed", message: "boom" });
    expect(host("old").problem).toEqual({ kind: "version" });
    expect(combinedCount(store.getSnapshot().hosts)).toEqual({ count: 1, uncounted: ["missing", "broken", "old"], offline: [], loading: [] });
  });

  it("says nothing about a short drop, then offline once it lasts, without flickering through the retries", async () => {
    const { store, summaries, host } = setup("srv_a");
    const status = (next: HostSummary["status"]) => store.setHosts(summaries().map((summary) => ({ ...summary, status: next })));
    status("online");
    store.retain();
    await flush();
    status("error");
    expect(hostNotices(store.getSnapshot().hosts)).toEqual([]);
    status("connecting");
    status("online");
    await flush();
    vi.advanceTimersByTime(10_000);
    await flush();
    expect(host("srv_a").problem).toBeUndefined();

    status("error");
    vi.advanceTimersByTime(6000);
    status("connecting");
    vi.advanceTimersByTime(4000);
    expect(host("srv_a").problem).toEqual({ kind: "offline" });
    status("error");
    status("connecting");
    expect(host("srv_a").problem).toEqual({ kind: "offline" });
    status("online");
    await flush();
    expect(host("srv_a").problem).toBeUndefined();
  });

  it("treats a read that failed on a lost connection as a drop", async () => {
    const { fakes, store, summaries, host } = setup("srv_a");
    store.setHosts(summaries());
    store.retain();
    await flush();
    fakes.get("srv_a")!.behaviour = { code: "DAEMON_CONNECTION_LOST" };
    store.refresh("srv_a");
    await flush();
    expect(host("srv_a").problem).toEqual({ kind: "loading" });
    vi.advanceTimersByTime(10_000);
    expect(host("srv_a").problem).toEqual({ kind: "offline" });
  });

  it("doesn't read an offline host, keeps its last asks out of date, and refreshes it when it's back", async () => {
    const { fakes, online, store, summaries, host } = setup("srv_a", "srv_b");
    fakes.get("srv_b")!.asks = [ask("A1", "w")];
    store.setHosts(summaries());
    store.retain();
    await flush();
    online.delete("srv_b");
    store.setHosts(summaries());
    expect(host("srv_b").problem).toEqual({ kind: "offline" });
    expect(host("srv_b").asks).toHaveLength(1);
    expect(fakes.get("srv_b")!.subscribers).toBe(0);
    expect(fakes.get("srv_b")!.snoozeListeners).toBe(0);
    const reads = fakes.get("srv_b")!.reads;
    vi.advanceTimersByTime(20_000);
    await flush();
    expect(fakes.get("srv_b")!.reads).toBe(reads);
    fakes.get("srv_b")!.asks = [ask("A1", "w"), ask("A2", "w")];
    online.add("srv_b");
    store.setHosts(summaries());
    await flush();
    expect(host("srv_b").problem).toBeUndefined();
    expect(host("srv_b").asks).toHaveLength(2);
    expect(fakes.get("srv_b")!.subscribers).toBe(1);
  });

  it("says what isn't known about a host that was offline from the start", () => {
    const { online, store, summaries, host } = setup("srv_a", "srv_b");
    online.delete("srv_b");
    store.setHosts(summaries({ srv_b: "laptop" }));
    store.retain();
    expect(noticeText(host("srv_b"))).toBe("laptop is offline. What's waiting there isn't known.");
  });

  it("drops a removed host's subscription, snooze observer and data", async () => {
    const { fakes, store, summaries } = setup("srv_a", "srv_b");
    store.setHosts(summaries());
    store.retain();
    await flush();
    store.setHosts(summaries().filter((summary) => summary.serverId !== "srv_b"));
    expect(store.getSnapshot().hosts.map((h) => h.serverId)).toEqual(["srv_a"]);
    expect(fakes.get("srv_b")!.subscribers).toBe(0);
    expect(fakes.get("srv_b")!.snoozeListeners).toBe(0);
  });

  it("takes a new handle and reads again after connection_changed", async () => {
    const { fakes, store, summaries } = setup("srv_a");
    store.setHosts(summaries());
    store.retain();
    await flush();
    const fake = fakes.get("srv_a")!;
    const reads = fake.reads;
    fake.close(Object.assign(new Error("changed"), { code: "connection_changed" }));
    await flush();
    expect(fake.reads).toBe(reads + 1);
    expect(fake.subscribers).toBe(1);
  });

  it("renames a host without touching its asks", async () => {
    const { store, summaries, host } = setup("srv_a");
    store.setHosts(summaries());
    store.retain();
    await flush();
    store.setHosts(summaries({ srv_a: "renamed" }));
    expect(host("srv_a").label).toBe("renamed");
    expect(host("srv_a").problem).toBeUndefined();
  });

  it("keeps each host's snoozed workspaces", async () => {
    const { fakes, store, summaries } = setup("srv_a", "srv_b");
    fakes.get("srv_a")!.snoozed = new Set(["w"]);
    fakes.get("srv_a")!.asks = [ask("A1", "w")];
    fakes.get("srv_b")!.asks = [ask("A1", "w")];
    store.setHosts(summaries());
    store.retain();
    await flush();
    expect(combinedCount(store.getSnapshot().hosts).count).toBe(1);
  });

  it("stops reading when nothing shows the hosts, and starts again when something does", async () => {
    const { fakes, store, summaries } = setup("srv_a");
    store.setHosts(summaries());
    const release = store.retain();
    await flush();
    release();
    expect(fakes.get("srv_a")!.subscribers).toBe(0);
    const reads = fakes.get("srv_a")!.reads;
    vi.advanceTimersByTime(20_000);
    expect(fakes.get("srv_a")!.reads).toBe(reads);
  });

  it("locks an unknown outcome until its host is read again, then settles it without touching other hosts", async () => {
    const { fakes, online, store, summaries, host } = setup("srv_a", "srv_b");
    fakes.get("srv_a")!.asks = [ask("A3", "w")];
    fakes.get("srv_b")!.asks = [ask("A3", "w")];
    store.setHosts(summaries({ srv_a: "work-box" }));
    store.retain();
    await flush();
    const shown = host("srv_a").asks![0]!;
    const settled: string[] = [];
    store.onSettled((event) => settled.push(`${event.serverId}:${event.settlement}`));
    writeDraft("w", "A3", "ship it", "srv_a");
    // The connection drops right after the answer went out.
    online.delete("srv_a");
    store.setHosts(summaries({ srv_a: "work-box" }));
    store.markUnknown(shown, { verb: "reply", reason: "connection_lost", note: "ship it" });
    expect(store.getSnapshot().unknown.get(askKey(shown))).toMatchObject({ serverId: "srv_a", verb: "reply" });
    // Nothing settles it while the host is offline, and the other host's A3 is untouched.
    vi.advanceTimersByTime(20_000);
    await flush();
    expect(settled).toEqual([]);
    expect(store.getSnapshot().unknown.has(askKey(host("srv_b").asks![0]!))).toBe(false);
    // Back online: the read shows the reply landed.
    fakes.get("srv_a")!.asks = [
      ask("A3", "w", {
        status: "in_progress",
        updatedAt: "2026-12-01T10:05:00Z",
        undo: { at: "2026-12-01T10:05:00Z", what: 'replied "ship it"', deliveryIds: [], prev: { status: "open", updatedAt: shown.updatedAt } },
      }),
    ];
    online.add("srv_a");
    store.setHosts(summaries({ srv_a: "work-box" }));
    await flush();
    expect(settled).toEqual(["srv_a:reached"]);
    expect(host("srv_a").asks![0]!.status).toBe("in_progress");
    expect(store.getSnapshot().unknown.size).toBe(0);
    // The text went out, so it isn't left to be sent again.
    expect(readDraft("w", "A3", "srv_a")).toBe("");
  });

  it("keeps saying the outcome is unknown when a read fails", async () => {
    const { fakes, store, summaries, host } = setup("srv_a");
    fakes.get("srv_a")!.asks = [ask("A3", "w")];
    store.setHosts(summaries());
    store.retain();
    await flush();
    store.markUnknown(host("srv_a").asks![0]!, { verb: "done", reason: "timeout" });
    fakes.get("srv_a")!.behaviour = { code: "handler_error" };
    vi.advanceTimersByTime(8000);
    await flush();
    expect(store.getSnapshot().unknown.size).toBe(1);
  });

  it("keeps it locked with the text when the ask didn't change: that proves nothing", async () => {
    const { fakes, store, summaries, host } = setup("srv_a");
    fakes.get("srv_a")!.asks = [ask("A3", "w")];
    store.setHosts(summaries());
    store.retain();
    await flush();
    writeDraft("w", "A3", "keep me", "srv_a");
    const events: string[] = [];
    store.onSettled((event) => events.push(event.settlement));
    const shown = host("srv_a").asks![0]!;
    store.markUnknown(shown, { verb: "reply", reason: "timeout", note: "keep me" });
    // A read that starts at once may overtake the answer on the host, so it settles nothing.
    fakes.get("srv_a")!.onEvent!();
    await flush();
    expect(events).toEqual([]);
    vi.advanceTimersByTime(3000);
    await flush();
    expect(events).toEqual([]);
    expect(store.getSnapshot().unknown.get(askKey(shown))?.phase).toBe("no_sign");
    expect(readDraft("w", "A3", "srv_a")).toBe("keep me");
  });

  it("drops a removed host's unknown outcomes", async () => {
    const { fakes, store, summaries, host } = setup("srv_a", "srv_b");
    fakes.get("srv_b")!.asks = [ask("A3", "w")];
    store.setHosts(summaries());
    store.retain();
    await flush();
    fakes.get("srv_b")!.behaviour = "hang";
    store.markUnknown(host("srv_b").asks![0]!, { verb: "drop", reason: "timeout" });
    store.setHosts(summaries().filter((summary) => summary.serverId === "srv_a"));
    expect(store.getSnapshot().unknown.size).toBe(0);
  });
});

describe("answered asks on the every-host screen", () => {
  it("stay hidden until their own host is read again, whatever other hosts do", async () => {
    const { stillHidden } = await import("../client/deck");
    const onA = withHost(ask("A3", "w"), "srv_a");
    const onB = withHost(ask("A3", "w"), "srv_b");
    const readAt = new Map([["srv_a", 1], ["srv_b", 1]]);
    const readAtOf = (item: Ask) => readAt.get(hostOf(item)!.serverId)!;
    const answered = new Map([[askKey(onA), 1]]);
    expect([...stillHidden(answered, [onA, onB], readAtOf)]).toEqual([askKey(onA)]);
    readAt.set("srv_b", 2);
    expect([...stillHidden(answered, [onA, onB], readAtOf)]).toEqual([askKey(onA)]);
    readAt.set("srv_a", 2);
    expect([...stillHidden(answered, [onA, onB], readAtOf)]).toEqual([]);
  });
});

describe("a host the app can't finish connecting to", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("can't be counted once connecting takes longer than the time limit", () => {
    const store = new HostAsksStore({ rpc: () => { throw new Error("no"); } }, { timeoutMs: 10_000 });
    store.setHosts([{ serverId: "s", label: "box", status: "connecting" }]);
    store.retain();
    expect(combinedCount(store.getSnapshot().hosts)).toEqual({ count: 0, uncounted: [], offline: [], loading: ["box"] });
    vi.advanceTimersByTime(10_000);
    expect(combinedCount(store.getSnapshot().hosts)).toEqual({ count: 0, uncounted: [], offline: ["box"], loading: [] });
  });
});

describe("answers given while a host can't be read", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  /** srv_b read once with A1 (a decision with a "Merge" button), then offline. */
  async function offline() {
    const env = setup("srv_a", "srv_b");
    const merge = ask("A1", "w", { kind: "decision", actions: [{ id: "a1", label: "Merge", kind: "resolve" }] });
    env.fakes.get("srv_b")!.asks = [merge];
    env.store.setHosts(env.summaries());
    env.store.retain();
    await flush();
    env.online.delete("srv_b");
    env.store.setHosts(env.summaries());
    const kept = env.host("srv_b").asks![0]!;
    const back = async () => {
      env.online.add("srv_b");
      env.store.setHosts(env.summaries());
      await flush();
    };
    const events: unknown[] = [];
    env.store.onQueued((event) => events.push(event));
    return { ...env, kept, back, events, fake: env.fakes.get("srv_b")! };
  }

  it("keeps the offline host's asks in Needs you", async () => {
    const { store, kept } = await offline();
    expect(store.isStale(kept)).toBe(true);
    expect(askQueue(store.getSnapshot().hosts.flatMap((h) => h.asks ?? []), new Set()).needs_you).toEqual([kept]);
  });

  it("sends a waiting answer on the first read after the host is back, when the ask didn't change", async () => {
    const { store, kept, back, events, fake } = await offline();
    store.queue(kept, { verb: "action", actionId: "a1", note: " ship it " });
    expect(store.getSnapshot().queued.get(askKey(kept))).toMatchObject({ verb: "action", what: 'chose "Merge"', note: "ship it" });
    // Nothing else goes out for it meanwhile.
    expect(() => store.guardSend(kept, "reply")).toThrow(/already waits for srv_b/);
    expect(() => store.queue(kept, { verb: "done" })).toThrow(/already waits/);
    await back();
    expect(fake.acts).toEqual([{ workspaceId: "w", id: "A1", verb: "action", actionId: "a1", note: "ship it" }]);
    expect(events).toEqual([{ key: askKey(kept), askId: "A1", serverId: "srv_b", what: 'chose "Merge"', outcome: "sent", notified: true }]);
    expect(store.getSnapshot().queued.size).toBe(0);
    // Like any answer, it waits for a read that started after it; the store reads the host again right away.
    // Read before going offline, on return, then once more after the answer.
    expect(fake.reads).toBe(3);
    expect(store.getSnapshot().awaiting.has(askKey(kept))).toBe(false);
  });

  it("sends nothing when the ask changed meanwhile, and puts the text back", async () => {
    const { store, kept, back, events, fake } = await offline();
    writeDraft("w", "A1", "", "srv_b");
    store.queue(kept, { verb: "reply", note: "use the old API" });
    fake.asks = [{ ...fake.asks[0]!, updatedAt: "2026-12-01T11:00:00Z", body: "Edited" }];
    await back();
    expect(fake.acts).toEqual([]);
    expect(events).toMatchObject([{ askId: "A1", outcome: "changed" }]);
    expect(readDraft("w", "A1", "srv_b")).toBe("use the old API");
    expect(store.getSnapshot().queued.size).toBe(0);
  });

  it("sends nothing when the ask is gone", async () => {
    const { store, kept, back, events, fake } = await offline();
    store.queue(kept, { verb: "done" });
    fake.asks = [];
    await back();
    expect(fake.acts).toEqual([]);
    expect(events).toMatchObject([{ askId: "A1", outcome: "closed", what: "marked it done" }]);
  });

  it("takes an answer back before the host is back", async () => {
    const { store, kept, back, fake } = await offline();
    writeDraft("w", "A1", "", "srv_b");
    store.queue(kept, { verb: "reply", note: "never mind" });
    expect(store.cancelQueued(askKey(kept))?.note).toBe("never mind");
    expect(readDraft("w", "A1", "srv_b")).toBe("never mind");
    expect(store.cancelQueued(askKey(kept))).toBeUndefined();
    await back();
    expect(fake.acts).toEqual([]);
  });

  it("puts the text back when sending fails, and locks the ask when the outcome is unknown", async () => {
    const { store, kept, back, events, fake } = await offline();
    writeDraft("w", "A1", "", "srv_b");
    fake.actBehaviour = { code: "DAEMON_REQUEST_TIMEOUT" };
    store.queue(kept, { verb: "reply", note: "ok" });
    await back();
    expect(fake.acts).toHaveLength(1);
    expect(events).toMatchObject([{ outcome: "failed", unknown: true }]);
    expect(readDraft("w", "A1", "srv_b")).toBe("ok");
    expect(store.getSnapshot().unknown.get(askKey(kept))?.phase).toBe("pending");
  });

  it("answers straight away once the host can be read: nothing waits", async () => {
    const { store, kept, back } = await offline();
    await back();
    expect(store.isStale(kept)).toBe(false);
    expect(() => store.queue(kept, { verb: "done" })).toThrow(/can be answered now/);
  });

  it("drops a removed host's waiting answers, their text back in the reply box", async () => {
    const { store, kept, summaries } = await offline();
    writeDraft("w", "A1", "", "srv_b");
    store.queue(kept, { verb: "reply", note: "later" });
    store.setHosts(summaries().filter((summary) => summary.serverId !== "srv_b"));
    expect(store.getSnapshot().queued.size).toBe(0);
    expect(readDraft("w", "A1", "srv_b")).toBe("later");
  });

  it("sends nothing when the ask's PR changed meanwhile, though the watcher left updatedAt alone", async () => {
    const pr = { number: 7, url: "u", state: "OPEN" as const, isDraft: false, reviewDecision: "APPROVED", checks: "passing" as const, mergeable: "MERGEABLE", fetchedAt: "t1" };
    const env = setup("srv_b");
    const fake = env.fakes.get("srv_b")!;
    fake.asks = [ask("A1", "w", { kind: "pr", pr })];
    env.store.setHosts(env.summaries());
    env.store.retain();
    await flush();
    env.online.delete("srv_b");
    env.store.setHosts(env.summaries());
    env.store.queue(env.host("srv_b").asks![0]!, { verb: "done" });
    // A newer fetch alone doesn't count; failing checks do.
    fake.asks = [ask("A1", "w", { kind: "pr", pr: { ...pr, fetchedAt: "t2", checks: "failing" } })];
    env.online.add("srv_b");
    env.store.setHosts(env.summaries());
    await flush();
    expect(fake.acts).toEqual([]);
  });

  it("locks the ask and keeps it out of Needs you while a waiting answer is on its way", async () => {
    const { store, kept, back, fake } = await offline();
    store.queue(kept, { verb: "done" });
    let release!: () => void;
    const rpc = fake.rpc.bind(fake);
    fake.rpc = () => {
      const inner = rpc();
      return {
        ...inner,
        rpc: (contract, input) =>
          contract.name === "asks.act" ? new Promise((resolve) => (release = () => resolve(inner.rpc(contract, input)))) : inner.rpc(contract, input),
      };
    };
    await back();
    expect(store.getSnapshot().queued.size).toBe(0);
    expect(store.getSnapshot().sending.has(askKey(kept))).toBe(true);
    release();
    await flush();
    expect(store.getSnapshot().sending.size).toBe(0);
  });

  it("runs what waited for a fresh read once the host is back", async () => {
    const { store, back } = await offline();
    const calls: string[] = [];
    store.afterFreshRead("srv_b", () => calls.push("later"));
    store.afterFreshRead("srv_a", () => calls.push("other host"));
    await back();
    expect(calls).toEqual(["later"]);
  });
});

describe("queuedOutcomeText", () => {
  it("says what happened to an answer that waited", () => {
    const base = { askId: "A3", what: 'chose "Merge"' };
    expect(queuedOutcomeText({ ...base, outcome: "sent", notified: true }, "work-box")).toBe('A3: your answer (chose "Merge") reached work-box.');
    expect(queuedOutcomeText({ ...base, outcome: "changed" }, "work-box")).toMatch(/^A3 changed on work-box .* wasn't sent/);
    expect(queuedOutcomeText({ ...base, outcome: "closed" }, "work-box")).toMatch(/no longer open on work-box/);
  });
});
