import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/react-native";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { snoozeAsk, type Ask } from "../shared/asks";
import { asksChanged } from "./changes";
import type { ToastWithAction } from "./undo";

/** "08:00", or "Tue 08:00" when it isn't today or tomorrow. */
export function wakeTime(iso: string, now = new Date()): string {
  const at = new Date(iso);
  const time = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const days = Math.round((startOfDay(at) - startOfDay(now)) / 86_400_000);
  return days <= 1 ? time : `${at.toLocaleDateString([], { weekday: "short" })} ${time}`;
}

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** Snoozes an ask till the next morning (with Undo in the toast), or wakes it. */
export function useSnooze(): (ask: Pick<Ask, "workspaceId" | "id">, snoozed: boolean) => Promise<void> {
  const snooze = useRpc(snoozeAsk);
  const queryClient = useQueryClient();
  const toast = useToast() as ToastWithAction;
  return useCallback(
    async (ask, snoozed) => {
      const refresh = () => {
        void queryClient.invalidateQueries({ queryKey: ["asks"] });
        asksChanged();
      };
      try {
        const { ask: next } = await snooze({ workspaceId: ask.workspaceId, id: ask.id, snoozed });
        refresh();
        if (!snoozed) return void toast.show(`${ask.id} is back.`);
        toast.show(`Snoozed ${ask.id} till ${wakeTime(next.snoozedUntil!)}.`, {
          action: {
            label: "Undo",
            onPress: () =>
              void snooze({ workspaceId: ask.workspaceId, id: ask.id, snoozed: false }).then(refresh, (error: unknown) =>
                toast.error(error instanceof Error ? error.message : String(error)),
              ),
          },
        });
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
        throw error;
      }
    },
    [snooze, queryClient, toast],
  );
}
