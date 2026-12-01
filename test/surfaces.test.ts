import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createContext, createElement, useCallback, useContext, type ComponentType } from "react";
import TestRenderer, { act, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Outbox } from "../server/outbox";
import { AsksService } from "../server/service";
import { AskStore } from "../server/store";
import { OPEN_STATUSES, showsIn, type ActVerb, type Ask } from "../shared/asks";

/**
 * Answering an ask from every surface `contribute` registers, rendered as Paseo renders them: each host's installation
 * evaluates its own copy of the plugin, with its own QueryClient, and `useRpc` calls that host. React Query, the
 * AskStore and the AsksService are the real ones. Nothing here reaches into the client's modules, so the same file runs
 * against any version of them.
 */

type Invoke = (method: string, input: unknown) => Promise<unknown>;
const RpcContext = createContext<Invoke>(async () => {
  throw new Error("no installation");
});

vi.mock("react-native", () => ({
  Text: "Text",
  View: "View",
  Pressable: "Pressable",
  Platform: { OS: "ios" },
  StyleSheet: { create: (styles: unknown) => styles },
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
  PanResponder: { create: () => ({ panHandlers: {} }) },
  Animated: {
    View: "View",
    Value: class {
      setValue() {}
      interpolate() {
        return 0;
      }
    },
    spring: () => ({ start() {} }),
    timing: () => ({ start: (then?: () => void) => then?.() }),
  },
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  SidebarRow: ({ trailing }: { trailing?: unknown }) => trailing ?? null,
  Markdown: "Markdown",
  Menu: undefined,
  useRevealInScroll: undefined,
}));
const toasts: { text: string; action?: { label: string; onPress(): void } }[] = [];
const toast = {
  show: (text: string, options?: { action?: { label: string; onPress(): void } }) => void toasts.push({ text, action: options?.action }),
  error: (text: string) => void toasts.push({ text }),
};
vi.mock("@getpaseo/plugin/client/react-native", () => ({
  Icon: "Icon",
  ScrollView: "ScrollView",
  TextInput: "TextInput",
  useToast: () => toast,
}));
const sdk: Record<string, unknown> = {};
vi.mock("@getpaseo/plugin/client", () => sdk);

const WS = "wks_1";
const pending = new Promise<never>(() => undefined);
const coded = (code: string | undefined, message: string, extra = {}) => Object.assign(new Error(message), code ? { code } : {}, extra);

/** One daemon running Asks, with the connection's misbehaviour under the test's control. */
class Daemon {
  readonly acts: { verb: ActVerb | "discuss"; actionId?: string; note?: string }[] = [];
  reads = 0;
  /** A read takes its snapshot when it starts and answers when this opens. */
  gate?: Promise<void>;
  /** How the next act or discuss ends for the app. `apply`: when it reaches the service. */
  next?: { error: Error; apply: "never" | "now" };
  holdAct?: Promise<void>;
  private constructor(
    readonly db: AskStore,
    readonly service: AsksService,
    readonly queued: ReturnType<typeof vi.spyOn>,
  ) {}

  static async start(): Promise<Daemon> {
    const dir = mkdtempSync(join(tmpdir(), "asks-surfaces-"));
    const db = new AskStore(dir);
    const outbox = new Outbox(dir, { state: async () => "working", send: async () => {} } as never);
    const service = new AsksService(db, outbox, async () => WS);
    const queued = vi.spyOn(outbox, "enqueue");
    const daemon = new Daemon(db, service, queued as never);
    const created = await service.callTool("agent-1", "ask_create", {
      kind: "followup",
      title: "Merge?",
      actions: [
        { label: "Merge", kind: "send", prompt: "merge it", recommended: true },
        { label: "Leave", kind: "resolve" },
      ],
    });
    if (created.isError) throw new Error(created.text);
    queued.mockClear();
    return daemon;
  }

  get ask(): Ask {
    return this.db.get(WS, "A1")!;
  }

