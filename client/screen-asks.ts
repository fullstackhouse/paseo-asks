import { useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import type { Ask } from "../shared/asks";
import { hostNotices, isCatchingUp, isChecking, isCurrent, noticeText, unknownHosts, type HostNotice } from "./all-hosts";
import { asksChanged } from "./changes";
import { hostStore, useEveryHost } from "./every-host";
import { askKey, hostOf, workspaceKey } from "./hosted";
import { stillHidden } from "./deck";
import { EVERY_HOST } from "./hosts-api";
import { useAsks } from "./asks-query";
import { listedUnder } from "./queue";
import { useSnoozedWorkspaceIds } from "./snoozed";
import { narrowToCategory, type ScreenCategory, useCategoryFilter } from "./categories";

/** What the Asks screen (list, split view, card deck) shows, from one host or from every host. */
export interface ScreenAsks {
  /** Only before anything can be shown: one host, not read yet. Several hosts show each as it arrives. */
  pending: boolean;
  /** Only when nothing can be shown: one host, and its read failed. */
  error?: string;
  asks: Ask[];
  /** When the ask's host was last read; changes with every read of that host. */
  readAtOf(ask: Ask): number;
  workspaceName(ask: Ask): string;
  /** The key of the workspace the ask is listed under (`workspaceName`'s), host included on every host. */
  groupOf(ask: Pick<Ask, "workspaceId" | "parentWorkspaceId">): string;
  /** `snoozeKey`s of snoozed workspaces. */
  snoozed: ReadonlySet<string>;
  /** The ask's host can't be read now: shown as last read; answers to it wait for the host. */
  stale(ask: Ask): boolean;
  /** `stale`, and not merely being read again: the row says so. */
  outOfDate(ask: Ask): boolean;
  notices: HostNotice[];
  /** Hosts whose asks aren't known now; while any are, no view may say nothing waits. */
  unknown: string[];
  /** Those hosts are all just being read, so an empty view says it is checking. */
  checking: boolean;
  /**
   * Every host: answered asks waiting for a fresh read of their host (the store's lock), and answers waiting for their
   * host to be back; they leave Needs you.
   */
  awaiting?: ReadonlySet<string>;
  /** The project category picked on the screen; absent while it shows every project. */
  category?: ScreenCategory;
}

function useOneHost(): ScreenAsks {
  const asks = useAsks();
  const snoozed = useSnoozedWorkspaceIds();
  return useMemo(
    () => ({
      pending: asks.isPending,
      error: asks.isError ? asks.error.message : undefined,
      asks: asks.data?.asks ?? [],
      readAtOf: () => asks.dataUpdatedAt,
      workspaceName: (ask: Ask) => nameOf(asks.data?.workspaceNames, ask),
      groupOf: (ask: Pick<Ask, "workspaceId" | "parentWorkspaceId">) => listedUnder(asks.data?.workspaceNames, ask),
      snoozed,
      stale: () => false,
      outOfDate: () => false,
      notices: [],
      unknown: [],
      checking: false,
    }),
    [asks.isPending, asks.isError, asks.error, asks.data, asks.dataUpdatedAt, snoozed],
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
      readAtOf: (ask: Ask) => {
        const host = hostOf(ask);
        return (host && byId.get(host.serverId)?.readAt) ?? 0;
      },
      workspaceName: (ask: Ask) => {
        const host = hostOf(ask);
        return nameOf(host ? byId.get(host.serverId)?.workspaceNames : undefined, ask);
      },
      groupOf: (ask: Pick<Ask, "workspaceId" | "parentWorkspaceId">) => {
        const host = hostOf(ask);
        const workspaceId = listedUnder(host ? byId.get(host.serverId)?.workspaceNames : undefined, ask);
        return host ? workspaceKey(host.serverId, workspaceId) : workspaceId;
      },
      snoozed,
      stale: (ask: Ask) => {
        const host = hostOf(ask);
        const entry = host && byId.get(host.serverId);
        return !entry || !isCurrent(entry);
      },
      outOfDate: (ask: Ask) => {
        const host = hostOf(ask);
        const entry = host && byId.get(host.serverId);
        return !entry || (!isCurrent(entry) && !isCatchingUp(entry));
      },
      notices: only && only.asks === undefined ? [] : hostNotices(hosts),
      unknown: unknownHosts(hosts),
      checking: isChecking(hosts),
      awaiting:
        snapshot.queued.size || snapshot.sending.size
          ? new Set([...snapshot.awaiting, ...snapshot.queued.keys(), ...snapshot.sending])
          : snapshot.awaiting,
    };
  }, [snapshot]);
}

const useHostAsks: () => ScreenAsks = EVERY_HOST ? useAllHosts : useOneHost;

/**
 * The Asks screen's asks: every host where the app can reach them (`EVERY_HOST`), else the selected host, narrowed to
 * the project category picked on the screen. Host notices and unknown hosts stay: they aren't about one category.
 */
export function useScreenAsks(): ScreenAsks {
  const asks = useHostAsks();
  const category = useCategoryFilter();
  return useMemo(() => narrowToCategory(asks, category), [asks, category]);
}


/** Asks answered on this screen, hidden until their host is read again; `hide` adds one. */
export function useAnswered(asks: ScreenAsks): [ReadonlySet<string>, (ask: Ask) => void] {
  const [answered, setAnswered] = useState<ReadonlyMap<string, number>>(new Map());
  // Every host: the store's lock is the one source; an older read can't bring an answered ask back.
  if (asks.awaiting) return [asks.awaiting, () => undefined];
  const hidden = stillHidden(answered, asks.asks, asks.readAtOf);
  const hide = (ask: Ask) => setAnswered((current) => new Map([...current, [askKey(ask), asks.readAtOf(ask)]]));
  return [hidden, hide];
}

/** After an answer on the screen: re-read where it went, and tell this installation's other views. */
export function afterAnswer(ask: Ask, queryClient: ReturnType<typeof useQueryClient>): void {
  const host = hostOf(ask);
  if (host) hostStore().refresh(host.serverId);
  void queryClient.invalidateQueries({ queryKey: ["asks"] });
  asksChanged();
}

function nameOf(names: Readonly<Record<string, string>> | undefined, ask: Ask): string {
  return names?.[listedUnder(names, ask)] ?? ask.workspaceId;
}
