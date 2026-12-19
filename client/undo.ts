import { useToast } from "@getpaseo/plugin/client/react-native";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { UNDO_WINDOW_MS, type ActVerb, type Ask } from "../shared/asks";
import { asksChanged } from "./changes";
import { writeDraft } from "./drafts";
import { askName, failureOf, hostLabel, hostStore, refreshHostOf, useAskCalls } from "./every-host";
import type { QueuedAnswer } from "./host-store";
import { askKey, hostOf, withHost } from "./hosted";

/** A toast button; FSH hosts from fullstackhouse/paseo#311 draw it, older ones show the message alone. Typed locally until the npm SDK has it. */
type ToastWithAction = {
  show(
    message: string,
    options?: { variant?: "default" | "warning"; durationMs?: number; action?: { label: string; onPress(): void } },
  ): (() => void) | void;
  error(message: string): void;
};

export type DoneVerb = Exclude<ActVerb, "undo">;

/**
 * The newest answer that can still be undone, so the card deck can offer Undo in its header as well as in the toast.
 * Kept for the plugin's lifetime; whichever Undo is pressed first takes it.
 */
export interface LastUndo {
  key: string;
  /** Until when the server still takes the undo (ms since epoch). */
  until: number;
  run(): void;
}

let lastUndo: LastUndo | null = null;
const listeners = new Set<() => void>();

function setLastUndo(next: LastUndo | null) {
  lastUndo = next;
  for (const listener of listeners) listener();
}

/** Takes the newest undo, so it runs once whichever button pressed it. */
export function takeLastUndo(): LastUndo | null {
  const taken = lastUndo && lastUndo.until > Date.now() ? lastUndo : null;
  setLastUndo(null);
  return taken;
}

/** The newest answer's undo while its window is open; null once it closes. */
export function useLastUndo(): LastUndo | null {
  const current = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => lastUndo,
  );
  const [, expire] = useState(0);
  useEffect(() => {
    if (!current) return;
    const timer = setTimeout(() => expire((count) => count + 1), Math.max(0, current.until - Date.now()));
    return () => clearTimeout(timer);
  }, [current]);
  return current && current.until > Date.now() ? current : null;
}

function doneMessage(ask: Ask, verb: DoneVerb, actionId: string | undefined, notified: boolean): string {
  const label = ask.actions.find((action) => action.id === actionId)?.label;
  const what = {
    action: `Chose “${label ?? "?"}”`,
    done: "Marked done",
    drop: "Dropped",
    reply: "Replied",
    reopen: "Taken over",
    remind: "Reminded the agent",
  }[verb];
  const name = askName(ask);
  return notified ? `${what} on ${name}.` : `${what} on ${name}; its agent is gone, so nobody was told.`;
}

/**
 * After an act lands: a toast saying what you did, with Undo. Undo puts the ask back as it was; an agent that already
 * got the answer is told to stop. It goes to the host that took the answer: the ask's own.
 */
export interface Done {
  actionId?: string;
  /** The text sent with the act; Undo puts it back in the reply box. */
  note?: string;
  notified: boolean;
  /** The ask as the act left it, so a lost undo can be settled by reading it again. */
  after?: Ask;
}

export function useUndoToast(): (ask: Ask, verb: DoneVerb, done: Done) => void {
  const calls = useAskCalls();
  const queryClient = useQueryClient();
  const toast = useToast() as ToastWithAction;
  return useCallback(
    (ask, verb, { actionId, note, notified, after }) => {
      const serverId = hostOf(ask)?.serverId;
      const refresh = () => {
        refreshHostOf(ask);
        void queryClient.invalidateQueries({ queryKey: ["asks"] });
        asksChanged();
      };
      const name = askName(ask);
      // Undo is judged against the ask as the answer left it (same key, same host), so a lost undo settles from there.
      const answered = serverId && after ? withHost(after, serverId) : ask;
      const undo = () =>
        void calls.act(answered, { verb: "undo" }).then(
          ({ notified: told }) => {
            if (note) writeDraft(ask.workspaceId, ask.id, note, serverId);
            refresh();
            toast.show(told ? `Undone: ${name} is as it was; its agent was told to stop.` : `Undone: ${name} is as it was.`);
          },
          (error: unknown) => {
            const failure = failureOf(ask, error);
            if (!failure.unknown) return toast.error(failure.message);
            toast.show(`Undo: ${failure.message}`, { variant: "warning" });
          },
        );
      const entry: LastUndo = {
        key: askKey(ask),
        until: Date.now() + UNDO_WINDOW_MS,
        run: () => {
          if (typeof close === "function") close();
          undo();
        },
      };
      const close = toast.show(doneMessage(ask, verb, actionId, notified), {
        variant: notified ? "default" : "warning",
        durationMs: UNDO_WINDOW_MS,
        action: {
          label: "Undo",
          onPress: () => {
            // The header's Undo can't run it a second time; a newer answer's undo stays.
            if (lastUndo === entry) setLastUndo(null);
            undo();
          },
        },
      });
      setLastUndo(entry);
    },
    [calls, queryClient, toast],
  );
}

/**
 * After an answer to an ask whose host can't be read now: a toast saying it waits for the host, with Undo, which takes
 * it back before it goes out (the card's Take back does the same for as long as it waits).
 */
export function useQueuedToast(): (ask: Ask, queued: QueuedAnswer) => void {
  const toast = useToast() as ToastWithAction;
  return useCallback(
    (ask, queued) => {
      const key = askKey(ask);
      const label = hostLabel(queued.serverId);
      const name = askName(ask);
      const takeBack = () => {
        if (hostStore().cancelQueued(key)) toast.show(`Taken back: nothing was sent about ${name}.`);
        else toast.show(`Too late to take back: ${name} already went to ${label}. Undo it from the ask.`, { variant: "warning" });
      };
      const entry: LastUndo = {
        key,
        until: Date.now() + UNDO_WINDOW_MS,
        run: () => {
          if (typeof close === "function") close();
          takeBack();
        },
      };
      const what = queued.what ? `${queued.what[0]!.toUpperCase()}${queued.what.slice(1)}` : "Answered";
      const close = toast.show(`${what} on ${name}. It waits for ${label} and is sent once it's back, if the ask hasn't changed.`, {
        durationMs: UNDO_WINDOW_MS,
        action: {
          label: "Undo",
          onPress: () => {
            if (lastUndo === entry) setLastUndo(null);
            takeBack();
          },
        },
      });
      setLastUndo(entry);
    },
    [toast],
  );
}
