import { useCallback, useSyncExternalStore } from "react";
import { appShared } from "./app-shared";

/**
 * Half-written replies, per host and ask. The reply box unmounts when its ask collapses (opening another ask
 * in the Overview closes this one), so local state alone loses what the human typed. Kept in memory while the app
 * runs, also when Paseo replaces the plugin's copy for a host, and shown alike by every surface with the ask: an
 * answer that turns out to have arrived clears its text wherever it shows. A sent reply clears its draft.
 */
const { drafts, listeners } = appShared("drafts.v1", () => ({
  drafts: new Map<string, string>(),
  listeners: new Set<() => void>(),
}));

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

function draftKey(workspaceId: string, askId: string, serverId?: string): string {
  const key = `${workspaceId}\u0000${askId}`;
  return serverId === undefined ? key : `${serverId}\u0000${key}`;
}

export function readDraft(workspaceId: string, askId: string, serverId?: string): string {
  return drafts.get(draftKey(workspaceId, askId, serverId)) ?? "";
}

export function writeDraft(workspaceId: string, askId: string, text: string, serverId?: string): void {
  if (text) drafts.set(draftKey(workspaceId, askId, serverId), text);
  else drafts.delete(draftKey(workspaceId, askId, serverId));
  for (const listener of [...listeners]) listener();
}

/** Clears the text that was just sent, unless it changed while the answer was on its way. */
export function clearSentDraft(workspaceId: string, askId: string, sent: string | undefined, serverId: string): void {
  if (readDraft(workspaceId, askId, serverId) === (sent ?? "")) writeDraft(workspaceId, askId, "", serverId);
}

/** Adds `added` (dictated words that weren't sent) to a draft without losing what was already typed. */
export function mergeDraft(existing: string, added: string): string {
  if (!existing.trim()) return added;
  if (existing.includes(added)) return existing;
  return `${existing.trimEnd()}\n\n${added}`;
}

/** `useState` for an ask's reply box that survives the box unmounting. */
export function useDraft(workspaceId: string, askId: string, serverId?: string): [string, (text: string) => void] {
  const text = useSyncExternalStore(subscribe, () => readDraft(workspaceId, askId, serverId));
  const set = useCallback((next: string) => writeDraft(workspaceId, askId, next, serverId), [workspaceId, askId, serverId]);
  return [text, set];
}
