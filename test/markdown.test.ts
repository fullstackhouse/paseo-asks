import { describe, expect, it, vi } from "vitest";

vi.mock("@getpaseo/plugin/client/ui", () => ({ Markdown: () => null }));

const { AskMarkdown } = await import("../client/markdown");
const { withHost } = await import("../client/hosted");

const ask = { workspaceId: "ws-1" } as Parameters<typeof withHost>[0];

describe("AskMarkdown", () => {
  it("binds the body's links to the ask's workspace on its host", () => {
    const element = AskMarkdown({ ask: withHost(ask, "host-1"), children: "`/tmp/mockups/index.html`" });
    expect(element.props).toMatchObject({
      workspace: { serverId: "host-1", workspaceId: "ws-1" },
      children: "`/tmp/mockups/index.html`",
    });
  });

  it("leaves an ask read on its own host to the workspace on screen", () => {
    const element = AskMarkdown({ ask, children: "body" });
    expect(element.props.workspace).toBeUndefined();
  });
});
