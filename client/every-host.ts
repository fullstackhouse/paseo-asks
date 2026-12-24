import { useRpc } from "@getpaseo/plugin/client";
import { focusManager } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useMemo, useSyncExternalStore } from "react";
import { AppState, Platform } from "react-native";
import { actOnAsk, discussAsk, locateAsk, putOffAsk, type Ask } from "../shared/asks";
import type { OpenAgent } from "./navigation";
import { isCatchingUp, isCurrent, isLocking, sendFailure, type HostAsks, type SendFailure, type SendVerb, type UnknownOutcome } from "./all-hosts";
import { HostAsksStore, type FocusSource, type HostClients, type HostRpc, type HostsSnapshot, type QueuedAnswer } from "./host-store";
import { askKey, hostOf, sendFor } from "./hosted";
import { sendChange } from "./send-change";
import { getPaseoClient, getPluginRpc, useHosts } from "./hosts-api";
import { followSnoozed } from "./snoozed";

/**
 * The every-host Asks screen's link to the hosts: one store per installation (module), shared by the sidebar count
 * and the screen, so a host is read once for both. Only used when `EVERY_HOST`.
 */
let store: HostAsksStore | undefined;

/**
 * Whether the app is in front, for pausing polls. `focusManager` (the app's own `@tanstack/react-query`, which plugins
 * share) follows `document.visibilityState` on web and desktop; on native it has no document and always says focused,
 * so React Native's `AppState` is read there too.
 */
function appFocus(): FocusSource {
  const native = Platform.OS !== "web";
  const appActive = () => !native || (AppState.currentState !== "background" && AppState.currentState !== "inactive");
  return {
    // The OS can suspend a native app and its socket in the background, so pushes may have been missed there.
    suspendsInBackground: native,
    isFocused: () => focusManager.isFocused() && appActive(),
    subscribe: (listener) => {
      const stopQuery = focusManager.subscribe(() => listener());
      const appState = native ? AppState.addEventListener("change", () => listener()) : undefined;
      return () => {
        stopQuery();
        appState?.remove();
      };
    },
  };
}

function clients(): HostClients {
  return {
    rpc: (serverId) => getPluginRpc!(serverId) as unknown as HostRpc,
    observeSnoozed: getPaseoClient
      ? (serverId, onChange) => followSnoozed(getPaseoClient!(serverId), onChange, "asks")
      : undefined,
  };
}

export function hostStore(): HostAsksStore {
  store ??= new HostAsksStore(clients(), { focus: appFocus() });
  return store;
}

/** From `contribute`'s cleanup: ends every subscription and drops what was read. */
export function disposeHostStore(): void {
  store?.dispose();
  store = undefined;
}

const EMPTY: HostsSnapshot = { hosts: [], unknown: new Map(), awaiting: new Set(), queued: new Map(), sending: new Set() };
const noSubscribe = () => () => undefined;

/** Every configured host's asks, kept live while the caller is mounted. */
export function useEveryHost(): HostsSnapshot {
  const hosts = useHosts!();
  const hostsStore = hostStore();
  useEffect(() => hostsStore.setHosts(hosts), [hosts, hostsStore]);
  useEffect(() => hostsStore.retain(), [hostsStore]);
  return useSyncExternalStore(hostsStore.subscribe, hostsStore.getSnapshot);
}

/** The store's snapshot when it exists, without starting anything; for cards that may sit outside the screen. */
function useSnapshot(enabled: boolean): HostsSnapshot {
  const current = enabled ? hostStore() : undefined;
  return useSyncExternalStore(current?.subscribe ?? noSubscribe, current?.getSnapshot ?? (() => EMPTY));
}

function hostEntry(snapshot: HostsSnapshot, serverId: string): HostAsks | undefined {
  return snapshot.hosts.find((host) => host.serverId === serverId);
}

/** The host's display name, or its id once it is gone from the list. Never an identifier. */
export function hostLabel(serverId: string): string {
  return (store && hostEntry(store.getSnapshot(), serverId)?.label) ?? serverId;
}

/** "work-box" on an ask from the every-host list when more than one host is configured; undefined otherwise. */
export function shownHostLabel(ask: object, snapshot: HostsSnapshot | undefined = store?.getSnapshot()): string | undefined {
  const host = hostOf(ask);
  if (!host || !snapshot || snapshot.hosts.length < 2) return undefined;
  return hostEntry(snapshot, host.serverId)?.label ?? host.serverId;
}

/** "A3" or, with several hosts, "A3 · work-box": how an ask is named in its row, toasts and messages. */
export function askName(ask: Pick<Ask, "id">): string {
  const label = shownHostLabel(ask);
  return label ? `${ask.id} · ${label}` : ask.id;
}

