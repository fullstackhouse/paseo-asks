import type { Ask } from "../shared/asks";

/**
 * The host an ask was read from, on asks the every-host Asks screen lists. It is set by the client after the host's
 * answer passed the contract, from the connection the ask came over, never from the ask's content: JSON has no
 * symbols, so a host can't send one. A spread keeps it; a reparse drops it.
 */
const HOST = Symbol("asks.host");

export interface HostRef {
  readonly serverId: string;
}

export type HostedAsk = Ask & { readonly [HOST]?: HostRef };

/** The number of the read an ask's copy came from (`Answers.startRead`). React Query compares string keys only. */
const READ = Symbol("asks.read");

/** Marks the ask itself, so React Query can keep an unchanged object. */
export function stampRead(ask: object, read: number): void {
  (ask as { [READ]?: number })[READ] = read;
}

/** 0 on a copy no read stamped: older than any answer. */
export function readOf(ask: object): number {
  return (ask as { [READ]?: number })[READ] ?? 0;
}

export function withHost(ask: Ask, serverId: string): HostedAsk {
  return { ...ask, [HOST]: { serverId } };
}

/** The host an ask came from; undefined for an ask read through the installation's own `useRpc`. */
export function hostOf(ask: object): HostRef | undefined {
  return (ask as { [HOST]?: HostRef })[HOST];
}

/** Ids repeat across hosts, so a listed ask is told apart by host, workspace and id. */
export function askKey(ask: Pick<Ask, "workspaceId" | "id">): string {
  const host = hostOf(ask);
  return host ? `${host.serverId}\u0000${ask.workspaceId}/${ask.id}` : `${ask.workspaceId}/${ask.id}`;
}

/** What a snoozed set holds for the ask's workspace: its id, prefixed with the host on an every-host list. */
export function snoozeKey(ask: Pick<Ask, "workspaceId">): string {
  const host = hostOf(ask);
  return host ? workspaceKey(host.serverId, ask.workspaceId) : ask.workspaceId;
}

export function workspaceKey(serverId: string, workspaceId: string): string {
  return `${serverId}\u0000${workspaceId}`;
}

/**
 * Where a call about an ask goes. An ask from the every-host list goes to its own host and nowhere else; an ask
 * without a host on that list is refused rather than sent to the selected host. Everywhere else (workspace panels,
 * pills, chat cards, apps without `getPluginRpc`) asks have no host and go through the installation's own RPC.
 */
export type Route = { kind: "local" } | { kind: "host"; serverId: string } | { kind: "refuse" };

export function routeFor(ask: object, everyHost: boolean): Route {
  const host = hostOf(ask);
  if (host) return { kind: "host", serverId: host.serverId };
  return everyHost ? { kind: "refuse" } : { kind: "local" };
}

/**
 * Sends one call about an ask where `routeFor` says: the installation's own RPC (`local`), or `getRpc(serverId)` for
 * the ask's host, with a fresh handle every time so a replaced connection is never reused. Never retried, never moved
 * to another host: a refused or failing route rejects.
 */
export function sendFor<Input>(
  ask: object,
  everyHost: boolean,
  contract: unknown,
  input: Input,
  local: (input: Input) => Promise<unknown>,
  getRpc: ((serverId: string) => { rpc(contract: unknown, input: unknown): Promise<unknown> }) | undefined,
): Promise<unknown> {
  const route = routeFor(ask, everyHost);
  if (route.kind === "local") return local(input);
  if (route.kind === "refuse" || !getRpc) return Promise.reject(Object.assign(new Error("This ask has no host, so nothing was sent."), { code: "send_refused" }));
  try {
    return getRpc(route.serverId).rpc(contract, input);
  } catch (error) {
    return Promise.reject(error);
  }
}
