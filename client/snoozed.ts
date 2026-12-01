import type { PluginClientContext } from "@getpaseo/plugin/client";
import { useSyncExternalStore } from "react";
import { applyWorkspaceChange, snoozedIds } from "../shared/snooze";

let current: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

function publish(next: ReadonlySet<string>) {
  if (next === current) return;
  current = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Calls `listener` whenever the snoozed set changes, for code outside React. */
export function onSnoozedChange(listener: () => void): () => void {
  return subscribe(listener);
}

/** Ids of workspaces the user has snoozed, kept live while the plugin runs. Empty on hosts without snooze. */
/** The snoozed set outside React, for code that polls. */
export function snoozedWorkspaceIds(): ReadonlySet<string> {
  return current;
}

export function useSnoozedWorkspaceIds(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, () => current);
}

/** Observes workspaces so counters can leave snoozed ones out. Call from `contribute`; returns the cleanup. */
export function observeSnoozedWorkspaces(client: PluginClientContext, tag: string): () => void {
  const stop = followSnoozed(client.paseo, publish, tag);
  return () => {
    stop();
    publish(new Set());
  };
}

/** Follows one host's snoozed workspace ids through its Paseo API; returns the cleanup. */
export function followSnoozed(
  paseo: Pick<PluginClientContext["paseo"], "workspaces">,
  onChange: (ids: ReadonlySet<string>) => void,
  tag: string,
): () => void {
  let stopped = false;
  let ids: ReadonlySet<string> = new Set();
  let release: (() => void) | undefined;
  const set = (next: ReadonlySet<string>) => {
    if (next === ids) return;
    ids = next;
    onChange(next);
  };
  void paseo.workspaces
    .list({ subscribe: {} })
    .then(({ subscription }) => {
      const unsubscribe = subscription.subscribe({
        snapshot: ({ entries }) => set(snoozedIds(entries)),
        update: (message) => {
          if (message.type !== "workspace_update") return;
          const update = message.payload;
          set(
            applyWorkspaceChange(
              ids,
              update.kind === "upsert"
                ? { kind: "upsert", workspace: update.workspace }
                : { kind: "remove", id: update.id },
            ),
          );
        },
      });
      release = () => {
        unsubscribe();
        void subscription.release().catch(() => undefined);
      };
      if (stopped) release();
      return undefined;
    })
    .catch((error) => {
      if (!stopped) console.error(`[${tag}] workspace observation failed`, error);
    });
  return () => {
    stopped = true;
    release?.();
  };
}
