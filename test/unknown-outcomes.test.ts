import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Outbox, type AgentState, type Courier } from "../server/outbox";
import { AsksService } from "../server/service";
import { AskStore } from "../server/store";
import { actOnAsk, type Ask } from "../shared/asks";
import { answerWhat, isLocking, sendFailure, seen, settle, trimmedNote, type SendVerb } from "../client/all-hosts";
import { HostAsksStore, type HostClients, type HostRpc } from "../client/host-store";
import { askKey, hostOf, withHost } from "../client/hosted";
import { readDraft, writeDraft } from "../client/drafts";

const coded = (code: string | undefined, message: string, extra: Record<string, unknown> = {}) =>
  Object.assign(new Error(message), code === undefined ? {} : { code }, extra);

describe("sendFailure: only errors that prove nothing was sent are definite", () => {
  const cases: [string, Error, boolean][] = [
    // Paseo's DaemonClient: no response within 60 s on a live connection, and a queued request that timed out.
    ["DAEMON_REQUEST_TIMEOUT, sent", coded("DAEMON_REQUEST_TIMEOUT", "No response to plugin.rpc.invoke.request after 60000ms"), true],
    ["DAEMON_REQUEST_TIMEOUT, queued", coded("DAEMON_REQUEST_TIMEOUT", "Timed out waiting for connection to send message"), true],
    ["DAEMON_CONNECTION_LOST after sending", coded("DAEMON_CONNECTION_LOST", "Connection lost", { outcome: "unknown" }), true],
    ["DAEMON_CONNECTION_LOST before sending", coded("DAEMON_CONNECTION_LOST", "Transport not connected"), false],
    ["invalid_response", coded("invalid_response", "does not match its contract"), true],
    ["handler_error", coded("handler_error", "Request failed: Plugin RPC timed out: paseo-asks.invoke"), true],
    ["no code (closed client)", new Error("Daemon client closed"), true],
    ["unknown code", coded("forbidden", "nope"), true],
    ["host_unknown", coded("host_unknown", "Unknown Paseo host: s"), false],
    ["host_disconnected", coded("host_disconnected", "Paseo host is disconnected: s"), false],
    ["connection_changed", coded("connection_changed", "Paseo connection changed"), false],
    ["plugin_unavailable", coded("plugin_unavailable", "not running"), false],
    ["plugin_stopped", coded("plugin_stopped", "Plugin has stopped"), false],
    ["send_refused", coded("send_refused", "Not sent: laptop can't be read now."), false],
  ];
  for (const [name, error, unknown] of cases) {
    it(`${name}: ${unknown ? "unknown" : "nothing was sent"}`, () => {
      const failure = sendFailure(error, "laptop");
      expect(failure.unknown).toBe(unknown);
      if (unknown) {
        expect(failure.reason).toBeDefined();
        expect(failure.message).toMatch(/^This may or may not have reached laptop/);
        expect(failure.message).toMatch(/check it before sending again/);
      }
    });
  }

  it("trusts fewer codes from useRpc, which calls the connection without getPluginRpc's checks", () => {
    const expected: Record<string, boolean> = {
      "DAEMON_CONNECTION_LOST before sending": false,
      send_refused: false,
    };
    for (const [name, error] of cases) {
      expect([name, sendFailure(error, "laptop", "useRpc").unknown]).toEqual([name, expected[name] ?? true]);
    }
  });

  it("reads useRpc's own parse failure as an answer it can't read", async () => {
    const error: unknown = await actOnAsk.output.parseAsync({ nope: true }).catch((failure: unknown) => failure);
    expect(sendFailure(error, "laptop", "useRpc")).toMatchObject({ unknown: true, reason: "unreadable_answer" });
  });

  it("relies on the Paseo version that marks sent requests (`outcome`), which the manifest requires", () => {
    const manifest = JSON.parse(readFileSync(join(import.meta.dirname, "../paseo-plugin.json"), "utf8"));
    const [, major, minor] = /^>=(\d+)\.(\d+)\./.exec(manifest.requirements.paseo)!.map(Number);
    expect(major! * 1000 + minor!).toBeGreaterThanOrEqual(13);
  });

  it("names why: a timeout is not a connection loss", () => {
    expect(sendFailure(cases[0]![1], "laptop").reason).toBe("timeout");
    expect(sendFailure(cases[2]![1], "laptop").reason).toBe("connection_lost");
    expect(sendFailure(cases[5]![1], "laptop").reason).toBe("host_error");
    expect(sendFailure(cases[6]![1], "laptop").reason).toBe("unexplained");
  });
});

class FakeCourier implements Courier {
  async state(): Promise<AgentState> {
    return "idle";
  }
  async send() {}
}

