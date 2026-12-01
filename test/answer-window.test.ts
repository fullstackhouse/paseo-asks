import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, describe, vi } from "vitest";
import { Outbox } from "../server/outbox";
import { AsksService } from "../server/service";
import { AskStore } from "../server/store";
import { Answers } from "../client/answers";
import { HostAsksStore, type FocusSource } from "../client/host-store";
import { askKey } from "../client/hosted";
import { sendChange } from "../client/send-change";
import type { Ask } from "../shared/asks";

/**
 * The window after an answer succeeded and before a read of its host that started afterwards: the store's copy of the
 * ask still says open, and the real AsksService accepts a second answer whatever the status. Review round 2 of #122.
 */
async function setup(options: { focus?: FocusSource } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "asks-window-"));
  const db = new AskStore(dir);
  const outbox = new Outbox(dir, { state: async () => "working", send: async () => {} } as never);
  const queued = vi.spyOn(outbox, "enqueue");
  const service = new AsksService(db, outbox, async () => "w");
  await service.callTool("agent-1", "ask_create", {
    kind: "followup",
    title: "Merge?",
    actions: [
      { label: "Merge", kind: "send", prompt: "merge it" },
      { label: "Leave", kind: "resolve" },
    ],
  });
  await service.callTool("agent-1", "ask_create", { kind: "question", title: "Other?", actions: [] });
  let gate: Promise<void> | undefined;
  let fail: Error | undefined;
  let online = true;
  const answers = new Answers();
  const store = new HostAsksStore(
    {
      rpc: () => {
        if (!online) throw Object.assign(new Error("offline"), { code: "host_disconnected" });
        return {
          rpc: async () => {
            const asks = structuredClone(db.list("w"));
            const failure = fail;
            if (gate) await gate;
            if (failure) throw failure;
            return { asks };
          },
          subscribe: () => Object.assign(() => undefined, { ready: Promise.resolve() }),
        };
      },
    } as never,
    { timeoutMs: 200, answers, ...options },
  );
  const summary = () => [{ serverId: "srv", label: "laptop", status: online ? ("online" as const) : ("offline" as const) }];
  store.setHosts(summary());
  store.retain();
  await settleAll();
  queued.mockClear();
  const shownAsk = (id: string) => store.getSnapshot().hosts[0]!.asks!.find((ask) => ask.id === id)!;
  /** One tap through the real send path (`sendChange`), then the follow-up read `afterAnswer` asks for. */
  const tap = async (id: string, input: { verb: "action" | "undo" | "reply" | "discuss"; actionId?: string; note?: string }) => {
    const ask = shownAsk(id);
    await sendChange(store, "laptop", ask, input, async () => {
      if (input.verb === "discuss") return { agentId: "explainer" };
      return service.act({ workspaceId: "w", id, ...input } as never);
    });
    store.refresh("srv");
  };
  return {
    db,
    store,
    queued,
    tap,
    shownAsk,
    setGate: (next?: Promise<void>) => (gate = next),
    setFail: (next?: Error) => (fail = next),
    reconnect() {
      online = false;
      store.setHosts(summary());
      online = true;
      store.setHosts(summary());
    },
    remove: () => store.setHosts([]),
    lockedOnHost: (id: string) => {
      try {
        answers.guard("srv", "laptop", db.get("w", id)!, "reply")();
        return false;
      } catch {
        return true;
      }
    },
    awaiting: (id: string) => store.getSnapshot().awaiting.has(askKey(shownAsk(id))),
  };
}

const settleAll = () => new Promise((resolve) => setTimeout(resolve, 20));
const never = () => new Promise<void>(() => undefined);
function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
}
const refused = { code: "send_refused" };

