import { useToast } from "@getpaseo/plugin/client/react-native";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useContext } from "react";
import { UNDO_WINDOW_MS, type ActVerb, type Ask } from "../shared/asks";
import { mergeDraft, readDraft, writeDraft } from "./drafts";
import { askName, useAskCalls } from "./every-host";
import { hostOf, withHost } from "./hosted";
import { afterAnswer } from "./screen-asks";
import { SurfaceHostContext } from "./surface-host";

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
  const surface = useContext(SurfaceHostContext).id;
  return useCallback(
    (ask, verb, { actionId, note, notified, after }) => {
      const host = hostOf(ask);
      const name = askName(ask);
      // Undo is judged against the ask as the answer left it (same key, same host), so a lost undo settles from there.
      const answered = after ? (host ? withHost(after, host.serverId) : after) : ask;
      const serverId = host?.serverId ?? surface;
      // The server takes one undo and answers a second with an error, which would read as an unknown outcome.
      let pressed = false;
      const undo = () => {
        if (pressed) return;
        pressed = true;
        void calls.act(answered, { verb: "undo" }).then(
          ({ notified: told }) => {
            // Next to anything typed since.
            if (note) writeDraft(ask.workspaceId, ask.id, mergeDraft(readDraft(ask.workspaceId, ask.id, serverId), note), serverId);
            afterAnswer(queryClient);
            toast.show(told ? `Undone: ${name} is as it was; its agent was told to stop.` : `Undone: ${name} is as it was.`);
          },
          (error: unknown) => {
            const failure = calls.failure(ask, error);
            if (failure.unknown) return void toast.show(`Undo: ${failure.message}`, { variant: "warning" });
            // Nothing was sent, so it can be pressed again.
            pressed = false;
            toast.error(failure.message);
          },
        );
      };
      toast.show(doneMessage(ask, verb, actionId, notified), {
        variant: notified ? "default" : "warning",
        durationMs: UNDO_WINDOW_MS,
        action: { label: "Undo", onPress: undo },
      });
    },
    [calls, queryClient, toast, surface],
  );
}
