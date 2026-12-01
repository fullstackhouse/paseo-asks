import { useRpc } from "@getpaseo/plugin/client";
import { focusManager } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useMemo, useSyncExternalStore } from "react";
import { AppState, Platform } from "react-native";
import { actOnAsk, discussAsk, locateAsk, type Ask } from "../shared/asks";
import { isCurrent, isLocking, sendFailure, type HostAsks, type SendFailure, type SendVerb, type UnknownOutcome } from "./all-hosts";
import { answers } from "./answers";
import { HostAsksStore, type FocusSource, type HostClients, type HostRpc, type HostsSnapshot } from "./host-store";
import { askKey, hostOf, sendFor } from "./hosted";
import { sendChange, type SendGuard } from "./send-change";
import { getPaseoClient, getPluginRpc, useHosts } from "./hosts-api";
import { followSnoozed } from "./snoozed";
import { SurfaceHostContext, type SurfaceHost } from "./surface-host";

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
  store ??= new HostAsksStore(clients(), { focus: appFocus(), answers });
  return store;
}

/** From `contribute`'s cleanup: ends every subscription and drops what was read. */
export function disposeHostStore(): void {
  store?.dispose();
  store = undefined;
}

const EMPTY: HostsSnapshot = { hosts: [], unknown: new Map(), awaiting: new Set() };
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
  /** Every-host list only: its host can't be read now, so the ask is out of date and offers no actions. */
  stale: boolean;
  label: string;
  unknown?: UnknownOutcome;
  /** Answered in this app; this copy of it waiting for a read of its host that started afterwards before it can be answered again. */
  confirming: boolean;
  /** Buttons and reply are off: out of date, an answer's outcome is still unknown, or one is being confirmed. */
  locked: boolean;
}

export function useAskHostState(ask: Ask): AskHostState {
  const surface = useContext(SurfaceHostContext);
  const host = hostOf(ask);
  const snapshot = useSnapshot(host !== undefined);
  const confirmingOf = useConfirming();
  const entry = host && hostEntry(snapshot, host.serverId);
  const stale = host !== undefined && (!entry || !isCurrent(entry));
  const serverId = host?.serverId ?? surface.id;
  const unknown = answers.unknownOf(serverId, ask);
  const confirming = confirmingOf(ask);
  return {
    stale,
    label: host ? (entry?.label ?? serverId) : surface.label,
    unknown,
    confirming,
    locked: stale || confirming || isLocking(unknown),
  };
}

/** Whether an ask was answered in this app and this copy of it is from before (`Answers.confirming`); kept live. */
export function useConfirming(): (ask: Ask) => boolean {
  const { id } = useContext(SurfaceHostContext);
  const version = useSyncExternalStore(answers.subscribe, answers.getVersion);
  // A new function per version, so what is computed from it is too.
  return useCallback((ask: Ask) => answers.confirming(hostOf(ask)?.serverId ?? id, ask), [id, version]);
}

/** The host an ask is on: the one it was read from, else the surface's own. Keys its draft. */
export function useAskServerId(ask: Ask): string {
  const { id } = useContext(SurfaceHostContext);
  return hostOf(ask)?.serverId ?? id;
}

/** Set by the every-host screen: an ask on it without a host is refused rather than sent to the selected host. */
export const EveryHostContext = createContext(false);

function callHost<Input>(
  ask: object,
  everyHost: boolean,
  contract: typeof actOnAsk | typeof discussAsk | typeof locateAsk,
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
  const everyHost = useContext(EveryHostContext);
  const { id, label } = useContext(SurfaceHostContext);
  return useMemo(() => {
    const surface = { id, label };
    return {
      act: (ask: Ask, input: Omit<Parameters<typeof act>[0], "workspaceId" | "id">) =>
        guarded(
          surface,
          ask,
          input,
          () => callHost(ask, everyHost, actOnAsk, act, { ...input, workspaceId: ask.workspaceId, id: ask.id }) as ReturnType<typeof act>,
        ),
      discuss: (ask: Ask, note?: string) =>
        guarded(
          surface,
          ask,
          { verb: "discuss", note },
          () => callHost(ask, everyHost, discussAsk, discuss, { workspaceId: ask.workspaceId, id: ask.id, note }) as ReturnType<typeof discuss>,
        ),
      locate: (ask: Ask) =>
        callHost(ask, everyHost, locateAsk, locate, { workspaceId: ask.workspaceId, id: ask.id }) as ReturnType<typeof locate>,
      /** How a failed call reads: it names the ask's host and says whether the outcome is unknown. */
      failure: (ask: Ask, error: unknown): SendFailure => {
        const host = hostOf(ask);
        return host ? sendFailure(error, hostLabel(host.serverId)) : sendFailure(error, label, "useRpc");
      },
    };
  }, [act, discuss, locate, everyHost, id, label]);
}

/**
 * `sendChange` against the app's one set of answers: through the store for an ask it read from a named host, which
 * also refuses while that host can't be read, else for the surface's own host, where `useRpc` sends it.
 */
function guarded<T>(
  surface: SurfaceHost,
  ask: Ask,
  answer: { verb: SendVerb; actionId?: string; note?: string },
  send: () => Promise<T>,
): Promise<T> {
  const host = hostOf(ask);
  if (host) return sendChange(hostStore(), hostLabel(host.serverId), ask, answer, send);
  const own: SendGuard = {
    guardSend: (target, verb) => answers.guard(surface.id, surface.label, target, verb),
    sent: (target, verb) => answers.sent(surface.id, target, verb),
    markUnknown: (target, unknown) => answers.markUnknown(surface.id, target, unknown),
  };
  return sendChange(own, surface.label, ask, answer, send, "useRpc");
}