describe("after an answer succeeds", () => {
  afterEach(() => vi.useRealTimers());

  it("A: refuses a second answer while the follow-up read is slow, and sends nothing", async () => {
    const t = await setup();
    t.setGate(never());
    await t.tap("A1", { verb: "action", actionId: "a1" });
    await expect(t.tap("A1", { verb: "action", actionId: "a2" })).rejects.toMatchObject(refused);
    expect(t.queued).toHaveBeenCalledTimes(1);
    expect(t.awaiting("A1")).toBe(true);
  });

  it("B: an older read that lands after the answer neither releases it nor makes it answerable", async () => {
    const t = await setup();
    const older = gate();
    t.setGate(older.promise);
    t.store.refresh("srv"); // a poll that started before the answer, carrying the ask as it was
    await settleAll();
    await t.tap("A1", { verb: "action", actionId: "a1" });
    t.setGate(never());
    older.open();
    await settleAll();
    // The store now holds the old copy (open), but the ask stays locked and hidden from Needs you.
    expect(t.shownAsk("A1").status).toBe("open");
    expect(t.awaiting("A1")).toBe(true);
    await expect(t.tap("A1", { verb: "action", actionId: "a2" })).rejects.toMatchObject(refused);
    expect(t.queued).toHaveBeenCalledTimes(1);
  });

  it("releases once a read that started after the answer has been applied", async () => {
    const t = await setup();
    await t.tap("A1", { verb: "action", actionId: "a1" });
    await settleAll();
    expect(t.awaiting("A1")).toBe(false);
    expect(t.shownAsk("A1").status).toBe("in_progress");
  });

  it("doesn't release on a failed or abandoned read", async () => {
    const t = await setup();
    t.setFail(Object.assign(new Error("boom"), { code: "handler_error" }));
    await t.tap("A1", { verb: "action", actionId: "a1" });
    await settleAll();
    expect(t.awaiting("A1")).toBe(true);
    t.setFail(undefined);
    t.setGate(never());
    t.store.refresh("srv");
    await new Promise((resolve) => setTimeout(resolve, 250)); // the read is abandoned at its time limit
    expect(t.awaiting("A1")).toBe(true);
    await expect(t.tap("A1", { verb: "action", actionId: "a2" })).rejects.toMatchObject(refused);
  });

  it("survives a reconnect, and a host that is removed and comes back", async () => {
    const t = await setup();
    t.setGate(never());
    await t.tap("A1", { verb: "action", actionId: "a1" });
    t.reconnect();
    await settleAll();
    expect(t.awaiting("A1")).toBe(true);
    t.setGate(undefined);
    t.reconnect();
    await settleAll();
    expect(t.awaiting("A1")).toBe(false);
    t.setGate(never());
    await t.tap("A1", { verb: "reply", note: "and tag it" });
    t.remove();
    t.reconnect();
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Nothing about it has been read since the answer.
    expect(t.lockedOnHost("A1")).toBe(true);
  });

  it("lets Undo through right after the answer, then locks answering until a read after the Undo", async () => {
    const t = await setup();
    t.setGate(never());
    await t.tap("A1", { verb: "action", actionId: "a1" });
    await t.tap("A1", { verb: "undo" });
    expect(t.db.get("w", "A1")!.status).toBe("open");
    await expect(t.tap("A1", { verb: "action", actionId: "a2" })).rejects.toMatchObject(refused);
    t.setGate(undefined);
    await new Promise((resolve) => setTimeout(resolve, 250)); // the hung read is abandoned at its time limit
    t.store.refresh("srv");
    await settleAll();
    // A fresh read after the Undo: answerable again.
    await t.tap("A1", { verb: "action", actionId: "a2" });
    expect(t.db.get("w", "A1")!.status).toBe("done");
  });

  it("keeps another ask on the same host answerable", async () => {
    const t = await setup();
    t.setGate(never());
    await t.tap("A1", { verb: "action", actionId: "a1" });
    await t.tap("A2", { verb: "reply", note: "yes" });
    expect(t.queued).toHaveBeenCalledTimes(2);
  });

  it("doesn't lock answering after Discuss, which doesn't answer the ask; a double tap on Discuss is still refused", async () => {
    const t = await setup();
    t.setGate(never());
    let finish!: () => void;
    const first = sendChange(t.store, "laptop", t.shownAsk("A1"), { verb: "discuss" }, () => new Promise<void>((resolve) => (finish = resolve)));
    await expect(sendChange(t.store, "laptop", t.shownAsk("A1"), { verb: "discuss" }, async () => undefined)).rejects.toMatchObject(refused);
    finish();
    await first;
    expect(t.awaiting("A1")).toBe(false);
    await t.tap("A1", { verb: "action", actionId: "a1" });
    expect(t.queued).toHaveBeenCalledTimes(1);
  });

  it("still records a handler_error as an unknown outcome, and a read that started before it never settles it", async () => {
    const t = await setup();
    const older = gate();
    t.setGate(older.promise);
    t.store.refresh("srv");
    await settleAll();
    const ask = t.shownAsk("A1");
    await expect(
      sendChange(t.store, "laptop", ask, { verb: "action", actionId: "a1" }, async () => {
        await t.db.update("w", "A1", { status: "in_progress" });
        throw Object.assign(new Error("Request failed: Plugin RPC timed out"), { code: "handler_error" });
      }),
    ).rejects.toMatchObject({ code: "handler_error" });
    expect(t.store.getSnapshot().unknown.get(askKey(ask))).toMatchObject({ reason: "host_error", phase: "pending" });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 10_000); // past the grace: only the read's start decides
    older.open();
    await Promise.resolve();
    vi.useRealTimers();
    await settleAll();
    expect(t.store.getSnapshot().unknown.get(askKey(ask))?.phase).toBe("pending");
  });
});

