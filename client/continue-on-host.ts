import * as hostClient from "@getpaseo/plugin/client";
import type { Ask } from "../shared/asks";

/** Where the new agent started, as the app reports it. */
export interface ContinuedAgent {
  serverId: string;
  workspaceId: string;
  agentId: string;
}

interface ForkInput {
  serverId?: string;
  agentId: string;
  prompt?: string;
  onStarted?(started: ContinuedAgent): void;
}

/**
 * COMPAT(forkAgentInNewWorkspace): FSH apps from fullstackhouse/paseo `feat/plugin-fork-agent` open Fork in a new
 * workspace for an agent; typed locally until the npm SDK pin has it. Older apps leave it undefined and the card
 * offers no **Fork in a new workspace…**. Remove the fallback after 2027-06-01.
 */
export const forkAgentInNewWorkspace = (hostClient as { forkAgentInNewWorkspace?: (input: ForkInput) => Promise<void> })
  .forkAgentInNewWorkspace;

/** What the new agent finds in its composer, under the asking agent's chat history. */
export function continuePrompt(ask: Pick<Ask, "id" | "title">, fromHost: string | undefined): string {
  const from = fromHost ? ` from ${fromHost}` : "";
  return [
    `This chat was forked here${from} to take over ask ${ask.id}: "${ask.title}".`,
    "Work on that ask only; the original agent keeps everything else in its workspace.",
    `${ask.id} is closed as moved, so don't wait for an answer to it.`,
  ].join(" ");
}

/** The note the ask closes with; the asking agent gets it in its "marked done" message. */
export function movedNote(started: ContinuedAgent, toHost: string): string {
  return [
    `Only this ask moved to ${toHost}: a new agent there takes it over`,
    `(paseo://h/${started.serverId}/agent/${started.agentId}).`,
    "Stop working on this ask here and carry on with everything else in this workspace.",
  ].join(" ");
}
