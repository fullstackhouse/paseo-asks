import { useCallback, useSyncExternalStore } from "react";

/**
 * Half-written replies, per ask. The reply box unmounts when its ask collapses (opening another ask
 * in the Overview closes this one), so local state alone loses what the human typed. Kept for the
 * plugin's lifetime, in memory; a sent reply clears its draft. On the every-host list the ask's host
 * is part of the key, since workspace and ask ids repeat across hosts.
 */
const drafts = new Map<string, string>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function draftKey(workspaceId: string, askId: string, serverId?: string): string {
  const key = `${workspaceId}\u0000${askId}`;
  return serverId === undefined ? key : `${serverId}\u0000${key}`;
}

export function readDraft(workspaceId: string, askId: string, serverId?: string): string {
  return drafts.get(draftKey(workspaceId, askId, serverId)) ?? "";
}

export function writeDraft(workspaceId: string, askId: string, text: string, serverId?: string): void {
  const key = draftKey(workspaceId, askId, serverId);
  if ((drafts.get(key) ?? "") === text) return;
  if (text) drafts.set(key, text);
  else drafts.delete(key);
  for (const listener of listeners) listener();
}

/** Adds `added` (dictated words that weren't sent) to a draft without losing what was already typed. */
export function mergeDraft(existing: string, added: string): string {
  if (!existing.trim()) return added;
  if (existing.includes(added)) return existing;
  return `${existing.trimEnd()}\n\n${added}`;
}

/**
 * `useState` for an ask's reply box that survives the box unmounting, and shows text put back while it is open (an
 * answer that waited for its host and didn't go out).
 */
export function useDraft(workspaceId: string, askId: string, serverId?: string): [string, (text: string) => void] {
  const text = useSyncExternalStore(subscribe, () => readDraft(workspaceId, askId, serverId));
  const set = useCallback((next: string) => writeDraft(workspaceId, askId, next, serverId), [workspaceId, askId, serverId]);
  return [text, set];
}