  invoke: Invoke = async (method, input) => {
    if (method === "asks.list") {
      this.reads++;
      const { workspaceId, includeClosed } = input as { workspaceId?: string; includeClosed?: boolean };
      const asks = structuredClone(
        this.db
          .list()
          .filter((ask) => !workspaceId || showsIn(ask, workspaceId))
          .filter((ask) => includeClosed || OPEN_STATUSES.includes(ask.status)),
      );
      if (this.gate) await this.gate;
      return { asks };
    }
    if (method === "asks.act" || method === "asks.discuss") {
      const answer = input as { verb: ActVerb; actionId?: string; note?: string };
      this.acts.push(method === "asks.discuss" ? { ...answer, verb: "discuss" } : answer);
      const next = this.next;
      this.next = undefined;
      if (this.holdAct) await this.holdAct;
      const apply = async () =>
        method === "asks.discuss" ? { agentId: "explainer", created: true } : this.service.act(input as never);
      if (!next) return apply();
      if (next.apply === "now") await apply();
      throw next.error;
    }
    throw new Error(`unexpected ${method}`);
  };
}

type Surface = "panel" | "pill" | "chat" | "overview" | "inProgress" | "split" | "list" | "deck" | "sidebar";

/** One host's evaluation of the plugin in the app. */
class Installation {
  readonly queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  private components = {} as Record<string, ComponentType<Record<string, unknown>>>;
  private stop?: () => void;
  onChange?: () => void;
  readonly mounted: ReactTestRenderer[] = [];
  /** Late-bound, so a test can change how the daemon answers. */
  private readonly invoke: Invoke = (method, input) => this.daemon.invoke(method, input);

  constructor(
    readonly serverId: string,
    readonly label: string,
    readonly daemon: Daemon,
  ) {}

  async load(everyHost?: { hosts: Installation[] }): Promise<this> {
    vi.resetModules();
    for (const key of Object.keys(sdk)) delete sdk[key];
    const summaries = (everyHost?.hosts ?? []).map(({ serverId, label }) => ({ serverId, label, status: "online" }));
    Object.assign(sdk, {
      useRpc: (contract: { name: string; output: { parseAsync(value: unknown): Promise<unknown> } }) => {
        const invoke = useContext(RpcContext);
        // As @getpaseo/plugin's `callPluginRpc`.
        return useCallback(async (input: unknown) => contract.output.parseAsync(await invoke(contract.name, input)), [contract, invoke]);
      },
      useSettings: () => ({ status: "loading" }),
      useAgent: (_id: string, select: (agent: { workspaceId: string }) => unknown) => select({ workspaceId: WS }),
      usePaseo: () => ({}),
      openExternalUrl: async () => undefined,
      useDictation: () => dictation,
      useBlockPanelSwipes: undefined,
      getPluginRpc: undefined,
      useHosts: undefined,
      getPaseoClient: undefined,
      ...(everyHost && {
        useHosts: () => summaries,
        getPluginRpc: (serverId: string) => {
          const target = everyHost.hosts.find((host) => host.serverId === serverId)!;
          return {
            rpc: (contract: { name: string }, input: unknown) => target.daemon.invoke(contract.name, input),
            subscribe: () => Object.assign(() => undefined, { ready: Promise.resolve() }),
          };
        },
      }),
    });
    const { default: contribute } = await import("../index.client");
    const add = (name: string) => (item: { Component: ComponentType<Record<string, unknown>> }) => void (this.components[name] = item.Component);
    const client = {
      addWorkspacePanel: add("panel"),
      addScreen: add("screen"),
      addSettingsScreen() {},
      addSidebarHeaderItem: add("sidebar"),
      addCommandCenterItem() {},
      addTimelineTransformer() {},
      addTimelineRenderer: (item: { kind: string; Component: ComponentType<Record<string, unknown>> }) => {
        if (item.kind === "ask-card") this.components.chat = item.Component;
      },
      addComposerPill: ({ button }: { button: { behavior: { Content: ComponentType<Record<string, unknown>> } } }) => {
        this.components.pill = button.behavior.Content;
        return { update() {}, remove() {} };
      },
      addWorkspaceSummaryItem: ({ EntryComponent }: { EntryComponent: ComponentType<Record<string, unknown>> }) => {
        this.components.overview = EntryComponent;
        return { update() {}, remove() {} };
      },
      playAudio: async () => undefined,
      openScreen() {},
      subscribe: (_contract: unknown, _input: unknown, onEvent: () => void) => {
        this.onChange = onEvent;
        return () => undefined;
      },
      rpc: (contract: { name: string }, input: unknown) => this.daemon.invoke(contract.name, input),
      paseo: {
        agents: {
          list: async () => ({
            subscription: {
              subscribe: ({ snapshot }: { snapshot(value: unknown): void }) =>
                snapshot({ entries: [{ agent: { id: "agent-1", workspaceId: WS } }] }),
            },
          }),
        },
        workspaces: { list: () => pending },
      },
    };
    this.stop = contribute(client as never) as () => void;
    await settle();
    return this;
  }

