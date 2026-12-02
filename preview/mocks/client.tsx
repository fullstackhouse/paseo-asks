import { asks, workspaces } from "../fixtures";

type Contract = { name: string };

export function useRpc(contract: Contract) {
  return async (input: any): Promise<any> => {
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
  };
}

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