/** The real service writes the undo record `settle` reads, so a change to its `what` fails here. */
describe("settle against the real AsksService", () => {
  const WS = "wks_1";
  let service: AsksService;
  let store: AskStore;
  beforeEach(async () => {
    const dir = mkdtempSync(join(tmpdir(), "asks-settle-"));
    store = new AskStore(dir);
    service = new AsksService(store, new Outbox(dir, new FakeCourier()), async () => WS);
    await service.callTool("agent-1", "ask_create", {
      kind: "decision",
      title: "Squash-only merges?",
      actions: [
        { label: "Leave as is", kind: "resolve" },
        { label: "Squash only", kind: "resolve" },
        { label: "Merge", kind: "send", prompt: "merge it" },
      ],
    });
  });

  const pending = (before: Ask, verb: SendVerb, actionId?: string, note?: string) => ({
    verb,
    before: seen(before),
    what: answerWhat(before, verb, actionId, trimmedNote(note)),
    note: trimmedNote(note),
  });

  it("is reached when the ask carries this exact answer", async () => {
    const before = store.get(WS, "A1")!;
    await service.act({ workspaceId: WS, id: "A1", verb: "action", actionId: "a3", note: " now " });
    expect(settle(pending(before, "action", "a3", " now "), store.get(WS, "A1"))).toBe("reached");
  });

  it("is not reached by another answer, nor by the same button with another note", async () => {
    const before = store.get(WS, "A1")!;
    await service.act({ workspaceId: WS, id: "A1", verb: "action", actionId: "a3", note: "from my phone" });
    expect(settle(pending(before, "action", "a3", "now"), store.get(WS, "A1"))).toBe("changed");
    expect(settle(pending(before, "action", "a1"), store.get(WS, "A1"))).toBe("changed");
    expect(settle(pending(before, "drop"), store.get(WS, "A1"))).toBe("changed");
  });

  it("matches a reply by its text", async () => {
    const before = store.get(WS, "A1")!;
    await service.act({ workspaceId: WS, id: "A1", verb: "reply", note: "ship it" });
    expect(settle(pending(before, "reply", undefined, "ship it"), store.get(WS, "A1"))).toBe("reached");
    expect(settle(pending(before, "reply", undefined, "ship it later"), store.get(WS, "A1"))).toBe("changed");
  });

  it("matches done, drop, reopen and remind", async () => {
    const before = store.get(WS, "A1")!;
    await service.act({ workspaceId: WS, id: "A1", verb: "done" });
    expect(settle(pending(before, "done"), store.get(WS, "A1"))).toBe("reached");
    expect(settle(pending(before, "drop"), store.get(WS, "A1"))).toBe("changed");
  });

  it("says no sign, never 'didn't reach', when the ask is as the human saw it", () => {
    const before = store.get(WS, "A1")!;
    expect(settle(pending(before, "action", "a3"), store.get(WS, "A1"))).toBe("no_sign");
  });

  it("settles an undo by the ask being back as it was", async () => {
    await service.act({ workspaceId: WS, id: "A1", verb: "action", actionId: "a3" });
    const answered = store.get(WS, "A1")!;
    await service.act({ workspaceId: WS, id: "A1", verb: "undo" });
    expect(settle(pending(answered, "undo"), store.get(WS, "A1"))).toBe("reached");
    expect(settle(pending(answered, "undo"), answered)).toBe("no_sign");
  });

  it("settles Discuss by a new explainer on the ask", async () => {
    const before = store.get(WS, "A1")!;
    await store.update(WS, "A1", { discussionAgentId: "explainer-1" }, { touch: false });
    expect(settle(pending(before, "discuss"), store.get(WS, "A1"))).toBe("reached");
    expect(settle(pending(before, "discuss"), before)).toBe("no_sign");
    // Reopening a live discussion records nothing, so it never settles as reached.
    const discussed = store.get(WS, "A1")!;
    expect(settle(pending(discussed, "discuss"), discussed)).toBe("no_sign");
  });
});

// ---------------------------------------------------------------------------------------------------------------

const ask = (id: string, extra: Partial<Ask> = {}): Ask => ({
  id,
  workspaceId: "w",
  ownerAgentId: "agent-1",
  kind: "decision",
  title: id,
  actions: [{ id: "a1", label: "Merge", kind: "send" }],
  links: [],
  status: "open",
  createdAt: "2026-12-01T10:00:00Z",
  updatedAt: "2026-12-01T10:00:00Z",
  ...extra,
});

class Host {
  asks: Ask[] = [ask("A3")];
  reads = 0;
  hang = false;
  subscribed = 0;
  onEvent?: () => void;
  supportsSubscribe = true;
  rpc(): HostRpc {
    return {
      rpc: async () => {
        this.reads++;
        if (this.hang) return new Promise(() => undefined);
        return { asks: structuredClone(this.asks) };
      },
      subscribe: (_c, _i, onEvent) => {
        if (!this.supportsSubscribe) throw new Error("no subscriptions");
        this.subscribed++;
        this.onEvent = onEvent;
        return Object.assign(() => undefined, { ready: Promise.resolve(), release: async () => void this.subscribed-- });
      },
    };
  }
}