describe("a listener that throws", () => {
  it("neither fails an answer that landed nor leaves its ask stuck on its way", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const answers = new Answers();
    answers.subscribe(() => {
      throw new Error("boom");
    });
    answers.onOutdated(() => {
      throw new Error("boom");
    });
    const ask = { id: "A1", workspaceId: "w", actions: [] } as unknown as Ask;
    const guard = {
      guardSend: (target: Ask, verb: "reply") => answers.guard("srv", "laptop", target, verb),
      sent: (target: Ask, verb: "reply") => answers.sent("srv", target, verb),
      markUnknown: (target: Ask, unknown: never) => answers.markUnknown("srv", target, unknown),
    } as never;
    await expect(sendChange(guard, "laptop", ask, { verb: "reply" }, async () => "landed")).resolves.toBe("landed");
    expect(() => answers.guard("srv", "laptop", ask, "undo")()).not.toThrow();
    await expect(
      sendChange(guard, "laptop", ask, { verb: "undo" }, async () => Promise.reject(new Error("lost"))),
    ).rejects.toThrow("lost");
    expect(answers.unknownOf("srv", ask)?.phase).toBe("pending");
    vi.restoreAllMocks();
  });
});

class Focus implements FocusSource {
  focused = true;
  private listeners = new Set<() => void>();
  constructor(readonly suspendsInBackground: boolean) {}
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

describe("coming back from the background", () => {
  afterEach(() => vi.useRealTimers());

  it("on native, shows even a subscribed host as being read again, and an older read in flight doesn't make it current", async () => {
    const focus = new Focus(true);
    const t = await setup({ focus });
    focus.set(false);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 60_000);
    const older = gate();
    t.setGate(older.promise);
    t.store.refresh("srv"); // e.g. a change event read that started while still in the background
    focus.set(true);
    vi.useRealTimers();
    expect(t.store.getSnapshot().hosts[0]!.problem).toEqual({ kind: "loading" });
    t.setGate(never());
    older.open();
    await settleAll();
    expect(t.store.getSnapshot().hosts[0]!.problem).toEqual({ kind: "loading" });
    t.setGate(undefined);
    await new Promise((resolve) => setTimeout(resolve, 250)); // the hung follow-up read is abandoned
    t.store.refresh("srv");
    await settleAll();
    expect(t.store.getSnapshot().hosts[0]!.problem).toBeUndefined();
  });

  it("on web and desktop, keeps a subscribed host current across a tab switch", async () => {
    const focus = new Focus(false);
    const t = await setup({ focus });
    focus.set(false);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 60_000);
    t.setGate(never());
    focus.set(true);
    vi.useRealTimers();
    expect(t.store.getSnapshot().hosts[0]!.problem).toBeUndefined();
  });
});

describe("a subscription handle without `ready`", () => {
  afterEach(() => vi.useRealTimers());

  it("isn't taken as live: the 4 s poll stays", async () => {
    vi.useFakeTimers();
    let reads = 0;
    const ask = { id: "A1", workspaceId: "w", ownerAgentId: "a", kind: "question", title: "t", actions: [], links: [], status: "open", createdAt: "x", updatedAt: "x" } as Ask;
    const store = new HostAsksStore({
      rpc: () => ({
        rpc: async () => {
          reads++;
          return { asks: [ask] };
        },
        subscribe: () => Object.assign(() => undefined, {}),
      }),
    });
    store.setHosts([{ serverId: "srv", label: "laptop", status: "online" }]);
    store.retain();
    await vi.advanceTimersByTimeAsync(0);
    const base = reads;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reads - base).toBe(15);
  });
});