  async mount(surface: Surface): Promise<Shown> {
    const base = {
      theme: { colors: {} },
      host: { id: this.serverId, label: this.label },
      layout: { compact: surface !== "split", platform: "web" },
      params: surface === "deck" ? { view: "cards" } : {},
      workspaceId: WS,
      openScreen() {},
      close() {},
    };
    const element = {
      panel: () => createElement(this.components.panel!, base),
      pill: () => createElement(this.components.pill!, { ...base, context: "agent", agentId: "agent-1" }),
      chat: () =>
        createElement(this.components.chat!, {
          ...base,
          agentId: "agent-1",
          item: { data: { askId: "A1", verb: "create", call: this.daemon.ask.lastCall, snapshot: {}, changed: [] } },
        }),
      overview: () => createElement(this.components.overview!, { ...base, entryId: "A1", defaultExpanded: true }),
      inProgress: () => createElement(this.components.overview!, { ...base, entryId: "A1", defaultExpanded: true }),
      split: () => createElement(this.components.screen!, base),
      list: () => createElement(this.components.screen!, base),
      deck: () => createElement(this.components.screen!, base),
      sidebar: () => createElement(this.components.sidebar!, base),
    }[surface]();
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        createElement(QueryClientProvider, { client: this.queryClient }, createElement(RpcContext.Provider, { value: this.invoke }, element)),
      );
    });
    await settle();
    this.mounted.push(renderer);
    const shown = new Shown(renderer);
    // A phone opens the screen as the card deck.
    if (surface === "list" && !(await shown.press("Show as list"))) throw new Error("no list");
    await shown.open();
    return shown;
  }

  async unload() {
    await act(async () => {
      for (const renderer of this.mounted.splice(0)) renderer.unmount();
    });
    this.stop?.();
    this.queryClient.clear();
  }
}

class Shown {
  constructor(private readonly renderer: ReactTestRenderer) {}

  private pressables(label: RegExp | string): ReactTestInstance[] {
    return this.renderer.root.findAll(
      (node) =>
        (node.type as unknown) === "Pressable" &&
        (typeof label === "string" ? node.props.accessibilityLabel === label : label.test(node.props.accessibilityLabel ?? "")),
    );
  }

  /** Opens A1's row if this surface shows one that is folded. */
  async open() {
    if (this.renderer.toJSON() === null || this.text().includes("Reply to the agent") || this.pressables("Take over").length) return;
    const [row] = this.pressables(/^(A1: )?Merge\?/);
    if (row) await act(async () => row.props.onPress());
    await settle();
  }

  /** Selects a row of the split view. */
  async openRow(label: RegExp) {
    const [row] = this.pressables(label);
    if (row) await act(async () => row.props.onPress());
    await settle();
  }

  /** The button's handler as it is rendered now, the way a finger already on its way down has it; undefined when off. */
  handler(label: string): (() => void) | undefined {
    const [button] = this.pressables(label);
    return button && !button.props.disabled ? button.props.onPress : undefined;
  }

  /** Presses a button the way a person can: only when it is there and on. */
  async press(label: string): Promise<boolean> {
    const handler = this.handler(label);
    if (handler) await act(async () => handler());
    await settle();
    return handler !== undefined;
  }

  async type(text: string) {
    const [input] = this.renderer.root.findAll((node) => (node.type as unknown) === "TextInput");
    await act(async () => input!.props.onChangeText(text));
  }

  draft(): string | undefined {
    return this.renderer.root.findAll((node) => (node.type as unknown) === "TextInput")[0]?.props.value;
  }

  text(): string {
    return JSON.stringify(this.renderer.toJSON());
  }
}

const dictation = {
  available: true,
  status: "idle" as string,
  partialText: "",
  start: async () => undefined,
  stop: async () => "ship it" as string | null,
  cancel() {},
};

