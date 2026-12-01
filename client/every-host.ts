import { useRpc } from "@getpaseo/plugin/client";
import { createContext, useContext, useEffect, useMemo, useSyncExternalStore } from "react";
import { actOnAsk, discussAsk, locateAsk, type Ask } from "../shared/asks";
import { isCurrent, sendFailure, type HostAsks, type SendFailure, type UnknownOutcome } from "./all-hosts";
import { HostAsksStore, type HostClients, type HostRpc, type HostsSnapshot } from "./host-store";
import { askKey, hostOf, sendFor } from "./hosted";
import { getPaseoClient, getPluginRpc, useHosts } from "./hosts-api";
import { followSnoozed } from "./snoozed";

/**
 * The every-host Asks screen's link to the hosts: one store per installation (module), shared by the sidebar count
 * and the screen, so a host is read once for both. Only used when `EVERY_HOST`.
 */
let store: HostAsksStore | undefined;

function clients(): HostClients {
  return {
    rpc: (serverId) => getPluginRpc!(serverId) as unknown as HostRpc,
    observeSnoozed: getPaseoClient
      ? (serverId, onChange) => followSnoozed(getPaseoClient!(serverId), onChange, "asks")
      : undefined,
  };
}

export function hostStore(): HostAsksStore {
  store ??= new HostAsksStore(clients());
  return store;
}

/** From `contribute`'s cleanup: ends every subscription and drops what was read. */
export function disposeHostStore(): void {
  store?.dispose();
  store = undefined;
}

const EMPTY: HostsSnapshot = { hosts: [], unknown: new Map() };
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
  /** Its host can't be read now: the ask is out of date and offers no actions. */
  stale: boolean;
  label?: string;
  unknown?: UnknownOutcome;
  /** Buttons and reply are off: out of date, or an answer's outcome is still unknown. */
  locked: boolean;
}

export function useAskHostState(ask: Ask): AskHostState {
  const host = hostOf(ask);
  const snapshot = useSnapshot(host !== undefined);
  if (!host) return { stale: false, locked: false };
  const entry = hostEntry(snapshot, host.serverId);
  const stale = !entry || !isCurrent(entry);
  const unknown = snapshot.unknown.get(askKey(ask));
  return { stale, label: entry?.label ?? host.serverId, unknown, locked: stale || (unknown !== undefined && !unknown.changed) };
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
 * read from, everything else through the installation's own RPC as before.
 */
export function useAskCalls() {
  const act = useRpc(actOnAsk);
  const discuss = useRpc(discussAsk);
  const locate = useRpc(locateAsk);
  const everyHost = useContext(EveryHostContext);
  return useMemo(
    () => ({
      act: (ask: Ask, input: Omit<Parameters<typeof act>[0], "workspaceId" | "id">) =>
        callHost(ask, everyHost, actOnAsk, act, { ...input, workspaceId: ask.workspaceId, id: ask.id }) as ReturnType<typeof act>,
      discuss: (ask: Ask, note?: string) =>
        callHost(ask, everyHost, discussAsk, discuss, { workspaceId: ask.workspaceId, id: ask.id, note }) as ReturnType<typeof discuss>,
      locate: (ask: Ask) =>
        callHost(ask, everyHost, locateAsk, locate, { workspaceId: ask.workspaceId, id: ask.id }) as ReturnType<typeof locate>,
    }),
    [act, discuss, locate, everyHost],
  );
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
