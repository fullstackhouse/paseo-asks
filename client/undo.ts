import { useToast } from "@getpaseo/plugin/client/react-native";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { UNDO_WINDOW_MS, type ActVerb, type Ask } from "../shared/asks";
import { asksChanged } from "./changes";
import { writeDraft } from "./drafts";
import { askName, failureOf, hostStore, refreshHostOf, useAskCalls } from "./every-host";
import { hostOf, withHost } from "./hosted";

/** A toast button; FSH hosts from fullstackhouse/paseo#311 draw it, older ones show the message alone. Typed locally until the npm SDK has it. */
type ToastWithAction = {
  show(
    message: string,
    options?: { variant?: "default" | "warning"; durationMs?: number; action?: { label: string; onPress(): void } },
  ): (() => void) | void;
  error(message: string): void;
};

export type DoneVerb = Exclude<ActVerb, "undo">;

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
      const undo = () =>
        void calls.act(ask, { verb: "undo" }).then(
          ({ notified: told }) => {
            if (note) writeDraft(ask.workspaceId, ask.id, note, serverId);
            refresh();
            toast.show(told ? `Undone: ${name} is as it was; its agent was told to stop.` : `Undone: ${name} is as it was.`);
          },
          (error: unknown) => {
            const failure = failureOf(ask, error);
            if (!failure.unknown) return toast.error(failure.message);
            // Settled against the ask as the answer left it: back as it was means the undo ran.
            if (serverId && after) hostStore().markUnknown(withHost(after, serverId), "undo");
            toast.show(`Undo: ${failure.message}`, { variant: "warning" });
          },
        );
      toast.show(doneMessage(ask, verb, actionId, notified), {
        variant: notified ? "default" : "warning",
        durationMs: UNDO_WINDOW_MS,
        action: { label: "Undo", onPress: undo },
      });
    },
    [calls, queryClient, toast],
  );
}