/** What an ask's card shows about its host: whether it can be answered now, and any unknown outcome on it. */
export interface AskHostState {
  /**
   * Its host can't be read now: the ask is as last read, and its buttons, reply, Mark done and Drop wait here for the
   * host (`queued`). Discuss, voice and the agent's chat need the host.
   */
  stale: boolean;
  /** Stale only because its host is being read again: takes a moment, so the card doesn't mention it. */
  catchingUp: boolean;
  label?: string;
  /** When the ask's host was last read (epoch ms). */
  readAt?: number;
  unknown?: UnknownOutcome;
  /** Answered from here; waiting for a read of its host that started afterwards before it can be answered again. */
  confirming: boolean;
  /** An answer given while the host couldn't be read, waiting for it. */
  queued?: QueuedAnswer;
  /** Buttons and reply are off: an answer waits, is being confirmed, or its outcome is still unknown. */
  locked: boolean;
}

export function useAskHostState(ask: Ask): AskHostState {
  const host = hostOf(ask);
  const snapshot = useSnapshot(host !== undefined);
  if (!host) return { stale: false, catchingUp: false, confirming: false, locked: false };
  const entry = hostEntry(snapshot, host.serverId);
  const stale = !entry || !isCurrent(entry);
  const unknown = snapshot.unknown.get(askKey(ask));
  // An answer on its way (one that waited, sent on reconnect) is being confirmed too.
  const confirming = snapshot.awaiting.has(askKey(ask)) || snapshot.sending.has(askKey(ask));
  const queued = snapshot.queued.get(askKey(ask));
  const locked = confirming || queued !== undefined || isLocking(unknown);
  const catchingUp = entry !== undefined && isCatchingUp(entry);
  return { stale, catchingUp, label: entry?.label ?? host.serverId, readAt: entry?.readAt, unknown, confirming, queued, locked };
}

/** Set by the every-host screen: an ask on it without a host is refused rather than sent to the selected host. */
export const EveryHostContext = createContext(false);

function callHost<Input>(
  ask: object,
  everyHost: boolean,
  contract: typeof actOnAsk | typeof discussAsk | typeof locateAsk | typeof putOffAsk,
  local: (input: Input) => Promise<unknown>,
  input: Input,
): Promise<unknown> {
  return sendFor(ask, everyHost, contract, input, local, getPluginRpc);
}

/**
 * The calls an ask's card makes, each sent to the ask's own host: the every-host list's asks to the host they were
 * read from, everything else through the installation's own RPC as before. Changes go through `sendChange`.
 */
export function useAskCalls() {
  const act = useRpc(actOnAsk);
  const discuss = useRpc(discussAsk);
  const locate = useRpc(locateAsk);
  const putOffRpc = useRpc(putOffAsk);
  const everyHost = useContext(EveryHostContext);
  return useMemo(
    () => ({
      act: (ask: Ask, input: Omit<Parameters<typeof act>[0], "workspaceId" | "id">) =>
        guarded(
          ask,
          input,
          () => callHost(ask, everyHost, actOnAsk, act, { ...input, workspaceId: ask.workspaceId, id: ask.id }) as ReturnType<typeof act>,
        ),
      discuss: (ask: Ask, note?: string) =>
        guarded(
          ask,
          { verb: "discuss", note },
          () => callHost(ask, everyHost, discussAsk, discuss, { workspaceId: ask.workspaceId, id: ask.id, note }) as ReturnType<typeof discuss>,
        ),
      locate: (ask: Ask) =>
        callHost(ask, everyHost, locateAsk, locate, { workspaceId: ask.workspaceId, id: ask.id }) as ReturnType<typeof locate>,
      // Opens the chat scrolled to where the agent raised the ask, on the ask's host; at its end when that can't be found.
      showInChat: (ask: Ask, open: OpenAgent) => {
        const serverId = hostOf(ask)?.serverId;
        void (callHost(ask, everyHost, locateAsk, locate, { workspaceId: ask.workspaceId, id: ask.id }) as ReturnType<typeof locate>).then(
          ({ agentId, position }) => open(agentId, position, serverId),
          () => open(ask.ownerAgentId, undefined, serverId),
        );
      },
      // Not an answer: it changes only the human's queue, so it skips the answer guard.
      putOff: (ask: Ask, putOff: boolean) =>
        callHost(ask, everyHost, putOffAsk, putOffRpc, { workspaceId: ask.workspaceId, id: ask.id, putOff }) as ReturnType<
          typeof putOffRpc
        >,
    }),
    [act, discuss, locate, putOffRpc, everyHost],
  );
}

/** `sendChange` for an ask from another host; asks without a host go straight through and never create the store. */
function guarded<T>(ask: Ask, answer: { verb: SendVerb; actionId?: string; note?: string; images?: readonly unknown[] }, send: () => Promise<T>): Promise<T> {
  const host = hostOf(ask);
  return host ? sendChange(hostStore(), hostLabel(host.serverId), ask, answer, send) : send();
}

/** How a failed call reads; for an ask from another host it names that host and says whether the outcome is unknown. */
export function failureOf(ask: Ask, error: unknown): SendFailure {
  const host = hostOf(ask);
  if (!host) return { unknown: false, message: error instanceof Error ? error.message : String(error) };
  return sendFailure(error, hostLabel(host.serverId), shownHostLabel(ask) !== undefined);
}

/** After an answer lands on another host, read that host again now rather than on its next event or poll. */
export function refreshHostOf(ask: Ask): void {
  const host = hostOf(ask);
  if (host) store?.refresh(host.serverId);
}
