import type { Ask } from "../shared/asks";
import { sendFailure, type SendPath, type SendVerb, type UnknownReason } from "./all-hosts";

/** The answers a send is checked against and recorded in, for the host it goes to. */
export interface SendGuard {
  guardSend(ask: Ask, verb: SendVerb): () => void;
  sent(ask: Ask, verb: SendVerb): void;
  markUnknown(ask: Ask, answer: { verb: SendVerb; reason: UnknownReason; actionId?: string; note?: string }): void;
}

/**
 * Sends a change to an ask (an act, an undo, Discuss), guarded by one check at the moment of sending, against the
 * state now (`guardSend`; refused with `send_refused`, nothing sent). A success records that the ask waits for a read
 * of its host that starts after it (`sent`); a failure that doesn't prove nothing was sent records an unknown
 * outcome. The caller only says so. `path`: how it is sent, which decides what its errors prove.
 */
export function sendChange<T>(
  hosts: SendGuard,
  label: string,
  ask: Ask,
  answer: { verb: SendVerb; actionId?: string; note?: string },
  send: () => Promise<T>,
  path: SendPath = "getPluginRpc",
): Promise<T> {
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
      const failure = sendFailure(error, label, path);
      if (failure.unknown) hosts.markUnknown(ask, { ...answer, reason: failure.reason! });
      release();
      throw error;
    },
  );
}
