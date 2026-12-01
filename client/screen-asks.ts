import { useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import type { Ask } from "../shared/asks";
import { hostNotices, isCurrent, noticeText, unknownHosts, type HostNotice } from "./all-hosts";
import { asksChanged } from "./changes";
import { useConfirming, useEveryHost } from "./every-host";
import { askKey, hostOf, workspaceKey } from "./hosted";
import { EVERY_HOST } from "./hosts-api";
import { useAsks } from "./asks-query";
import { useSnoozedWorkspaceIds } from "./snoozed";

/** What the Asks screen (list, split view, card deck) shows, from one host or from every host. */
export interface ScreenAsks {
  /** Only before anything can be shown: one host, not read yet. Several hosts show each as it arrives. */
  pending: boolean;
  /** Only when nothing can be shown: one host, and its read failed. */
  error?: string;
  asks: Ask[];
  workspaceName(ask: Ask): string;
  /** `snoozeKey`s of snoozed workspaces. */
  snoozed: ReadonlySet<string>;
  /** The ask's host can't be read now: shown out of date, without actions. */
  stale(ask: Ask): boolean;
  notices: HostNotice[];
  /** Hosts whose asks aren't known now; while any are, no view may say nothing waits. */
  unknown: string[];
  /** Answered asks (`askKey`) waiting for a fresh read of their host; they leave Needs you. */
  awaiting: ReadonlySet<string>;
}

function useOneHost(): ScreenAsks {
  const asks = useAsks();
  const snoozed = useSnoozedWorkspaceIds();
  const confirming = useConfirming();
  return useMemo(
    () => ({
      pending: asks.isPending,
      error: asks.isError ? asks.error.message : undefined,
      asks: asks.data?.asks ?? [],
      workspaceName: (ask: Ask) => asks.data?.workspaceNames?.[ask.workspaceId] ?? ask.workspaceId,
      snoozed,
      stale: () => false,
      notices: [],
      unknown: [],
      awaiting: new Set((asks.data?.asks ?? []).filter(confirming).map(askKey)),
    }),
    [asks.isPending, asks.isError, asks.error, asks.data, snoozed, confirming],
  );
}

function useAllHosts(): ScreenAsks {
  const snapshot = useEveryHost();
  return useMemo(() => {
    const { hosts } = snapshot;
    const byId = new Map(hosts.map((host) => [host.serverId, host]));
    const only = hosts.length === 1 ? hosts[0] : undefined;
    const asks = hosts.flatMap((host) => host.asks ?? []);
    const snoozed = new Set(hosts.flatMap((host) => [...host.snoozed].map((id) => workspaceKey(host.serverId, id))));
    return {
      // One host looks as it did: "Loading asks…", then its asks or "Could not load asks: …".
      pending: only !== undefined && only.asks === undefined && only.problem?.kind === "loading",
      error: only && only.asks === undefined && only.problem && only.problem.kind !== "loading" ? noticeText(only) : undefined,
      asks,
      workspaceName: (ask: Ask) => {
        const host = hostOf(ask);
        return (host && byId.get(host.serverId)?.workspaceNames[ask.workspaceId]) ?? ask.workspaceId;
      },
      snoozed,
      stale: (ask: Ask) => {
        const host = hostOf(ask);
        const entry = host && byId.get(host.serverId);
        return !entry || !isCurrent(entry);
      },
      notices: only && only.asks === undefined ? [] : hostNotices(hosts),
      unknown: unknownHosts(hosts),
      awaiting: snapshot.awaiting,
    };
  }, [snapshot]);
}

/** The Asks screen's asks: every host where the app can reach them (`EVERY_HOST`), else the selected host. */
export const useScreenAsks: () => ScreenAsks = EVERY_HOST ? useAllHosts : useOneHost;

/** After an answer: re-read this installation's views. The host store reads the ask's host itself (`onOutdated`). */
export function afterAnswer(queryClient: ReturnType<typeof useQueryClient>): void {
  void queryClient.invalidateQueries({ queryKey: ["asks"] });
  asksChanged();
}
