import { describe, expect, it } from "vitest";
import { activeWorkspaces, isBackground, mayShowScheduledRun, parentOnThisHost, parentWorkspace, showScheduledRun, type Ancestry } from "../server/workspaces";

type Api = Parameters<typeof activeWorkspaces>[0];

describe("activeWorkspaces", () => {
  it("follows every page without including background workspaces", async () => {
    const pages: Record<string, { ids: string[]; next: string | null }> = {
      "": { ids: ["wks_1", "wks_2"], next: "c1" },
      c1: { ids: ["wks_3"], next: null },
    };
    const requests: unknown[] = [];
    const api = {
      workspaces: {
        list: async (options: { page: { cursor?: string } }) => {
          requests.push(options);
          const page = pages[options.page.cursor ?? ""];
          return {
            entries: page.ids.map((id) => ({ id, name: `name of ${id}` })),
            pageInfo: { hasMore: page.next !== null, nextCursor: page.next },
          };
        },
      },
    } as unknown as Api;

    const live = await activeWorkspaces(api);

    expect([...live]).toEqual([
      ["wks_1", "name of wks_1"],
      ["wks_2", "name of wks_2"],
      ["wks_3", "name of wks_3"],
    ]);
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request).not.toHaveProperty("includeBackground", true);
      expect(request).not.toHaveProperty("filter.includeBackground", true);
    }
  });
});

describe("isBackground", () => {
  const apiWith = (refresh: () => Promise<unknown>) =>
    ({ workspaces: { ref: () => ({ refresh }) } }) as unknown as Parameters<typeof isBackground>[0];

  it("is true only for a background workspace", async () => {
    expect(await isBackground(apiWith(async () => ({ id: "wks_1", background: true })), "wks_1")).toBe(true);
    expect(await isBackground(apiWith(async () => ({ id: "wks_1", background: false })), "wks_1")).toBe(false);
    expect(await isBackground(apiWith(async () => ({ id: "wks_1" })), "wks_1")).toBe(false);
    expect(await isBackground(apiWith(async () => null), "wks_1")).toBe(false);
  });

  it("counts an unreadable workspace as visible", async () => {
    expect(
      await isBackground(
        apiWith(async () => {
          throw new Error("daemon gone");
        }),
        "wks_1",
      ),
    ).toBe(false);
  });
});

describe("parentWorkspace", () => {
  // agent → parent: child → lead → boss; agent → workspace; background workspaces.
  const ancestry = (parents: Record<string, string>, workspaces: Record<string, string>, background: string[]): Ancestry => ({
    parentOf: async (id) => parents[id] ?? null,
    workspaceOf: async (id) => workspaces[id] ?? null,
    isBackground: async (id) => background.includes(id),
  });

  it("is the parent's workspace when it is visible", async () => {
    const tree = ancestry({ child: "lead" }, { child: "wks_c", lead: "wks_l" }, ["wks_c"]);
    expect(await parentWorkspace(tree, "child", "wks_c")).toBe("wks_l");
  });

  it("climbs past a background parent to the first visible ancestor", async () => {
    const tree = ancestry({ child: "lead", lead: "boss" }, { child: "wks_c", lead: "wks_l", boss: "wks_b" }, ["wks_c", "wks_l"]);
    expect(await parentWorkspace(tree, "child", "wks_c")).toBe("wks_b");
  });

  it("is null without a parent here, for a parent in the same workspace, and on a label cycle", async () => {
    expect(await parentWorkspace(ancestry({}, { child: "wks_c" }, []), "child", "wks_c")).toBeNull();
    expect(await parentWorkspace(ancestry({ child: "lead" }, { child: "wks_c" }, []), "child", "wks_c")).toBeNull();
    expect(await parentWorkspace(ancestry({ child: "lead" }, { child: "wks_c", lead: "wks_c" }, []), "child", "wks_c")).toBeNull();
    const cycle = ancestry({ a: "b", b: "a" }, { a: "wks_a", b: "wks_b" }, ["wks_a", "wks_b"]);
    expect(await parentWorkspace(cycle, "a", "wks_a")).toBeNull();
  });
});

describe("parentOnThisHost", () => {
  const apiWith = (agents: Record<string, Record<string, string> | null>) =>
    ({
      agents: { ref: (id: string) => ({ refresh: async () => (id in agents ? { agent: { id, labels: agents[id] ?? {} } } : null) }) },
    }) as unknown as Parameters<typeof parentOnThisHost>[0];

  it("reads the parent label and checks the parent runs here", async () => {
    expect(await parentOnThisHost(apiWith({ child: { "paseo.parent-agent-id": "lead" }, lead: {} }), "child")).toBe("lead");
    // A parent on another host isn't known to this daemon.
    expect(await parentOnThisHost(apiWith({ child: { "paseo.parent-agent-id": "remote" } }), "child")).toBeNull();
    expect(await parentOnThisHost(apiWith({ child: {} }), "child")).toBeNull();
  });
});

describe("showScheduledRun", () => {
  function hostWith(labels: Record<string, string>, canSet = true) {
    const moved: { workspaceId: string; background: boolean }[] = [];
    const api = {
      agents: { ref: () => ({ refresh: async () => ({ agent: { labels } }) }) },
      workspaces: {
        ref: (workspaceId: string) => ({
          ...(canSet
            ? {
                setBackground: async (background: boolean) => {
                  moved.push({ workspaceId, background });
                  return { background };
                },
              }
            : {}),
        }),
      },
    } as unknown as Parameters<typeof showScheduledRun>[0];
    return { api, moved };
  }

  it("shows the hidden workspace of an agent a schedule started", async () => {
    const { api, moved } = hostWith({ "paseo.schedule-id": "s1", "paseo.schedule-run": "r1" });
    expect(await showScheduledRun(api, "agent-1", "wks_1")).toBe(true);
    expect(moved).toEqual([{ workspaceId: "wks_1", background: false }]);
  });

  it("leaves every other background agent hidden", async () => {
    const { api, moved } = hostWith({ "paseo.parent-agent-id": "lead-1" });
    expect(await showScheduledRun(api, "agent-1", "wks_1")).toBe(false);
    expect(moved).toEqual([]);
  });

  it("says no on a host that can't move a workspace", async () => {
    const { api } = hostWith({ "paseo.schedule-run": "r1" }, false);
    expect(await showScheduledRun(api, "agent-1", "wks_1")).toBe(false);
    expect(await mayShowScheduledRun(api, "agent-1", "wks_1")).toBe(false);
  });

  it("tells whether it may show a run without moving it", async () => {
    const run = hostWith({ "paseo.schedule-run": "r1" });
    expect(await mayShowScheduledRun(run.api, "agent-1", "wks_1")).toBe(true);
    expect(run.moved).toEqual([]);
    expect(await mayShowScheduledRun(hostWith({ "paseo.parent-agent-id": "lead-1" }).api, "agent-1", "wks_1")).toBe(false);
  });
});