class Focus {
  focused = true;
  private listeners = new Set<() => void>();
  isFocused = () => this.focused;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  set(focused: boolean) {
    this.focused = focused;
    for (const listener of this.listeners) listener();
  }
}

const flush = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

function setup(options: { supportsSubscribe?: boolean } = {}) {
  const host = new Host();
  host.supportsSubscribe = options.supportsSubscribe ?? true;
  let online = true;
  const focus = new Focus();
  const clients: HostClients = {
    rpc: () => {
      if (!online) throw Object.assign(new Error("offline"), { code: "host_disconnected" });
      return host.rpc();
    },
  };
  const store = new HostAsksStore(clients, { focus });
  const summary = () => [{ serverId: "srv", label: "laptop", status: online ? ("online" as const) : ("offline" as const) }];
  store.setHosts(summary());
  store.retain();
  return {
    host,
    focus,
    store,
    goOffline() {
      online = false;
      store.setHosts(summary());
    },
    goOnline() {
      online = true;
      store.setHosts(summary());
    },
    shown: () => store.getSnapshot().hosts[0]!.asks![0]!,
    pending: (shown: Ask) => store.getSnapshot().unknown.get(askKey(shown)),
  };
}

describe("an unknown outcome on the store", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("stays locked when a read shows no sign of it, until the human confirms they checked", async () => {
    const t = setup();
    await flush();
    const shown = t.shown();
    t.store.markUnknown(shown, { verb: "action", reason: "timeout", actionId: "a1" });
    expect(isLocking(t.pending(shown))).toBe(true);
    vi.advanceTimersByTime(3000);
    await flush();
    expect(t.pending(shown)?.phase).toBe("no_sign");
    expect(isLocking(t.pending(shown))).toBe(true);
    expect(() => t.store.guardSend(shown, "action")).toThrow(/check/i);
    t.store.confirmChecked(askKey(shown));
    expect(t.pending(shown)?.phase).toBe("watching");
    expect(isLocking(t.pending(shown))).toBe(false);
  });

  it("still settles as reached, and clears the matching draft, when the answer arrives after the human confirmed", async () => {
    const t = setup();
    await flush();
    const shown = t.shown();
    writeDraft("w", "A3", "ship it", "srv");
    t.store.markUnknown(shown, { verb: "reply", reason: "timeout", note: "ship it" });
    vi.advanceTimersByTime(3000);
    await flush();
    t.store.confirmChecked(askKey(shown));
    const settled: string[] = [];
    t.store.onSettled((event) => settled.push(event.settlement));
    // The host applies it late (a handler that outlived the timeout).
    t.host.asks = [
      ask("A3", {
        status: "in_progress",
        updatedAt: "2026-12-01T10:09:00Z",
        outcome: { note: "ship it", by: "human", at: "2026-12-01T10:09:00Z" },
        undo: { at: "2026-12-01T10:09:00Z", what: 'replied "ship it"', deliveryIds: [], prev: { status: "open", updatedAt: shown.updatedAt } },
      }),
    ];
    t.host.onEvent!();
    await flush();
    expect(settled).toEqual(["reached"]);
    expect(t.pending(shown)).toBeUndefined();
    expect(readDraft("w", "A3", "srv")).toBe("");
  });

  it("keeps the text when it settles as reached but the draft has changed since", async () => {
    const t = setup();
    await flush();
    const shown = t.shown();
    writeDraft("w", "A3", "ship it\n\nand tag it", "srv");
    t.store.markUnknown(shown, { verb: "reply", reason: "connection_lost", note: "ship it" });
    t.host.asks = [
      ask("A3", {
        status: "in_progress",
        updatedAt: "2026-12-01T10:09:00Z",
        undo: { at: "2026-12-01T10:09:00Z", what: 'replied "ship it"', deliveryIds: [], prev: { status: "open", updatedAt: shown.updatedAt } },
      }),
    ];
    vi.advanceTimersByTime(3000);
    await flush();
    expect(t.pending(shown)).toBeUndefined();
    expect(readDraft("w", "A3", "srv")).toBe("ship it\n\nand tag it");
  });

  it("stays pending while reads fail or the host is offline", async () => {
    const t = setup();
    await flush();
    const shown = t.shown();
    t.store.markUnknown(shown, { verb: "done", reason: "connection_lost" });
    t.goOffline();
    vi.advanceTimersByTime(30_000);
    await flush();
    expect(t.pending(shown)?.phase).toBe("pending");
  });

  it("forgets a confirmed one once the human sends a new answer", async () => {
    const t = setup();
    await flush();
    const shown = t.shown();
    t.store.markUnknown(shown, { verb: "done", reason: "timeout" });
    vi.advanceTimersByTime(3000);
    await flush();
    t.store.confirmChecked(askKey(shown));
    // The copy from before the read that found no sign of it is too old to answer; the current one isn't.
    expect(() => t.store.guardSend(shown, "drop")).toThrow(/still being confirmed/);
    const done = t.store.guardSend(t.shown(), "drop");
    done();
    t.store.sent(shown, "drop");
    expect(t.pending(shown)).toBeUndefined();
  });
});

