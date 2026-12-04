import type { Ask } from "../shared/asks";
import { sendFailure, type SendVerb } from "./all-hosts";
import type { HostAsksStore } from "./host-store";
import { hostOf } from "./hosted";

/**
 * Sends a change to an ask from another host (an act, an undo, Discuss), guarded by the store's one check at the
 * moment of sending, against its state now (`guardSend`; refused with `send_refused`, nothing sent). A success
 * records that the ask waits for a read of its host that starts after it (`sent`); a failure that doesn't prove
 * nothing was sent records an unknown outcome. The caller only says so. Asks without a host go straight through.
 */
export function sendChange<T>(
  hosts: Pick<HostAsksStore, "guardSend" | "sent" | "markUnknown">,
  label: string,
  ask: Ask,
  answer: { verb: SendVerb; actionId?: string; note?: string; images?: readonly unknown[] },
  send: () => Promise<T>,
): Promise<T> {
  if (!hostOf(ask)) return send();
  let release: () => void;
  try {
    release = hosts.guardSend(ask, answer.verb);
  } catch (error) {
    return Promise.reject(error);
  }
  let pending: Promise<T>;
  try {
    pending = send();
  } catch (error) {
    pending = Promise.reject(error);
  }
  return pending.then(
    (result) => {
      // Recorded before the in-flight mark goes, so no tap fits in between.
      hosts.sent(ask, answer.verb);
      release();
      return result;
    },
    (error: unknown) => {
      const failure = sendFailure(error, label);
      if (failure.unknown) hosts.markUnknown(ask, { ...answer, reason: failure.reason! });
      release();
      throw error;
    },
  );
}
