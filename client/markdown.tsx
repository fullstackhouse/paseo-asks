import { Markdown as HostMarkdown } from "@getpaseo/plugin/client/ui";
import { createContext, useContext, type ComponentProps, type ComponentType } from "react";
import type { Ask } from "../shared/asks";
import { fileLinkMarkdown } from "../shared/links";
import { hostOf } from "./hosted";

// COMPAT(markdownWorkspace): FSH apps from fullstackhouse/paseo#420 give `Markdown` a `workspace` prop: file paths and
// `#123` references in the text resolve against that workspace and open there. Typed locally until the npm SDK has it.
// Older apps ignore it, and a path there opens only where a workspace is on screen.
const Markdown = HostMarkdown as ComponentType<
  ComponentProps<typeof HostMarkdown> & { workspace?: { serverId: string; workspaceId: string } }
>;

/** The host a surface renders for (`host.id` in its props). Asks read through `useRpc` carry no host of their own. */
export const RenderingHost = createContext<string | undefined>(undefined);

/**
 * The workspace an ask's links belong to: its own, on the host it came from, else on the host the surface renders
 * for. A lead's workspace shows its children's asks and a Discuss explainer's workspace the ask it explains, so the
 * workspace on screen is not always the ask's.
 */
export function askWorkspace(
  ask: Pick<Ask, "workspaceId">,
  renderingHost: string | undefined,
): { serverId: string; workspaceId: string } | undefined {
  const serverId = hostOf(ask)?.serverId ?? renderingHost;
  return serverId ? { serverId, workspaceId: ask.workspaceId } : undefined;
}

/** An ask's Markdown with its links bound to the ask's own workspace, wherever the ask is shown. */
export function AskMarkdown({ ask, children }: { ask: Pick<Ask, "workspaceId">; children: string }) {
  return <Markdown workspace={askWorkspace(ask, useContext(RenderingHost))}>{children}</Markdown>;
}

/**
 * An ask's link to a local file, as Markdown: only the host's Markdown opens `file://` everywhere. It shows the file in
 * a tab of the ask's workspace, wherever the file is on that host, at the URL's `#anchor`. `openExternalUrl` and
 * `Link` ignore `file://`, or need an open workspace that holds the file. No `ask`: the workspace on screen.
 */
export function FileLink({ ask, link }: { ask: Pick<Ask, "workspaceId"> | undefined; link: Ask["links"][number] }) {
  const text = fileLinkMarkdown(link);
  return ask ? <AskMarkdown ask={ask}>{text}</AskMarkdown> : <Markdown>{text}</Markdown>;
}