describe("the send guard", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("refuses a second send of the same ask while the first is on its way", async () => {
    const t = setup();
    await flush();
    const shown = t.shown();
    const done = t.store.guardSend(shown, "action");
    expect(() => t.store.guardSend({ ...shown }, "reply")).toThrow(expect.objectContaining({ code: "send_refused" }));
    done();
    expect(() => t.store.guardSend(shown, "reply")()).not.toThrow();
  });

  it("checks the store's state now, not what was rendered", async () => {
    const t = setup();
    await flush();
    const shown = t.shown();
    t.goOffline();
    expect(() => t.store.guardSend(shown, "action")).toThrow(/can't be read now/);
    t.goOnline();
    // Back online but not read yet: still not current.
    expect(() => t.store.guardSend(shown, "action")).toThrow(/can't be read now/);
    await flush();
    expect(() => t.store.guardSend(shown, "action")()).not.toThrow();
  });

  it("lets Undo through right after an answer, even before the host is read again, but not past an unknown outcome or a send in flight", async () => {
    const t = setup();
    await flush();
    const shown = t.shown();
    t.goOffline();
    expect(() => t.store.guardSend(shown, "undo")()).not.toThrow();
    t.goOnline();
    await flush();
    const inFlight = t.store.guardSend(shown, "action");
    expect(() => t.store.guardSend(shown, "undo")).toThrow(/already/i);
    inFlight();
    t.store.markUnknown(shown, { verb: "action", reason: "timeout", actionId: "a1" });
    expect(() => t.store.guardSend(shown, "undo")).toThrow(/check/i);
  });

  it("leaves asks without a host alone", () => {
    const t = setup();
    expect(hostOf(ask("A3"))).toBeUndefined();
    expect(() => t.store.guardSend(ask("A3"), "action")()).not.toThrow();
    expect(() => t.store.guardSend(ask("A3"), "action")()).not.toThrow();
  });
});

describe("polling and focus", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("polls every 4 s without a subscription and every 30 s with one", async () => {
    const plain = setup({ supportsSubscribe: false });
    await flush();
    const base = plain.host.reads;
    await vi.advanceTimersByTimeAsync(60_000);
    await flush();
    expect(plain.host.reads - base).toBe(15);

    const subscribed = setup();
    await flush();
    const start = subscribed.host.reads;
    await vi.advanceTimersByTimeAsync(60_000);
    await flush();
    // The backstop lands on a 4 s tick: every 32 s, about 2 a minute.
    expect(subscribed.host.reads - start).toBeGreaterThanOrEqual(1);
    expect(subscribed.host.reads - start).toBeLessThanOrEqual(2);
  });

  it("doesn't poll while the app is hidden, still reads on a change event, and reads at once when it's back", async () => {
    const t = setup();
    await flush();
    t.focus.set(false);
    const base = t.host.reads;
    vi.advanceTimersByTime(300_000);
    await flush();
    expect(t.host.reads).toBe(base);
    t.host.onEvent!();
    await flush();
    expect(t.host.reads).toBe(base + 1);
    t.focus.set(true);
    await flush();
    expect(t.host.reads).toBe(base + 2);
  });

  it("doesn't show a host without a subscription as current after a long hidden pause", async () => {
    const t = setup({ supportsSubscribe: false });
    await flush();
    t.focus.set(false);
    vi.advanceTimersByTime(60_000);
    t.host.hang = true;
    t.focus.set(true);
    await flush();
    expect(t.store.getSnapshot().hosts[0]!.problem).toEqual({ kind: "loading" });
  });

  it("keeps a subscribed host current after a pause: its changes were pushed", async () => {
    const t = setup();
    await flush();
    t.focus.set(false);
    vi.advanceTimersByTime(60_000);
    t.host.hang = true;
    t.focus.set(true);
    await flush();
    expect(t.store.getSnapshot().hosts[0]!.problem).toBeUndefined();
  });
});

describe("withHost keeps the routing data out of the wire", () => {
  it("is not in JSON", () => {
    expect(JSON.stringify(withHost(ask("A3"), "srv"))).not.toContain("srv");
  });
});
