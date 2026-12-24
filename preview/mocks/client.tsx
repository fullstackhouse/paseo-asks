import { asks, workspaces } from "../fixtures";

type Contract = { name: string };

import { useSyncExternalStore } from "react";

export function useRpc(contract: Contract) {
  return (input: any) => call(contract, input);
}

async function call(contract: Contract, input: any): Promise<any> {
  {
    if (contract.name === "asks.list") {
      if (input.workspaceId)
        return { asks: asks.filter((ask) => ask.workspaceId === input.workspaceId) };
      return { asks, workspaceNames: workspaces };
    }
    if (contract.name === "asks.discuss") return { agentId: "side-chat", created: true };
    const ask = asks.find(
      (candidate) => candidate.workspaceId === input.workspaceId && candidate.id === input.id,
    )!;
    // Like the server: an answer moves the ask off "waiting on you".
    if (contract.name === "asks.act" && (input.verb === "reopen" || input.verb === "undo")) ask.status = "open";
    else if (contract.name === "asks.act" && input.verb === "remind") ask.remindedAt = new Date().toISOString();
    else if (contract.name === "asks.act" && ask.status === "open") ask.status = "in_progress";
    if (contract.name === "asks.locate") return { agentId: ask.ownerAgentId };
    return { ask, notified: true };
  }
}

/**
 * `?hosts`: the every-host screen with one host, "work-box", that the "Go offline" button cuts off and brings back,
 * to show asks while their host can't be reached. Without it the preview is the one-host screen.
 */
const everyHost = new URLSearchParams(location.search).has("hosts");
let online = true;
const hostListeners = new Set<() => void>();
let hosts = [{ serverId: "work-box", label: "work-box", status: "online" as "online" | "offline" | "error" }];

/** `dropped`: the connection broke and the app is reconnecting, as after a phone reopens it. */
export function setOnline(next: boolean, dropped = false) {
  online = next;
  hosts = [{ ...hosts[0]!, status: next ? "online" : dropped ? "error" : "offline" }];
  for (const listener of hostListeners) listener();
}

export const useHosts = everyHost
  ? () =>
      useSyncExternalStore(
        (listener) => {
          hostListeners.add(listener);
          return () => hostListeners.delete(listener);
        },
        () => hosts,
      )
  : undefined;

export const getPluginRpc = everyHost
  ? (serverId: string) => {
      if (!online) throw Object.assign(new Error(`Paseo host is disconnected: ${serverId}`), { code: "host_disconnected" });
      return {
        serverId,
        rpc: (contract: Contract, input: any) => call(contract, input),
        // No push: the store polls.
        subscribe: () => {
          throw new Error("no subscriptions");
        },
      };
    }
  : undefined;

export function useAgent<T>(_agentId: string, selector: (agent: { workspaceId: string }) => T): T {
  return selector({ workspaceId: "api" });
}

export async function openExternalUrl(url: string) {
  console.log("openExternalUrl", url);
}

export function useSettings() {
  return { status: "ready" as const, values: { foldChatBodies: false } };
}

export function usePaseo() {
  return {};
}

export function useDictation() {
  return {
    available: true,
    status: "idle" as const,
    partialText: "",
    start: async () => {},
    stop: async () => null,
    cancel() {},
  };
}
