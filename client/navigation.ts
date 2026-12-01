import type { PluginScreenProps } from "@getpaseo/plugin/client";
import type { TimelinePosition } from "../shared/asks";

/**
 * Opens an agent's chat; with a position, scrolled to that timeline entry. `serverId` names the agent's host (agent
 * ids belong to one); without it the chat opens on the host the caller renders for, as before.
 */
export type OpenAgent = (agentId: string, position?: TimelinePosition, serverId?: string) => void;

type Navigation = NonNullable<PluginScreenProps["navigation"]>;

// COMPAT(openAgentTimelinePosition): FSH hosts scroll the chat to `timelinePosition`; the npm SDK has no type for it,
// and older hosts ignore it and open the chat at its end. Drop the cast when the SDK pin includes it.
// `serverId` is in the SDK since getpaseo/paseo#4942, older than `getPluginRpc`, so every app that lists other hosts'
// asks opens their agents on their own host.
type OpenAgentWithPosition = (input: { agentId: string; serverId?: string; timelinePosition?: TimelinePosition }) => void;

export function agentOpenerFor(navigation: Navigation): OpenAgent {
  return (agentId, position, serverId) =>
    (navigation.openAgent as OpenAgentWithPosition)({
      agentId,
      ...(serverId !== undefined && { serverId }),
      ...(position && { timelinePosition: position }),
    });
}