const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 25))));
const never = () => new Promise<void>(() => undefined);
function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
}
/** Moves the clock past the 3 s an unknown outcome waits before a read may settle it. */
const skipGrace = () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 10_000);
};

const TIMEOUT = () => coded("DAEMON_REQUEST_TIMEOUT", "No response to plugin.rpc.invoke.request after 60000ms");

let installations: Installation[] = [];
async function install(daemon: Daemon, serverId = "srv_a", label = "work-box", everyHost = false): Promise<Installation> {
  const installation = new Installation(serverId, label, daemon);
  installations.push(installation);
  return installation.load(everyHost ? { hosts: [installation] } : undefined);
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const { error } = console;
  vi.spyOn(console, "error").mockImplementation((...args) => {
    if (!String(args[0]).includes("react-test-renderer is deprecated")) error(...args);
  });
  toasts.length = 0;
  dictation.status = "idle";
  // Locks may outlive an installation; each test starts like a fresh app.
  for (const key of Object.getOwnPropertySymbols(globalThis)) {
    if (key.description?.startsWith("paseo-asks")) delete (globalThis as unknown as Record<symbol, unknown>)[key];
  }
});
afterEach(async () => {
  vi.useRealTimers();
  for (const installation of installations) await installation.unload();
  installations = [];
  vi.restoreAllMocks();
});

/** Every surface that answers through `useRpc`. */
const ANSWERING = ["panel", "pill", "chat", "overview", "split", "list", "deck"] as const;

