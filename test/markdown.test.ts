import { describe, expect, it, vi } from "vitest";

vi.mock("@getpaseo/plugin/client/ui", () => ({ Markdown: () => null }));

const { askWorkspace } = await import("../client/markdown");
const { withHost } = await import("../client/hosted");

type AskLike = Parameters<typeof withHost>[0];

describe("askWorkspace", () => {
  it("binds an ask on the Asks screen to its workspace on the host it came from", () => {
    const ask = withHost({ workspaceId: "ws-1" } as AskLike, "host-2");
    expect(askWorkspace(ask, "host-1")).toEqual({ serverId: "host-2", workspaceId: "ws-1" });
  });

  it("binds a child's ask in the lead's panel to the child's workspace, not the lead's", () => {
    const childAsk = { workspaceId: "child-ws", parentWorkspaceId: "lead-ws" } as AskLike;
    expect(askWorkspace(childAsk, "host-1")).toEqual({ serverId: "host-1", workspaceId: "child-ws" });
  });

  it("binds nothing where the surface names no host", () => {
    expect(askWorkspace({ workspaceId: "ws-1" } as AskLike, undefined)).toBeUndefined();
  });
});
