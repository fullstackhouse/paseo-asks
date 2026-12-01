import { useRpc } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { listAsks } from "../shared/asks";
import { onAsksChanged } from "./changes";

export const POLL_MS = 4000;

/** This installation's host's asks, through its own RPC: workspace panels, pills, chat cards, and older apps' screen. */
export function useAsks(workspaceId?: string, includeClosed = false) {
  const list = useRpc(listAsks);
  const queryClient = useQueryClient();
  // A change pushed by the server or made in another view re-reads now; the poll is the backstop.
  useEffect(() => onAsksChanged(() => void queryClient.invalidateQueries({ queryKey: ["asks"] })), [queryClient]);
  return useQuery({
    queryKey: ["asks", workspaceId ?? "*", includeClosed ? "all" : "open"],
    queryFn: () => list({ workspaceId, includeClosed }),
    refetchInterval: POLL_MS,
  });
}