describe.each(ANSWERING)("%s: an answer that timed out", (surface) => {
  it("can't be sent a second time, and the text stays", async () => {
    const daemon = await Daemon.start();
    const shown = await (await install(daemon)).mount(surface);
    await shown.type("after lunch");
    daemon.next = { error: TIMEOUT(), apply: "never" };
    expect(await shown.press("Merge")).toBe(true);
    await shown.open();
    await shown.press("Leave");
    await shown.press("Send reply");
    expect(daemon.acts.map((sent) => sent.actionId ?? sent.verb)).toEqual(["a1"]);
    expect(shown.draft()).toBe("after lunch");
    expect(toasts.map(({ text }) => text).join()).toMatch(/may or may not have reached work-box/);
    expect(shown.text() + toasts.map(({ text }) => text).join()).not.toMatch(/didn't reach|not sent|nothing was sent/i);
  });
});

describe.each(ANSWERING)("%s: right after an answer", (surface) => {
  it("can't be answered again until a read that started after the answer", async () => {
    const daemon = await Daemon.start();
    const shown = await (await install(daemon)).mount(surface);
    daemon.gate = never();
    expect(await shown.press("Merge")).toBe(true);
    await shown.open();
    await shown.press("Leave");
    expect(daemon.acts.map((sent) => sent.actionId)).toEqual(["a1"]);
    expect(daemon.queued).toHaveBeenCalledTimes(1);
  });
});

describe("a surface whose copy is older than the answer", () => {
  it("cached data: reopening a panel doesn't offer an ask answered in the chat meanwhile", async () => {
    const daemon = await Daemon.start();
    const app = await install(daemon);
    await app.mount("panel");
    await act(async () => app.mounted.splice(0)[0]!.unmount());
    const chat = await app.mount("chat");
    daemon.gate = never();
    await chat.press("Merge");
    const panel = await app.mount("panel");
    await panel.press("Leave");
    expect(daemon.acts.map((sent) => sent.actionId)).toEqual(["a1"]);
  });

  it("first read: one that started before the answer and lands after it doesn't offer the ask", async () => {
    const daemon = await Daemon.start();
    const app = await install(daemon);
    const chat = await app.mount("chat");
    const older = gate();
    daemon.gate = older.promise;
    // The panel has nothing cached, so React Query keeps this first read even when it is invalidated.
    const panel = await app.mount("panel");
    daemon.gate = never();
    await chat.press("Merge");
    older.open();
    await settle();
    await panel.open();
    await panel.press("Leave");
    expect(daemon.acts.map((sent) => sent.actionId)).toEqual(["a1"]);
  });

  it("refetch: an older read that lands after a newer one is dropped by React Query", async () => {
    const daemon = await Daemon.start();
    const app = await install(daemon);
    const panel = await app.mount("panel");
    const older = gate();
    daemon.gate = older.promise;
    await act(async () => app.onChange!()); // a pushed change starts a read before the answer
    daemon.gate = undefined;
    await panel.press("Merge");
    older.open();
    await settle();
    await panel.open();
    expect(await panel.press("Leave")).toBe(false);
    expect(daemon.acts).toHaveLength(1);
  });
});

describe.each(["split", "deck", "list"] as const)("%s on an older app", (surface) => {
  it("doesn't offer the ask when its first read is still the one React Query keeps from before the answer", async () => {
    const daemon = await Daemon.start();
    const app = await install(daemon);
    const chat = await app.mount("chat");
    const older = gate();
    daemon.gate = older.promise;
    const screen = await app.mount(surface === "list" ? "deck" : surface);
    daemon.gate = never();
    await chat.press("Merge");
    older.open();
    await settle();
    if (surface === "list") await screen.press("Show as list");
    await screen.open();
    await screen.press("Leave");
    expect(daemon.acts).toHaveLength(1);
  });
});

describe("every way of changing an ask", () => {
  it("two taps on handlers already rendered send once", async () => {
    const daemon = await Daemon.start();
    const shown = await (await install(daemon)).mount("panel");
    const hold = gate();
    daemon.holdAct = hold.promise;
    const [merge, leave] = [shown.handler("Merge")!, shown.handler("Leave")!];
    await act(async () => {
      merge();
      leave();
    });
    hold.open();
    await settle();
    expect(daemon.acts).toHaveLength(1);
  });

  it("two surfaces, one after the other: the second can't send while the first is on its way", async () => {
    const daemon = await Daemon.start();
    const app = await install(daemon);
    const panel = await app.mount("panel");
    const chat = await app.mount("chat");
    const hold = gate();
    daemon.holdAct = hold.promise;
    await panel.press("Merge");
    await chat.press("Leave");
    hold.open();
    await settle();
    expect(daemon.acts).toHaveLength(1);
  });

  it.each(["Mark done", "Drop ask", "Discuss"])("%s can't follow an answer that timed out", async (item) => {
    const daemon = await Daemon.start();
    const shown = await (await install(daemon)).mount("panel");
    daemon.next = { error: TIMEOUT(), apply: "never" };
    await shown.press("Merge");
    await shown.press(item);
    expect(daemon.acts).toHaveLength(1);
  });

  it("Discuss that timed out locks answering", async () => {
    const daemon = await Daemon.start();
    const shown = await (await install(daemon)).mount("panel");
    daemon.next = { error: TIMEOUT(), apply: "never" };
    await shown.press("Discuss");
    await shown.press("Merge");
    expect(daemon.acts.map(({ verb }) => verb)).toEqual(["discuss"]);
  });

  it.each(["Remind agent", "Take over"])("Overview, in progress: %s that timed out can't be sent again", async (label) => {
    const daemon = await Daemon.start();
    await daemon.db.update(WS, "A1", { status: "in_progress" });
    const shown = await (await install(daemon)).mount("inProgress");
    daemon.next = { error: TIMEOUT(), apply: "never" };
    expect(await shown.press(label)).toBe(true);
    await shown.press("Remind agent");
    await shown.press("Take over");
    expect(daemon.acts).toHaveLength(1);
    expect(shown.text()).toContain("This may or may not have reached work-box");
  });

  it("voice: a dictated reply that timed out is kept as text and locks the ask", async () => {
    const daemon = await Daemon.start();
    const shown = await (await install(daemon)).mount("deck");
    daemon.next = { error: TIMEOUT(), apply: "never" };
    dictation.status = "recording";
    await shown.type("first");
    expect(await shown.press("Send what you said")).toBe(true);
    dictation.status = "idle";
    await shown.type(shown.draft()!); // re-renders the card, as a dictation status change does
    await shown.press("Leave");
    expect(daemon.acts.map(({ verb }) => verb)).toEqual(["reply"]);
    expect(shown.draft()).toBe("first\n\nship it");
  });

  it("Undo works straight after an answer, then the ask waits for a fresh read again", async () => {
    const daemon = await Daemon.start();
    const shown = await (await install(daemon)).mount("panel");
    daemon.gate = never();
    await shown.press("Merge");
    await act(async () => toasts.at(-1)!.action!.onPress());
    await settle();
    expect(daemon.ask.status).toBe("open");
    await shown.open();
    await shown.press("Leave");
    expect(daemon.acts.map(({ verb }) => verb)).toEqual(["action", "undo"]);
  });

  it("an Undo that timed out locks the ask", async () => {
    const daemon = await Daemon.start();
    const app = await install(daemon);
    const shown = await app.mount("panel");
    await shown.press("Merge");
    daemon.next = { error: TIMEOUT(), apply: "now" };
    await act(async () => toasts.at(-1)!.action!.onPress());
    await settle();
    await act(async () => app.onChange!());
    await settle();
    await shown.open();
    await shown.press("Leave");
    expect(daemon.acts.map(({ verb }) => verb)).toEqual(["action", "undo"]);
  });
});

describe("the person's text", () => {
  it("typed on another surface while an answer is on its way stays, and Undo puts the sent text next to it", async () => {
    const daemon = await Daemon.start();
    const app = await install(daemon);
    const panel = await app.mount("panel");
    const chat = await app.mount("chat");
    await panel.type("ship it");
    const hold = gate();
    daemon.holdAct = hold.promise;
    await panel.press("Merge");
    await chat.type("also tag it");
    hold.open();
    await settle();
    await chat.open();
    expect(daemon.acts[0]!.note).toBe("ship it");
    expect(chat.draft()).toBe("also tag it");
    await act(async () => toasts.at(-1)!.action!.onPress());
    await settle();
    await chat.open();
    expect(chat.draft()).toBe("also tag it\n\nship it");
  });

  it("a second press on Undo sends nothing, so the server's refusal can't lock the ask", async () => {
    const daemon = await Daemon.start();
    const app = await install(daemon);
    const panel = await app.mount("panel");
    await panel.press("Merge");
    const undo = toasts.at(-1)!.action!.onPress;
    await act(async () => undo());
    await settle();
    await act(async () => undo());
    await settle();
    await panel.open();
    expect(daemon.acts.map(({ verb }) => verb)).toEqual(["action", "undo"]);
    expect(panel.handler("Merge")).toBeDefined();
  });
});

describe("settling an unknown outcome", () => {
  const read = async (app: Installation) => {
    await act(async () => app.onChange!());
    await settle();
  };

  it("says there's no sign, stays locked until checked, never resends, then sends only on a new press", async () => {
    const daemon = await Daemon.start();
    const app = await install(daemon);
    const shown = await app.mount("panel");
    await shown.type("after lunch");
    daemon.next = { error: TIMEOUT(), apply: "never" };
    await shown.press("Merge");
    expect(shown.handler("I've checked")).toBeUndefined();
    skipGrace();
    await read(app);
    expect(shown.text()).toContain("There's no sign it reached work-box");
    expect(shown.handler("Leave")).toBeUndefined();
    expect(await shown.press("I've checked")).toBe(true);
    expect(daemon.acts).toHaveLength(1);
    expect(shown.draft()).toBe("after lunch");
    expect(await shown.press("Leave")).toBe(true);
    expect(daemon.acts.map((sent) => sent.actionId)).toEqual(["a1", "a2"]);
  });

  it("shows an answer that did arrive, and clears its text in the box still on screen", async () => {
    const daemon = await Daemon.start();
    const app = await install(daemon);
    const chat = await app.mount("chat");
    // Opened by hand, the card stays open once the ask is in progress, with the same reply box.
    await chat.openRow(/^A1: Merge\?/);
    await chat.openRow(/^A1: Merge\?/);
    await chat.type(" ship it ");
    daemon.next = { error: coded("handler_error", "Request failed: Plugin RPC timed out"), apply: "now" };
    await chat.press("Send reply");
    expect(chat.draft()).toBe(" ship it ");
    skipGrace();
    await read(app);
    expect(daemon.ask.status).toBe("in_progress");
    expect(chat.draft()).toBe("");
    expect(chat.text()).not.toContain("may or may not");
    expect(daemon.queued).toHaveBeenCalledTimes(1);
  });

  it("I've checked waits until this surface's own copy is as new as the read it is about", async () => {
    const daemon = await Daemon.start();
    const app = await install(daemon);
    const panel = await app.mount("panel");
    const chat = await app.mount("chat");
    daemon.next = { error: TIMEOUT(), apply: "never" };
    await panel.press("Merge");
    skipGrace();
    // Both lists are read; the chat's answer comes back, the panel's doesn't.
    const invoke = daemon.invoke;
    daemon.invoke = (method, input) =>
      method === "asks.list" && !(input as { includeClosed?: boolean }).includeClosed ? never() : invoke(method, input);
    await read(app);
    expect(chat.handler("I've checked")).toBeDefined();
    expect(panel.handler("I've checked")).toBeUndefined();
  });
});

describe("one lock per host and ask, across the plugin's copies in one app", () => {
  const both = async () => {
    const [a, b] = [await Daemon.start(), await Daemon.start()];
    const appA = new Installation("srv_a", "work-box", a);
    const appB = new Installation("srv_b", "laptop", b);
    installations.push(appA, appB);
    await appB.load();
    await appA.load({ hosts: [appA, appB] });
    return { a, b, appA, appB };
  };

  it("a timed-out answer on laptop's panel locks laptop's A1 on the every-host screen, not work-box's A1", async () => {
    const { a, b, appA, appB } = await both();
    const panel = await appB.mount("panel");
    const screen = await appA.mount("split");
    b.next = { error: TIMEOUT(), apply: "never" };
    await panel.press("Merge");
    await screen.openRow(/on laptop$/);
    expect(screen.text()).toContain("This may or may not have reached laptop");
    expect(screen.handler("Leave")).toBeUndefined();
    await screen.openRow(/on work-box$/);
    expect(await screen.press("Leave")).toBe(true);
    expect([a.acts.length, b.acts.length]).toEqual([1, 1]);
  });

  it("an answer on the every-host screen locks the panel's older copy, and the sidebar count leaves it out at once", async () => {
    const { b, appA, appB } = await both();
    const panel = await appB.mount("panel");
    const screen = await appA.mount("split");
    const sidebar = await appA.mount("sidebar");
    expect(sidebar.text()).toContain('"2"');
    b.gate = never();
    await screen.openRow(/on laptop$/);
    expect(await screen.press("Merge")).toBe(true);
    expect(sidebar.text()).toContain('"1"');
    expect(panel.text()).toContain("Sent to ");
    await panel.press("Leave");
    expect(b.acts).toHaveLength(1);
  });

  it("an answer on a panel takes the ask off the every-host screen with one extra read, though its poll is far off", async () => {
    const { b, appA, appB } = await both();
    const panel = await appB.mount("panel");
    const screen = await appA.mount("split");
    const onLaptop = () => screen.text().includes("Merge?, wks_1, on laptop");
    expect(onLaptop()).toBe(true);
    await panel.press("Merge");
    expect(onLaptop()).toBe(false);
    await screen.openRow(/^In progress/);
    expect(onLaptop()).toBe(true); // the store read laptop again at once: it shows in its new place
  });

  it("stays locked, with its text, when Paseo replaces the host's copy of the plugin with its connection", async () => {
    const daemon = await Daemon.start();
    const old = await install(daemon);
    const before = await old.mount("panel");
    await before.type("after lunch");
    const hold = gate();
    daemon.holdAct = hold.promise;
    daemon.next = { error: new Error("Daemon client closed"), apply: "never" };
    await before.press("Merge");
    await old.unload();
    const panel = await (await install(daemon)).mount("panel");
    await panel.press("Leave");
    hold.open();
    await settle();
    expect(daemon.acts).toHaveLength(1);
    expect(panel.text()).toContain("This may or may not have reached work-box");
    expect(panel.draft()).toBe("after lunch");
  });

  it("keeps two hosts apart when their labels, workspaces and ask ids are the same", async () => {
    const [a, b] = [await Daemon.start(), await Daemon.start()];
    const panelA = await (await install(a, "srv_a", "mac")).mount("panel");
    const panelB = await (await install(b, "srv_b", "mac")).mount("panel");
    a.next = { error: TIMEOUT(), apply: "never" };
    await panelA.press("Merge");
    expect(await panelB.press("Merge")).toBe(true);
    expect(b.acts).toHaveLength(1);
  });
});
