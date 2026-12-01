import { useRpc } from "@getpaseo/plugin/client";
import { replaceEqualDeep, useQuery, useQueryClient } from "@tanstack/react-query";
import { useContext, useEffect } from "react";
import type { z } from "zod";
import { listAsks } from "../shared/asks";
import { answers, type ReadStart } from "./answers";
import { onAsksChanged } from "./changes";
import { SurfaceHostContext } from "./surface-host";

export const POLL_MS = 4000;

type Listed = z.output<typeof listAsks.output>;

/** When each answer still on its way to the cache was asked for. */
const starts = new WeakMap<Listed, ReadStart>();

/** This installation's host's asks, through its own RPC: workspace panels, pills, chat cards, and older apps' screen. */
export function useAsks(workspaceId?: string, includeClosed = false) {
  const { id: serverId } = useContext(SurfaceHostContext);
  const list = useRpc(listAsks);
  const queryClient = useQueryClient();
  // A change pushed by the server or made in another view re-reads now; the poll is the backstop.
  useEffect(() => onAsksChanged(() => void queryClient.invalidateQueries({ queryKey: ["asks"] })), [queryClient]);
  return useQuery({
    queryKey: ["asks", workspaceId ?? "*", includeClosed ? "all" : "open"],
    queryFn: async () => {
      const start = answers.startRead();
      const output = await list({ workspaceId, includeClosed });
      starts.set(output, start);
      return output;
    },
    // React Query calls this once, when it puts a read in its cache (never for one a newer read replaced). As its
    // default does, unchanged asks keep their objects, so an unchanged list renders nothing.
    structuralSharing: (previous, next) => {
      const shared = replaceEqualDeep(previous, next) as Listed;
      const start = starts.get(next as Listed);
      if (start) answers.applied({ serverId, workspaceId }, shared.asks, start);
      return shared;
    },
    refetchInterval: POLL_MS,
  });
}
