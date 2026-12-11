import { Markdown as HostMarkdown } from "@getpaseo/plugin/client/ui";
import type { ComponentProps, ComponentType } from "react";
import type { Ask } from "../shared/asks";
import { hostOf } from "./hosted";

// COMPAT(markdownWorkspace): FSH apps from fullstackhouse/paseo#420 give `Markdown` a `workspace` prop: file paths and
// `#123` references in the text resolve against that workspace and open there. Typed locally until the npm SDK has it.
// Older apps ignore it, and a path there opens only where a workspace is on screen.
const Markdown = HostMarkdown as ComponentType<
  ComponentProps<typeof HostMarkdown> & { workspace?: { serverId: string; workspaceId: string } }
>;

/**
 * An ask's Markdown with its links bound to the ask's workspace on its host, so a path in a body opens on the Asks
 * screen too. Asks without a host (workspace panels, pills, chat cards, the Overview) pass nothing and follow the
 * workspace on screen, which is not the ask's own when a lead's workspace shows a child's ask or a Discuss explainer's
 * workspace shows the ask it explains.
 */
export function AskMarkdown({ ask, children }: { ask: Pick<Ask, "workspaceId">; children: string }) {
  const host = hostOf(ask);
  return (
    <Markdown workspace={host ? { serverId: host.serverId, workspaceId: ask.workspaceId } : undefined}>{children}</Markdown>
  );
}
