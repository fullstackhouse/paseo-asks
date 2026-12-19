import { useToast } from "@getpaseo/plugin/client/react-native";
import { useCallback } from "react";
import type { Ask } from "../shared/asks";
import { showFailure } from "./AsksView";
import { markPutOff } from "./deck";
import { failureOf, hostStore, refreshHostOf, useAskCalls } from "./every-host";
import { hostOf } from "./hosted";

/**
 * Puts an ask off (`true`: swipe left, Later) or takes that back (`false`: Undo). The card leaves at once; the ask's
 * host keeps it, so it stays off the cards on every device. While the host can't be read, it goes after the host's next
 * fresh read. `changed` re-renders the caller.
 */
export function usePutOff(changed: () => void): (ask: Ask, putOff: boolean) => void {
  const calls = useAskCalls();
  const toast = useToast();
  return useCallback(
    (ask: Ask, putOff: boolean) => {
      markPutOff(ask, putOff);
      changed();
      const send = () =>
        calls.putOff(ask, putOff).then(
          () => refreshHostOf(ask),
          (error: unknown) => {
            markPutOff(ask, !putOff);
            changed();
            showFailure(toast, failureOf(ask, error));
          },
        );
      const host = hostOf(ask);
      if (host && hostStore().isStale(ask)) hostStore().afterFreshRead(host.serverId, send);
      else void send();
    },
    [calls, toast, changed],
  );
}
