import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Ask } from "../shared/asks";
import {
  categoryLabel,
  categoryLookup,
  elsewhereText,
  matchesCategory,
  narrowToCategory,
  nothingWaitingText,
  UNCATEGORIZED,
  WORKSPACES_BY_PROJECT,
} from "../client/categories";
import { askKey, snoozeKey } from "../client/hosted";
import type { ScreenAsks } from "../client/screen-asks";
import { withHost } from "../client/hosted";

const ref = (hostId: string, id: string) => ({ key: JSON.stringify([hostId, id]), hostId, id });

const ask = (workspaceId: string, fields: Partial<Ask> = {}): Ask => ({
  id: "A1",
  workspaceId,
  ownerAgentId: "agent",
  kind: "question",
  title: "Which one?",
  actions: [],
  links: [],
  status: "open",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...fields,
});

// Host "laptop": project p1 (category "work") has workspace w1, project p2 (no category) has w2.
// Host "server": project p1 (category "side") has workspace w1 too: ids repeat across hosts.
const projects = [
  { key: "work", items: [ref("laptop", "p1")] },
  { key: UNCATEGORIZED, items: [ref("laptop", "p2")] },
  { key: "side", items: [ref("server", "p1")] },
];
const workspaces = [
  { key: ref("laptop", "p1").key, items: [ref("laptop", "w1")] },
  { key: ref("laptop", "p2").key, items: [ref("laptop", "w2")] },
  { key: ref("server", "p1").key, items: [ref("server", "w1")] },
];
const categoryOf = categoryLookup(projects, workspaces);

describe("categoryLookup", () => {
  it("files an ask under its workspace's project category on the ask's own host", () => {
    expect(categoryOf(withHost(ask("w1"), "laptop"))).toBe("work");
    expect(categoryOf(withHost(ask("w1"), "server"))).toBe("side");
    expect(categoryOf(withHost(ask("w2"), "laptop"))).toBe(UNCATEGORIZED);
  });

  it("goes by the parent's workspace when the ask's own isn't listed", () => {
    expect(categoryOf(withHost(ask("child", { parentWorkspaceId: "w2" }), "laptop"))).toBe(UNCATEGORIZED);
  });

  it("knows nothing about a workspace this device doesn't list", () => {
    expect(categoryOf(withHost(ask("archived"), "laptop"))).toBeUndefined();
    expect(categoryOf(withHost(ask("w2"), "server"))).toBeUndefined();
  });

  it("matches by workspace id alone for asks read without a host", () => {
    expect(categoryOf(ask("w2"))).toBe(UNCATEGORIZED);
  });
});

describe("workspaces without a project", () => {
  // A throw here takes down everything that reads the filter: the sidebar row and the Asks screen.
  it("are grouped apart from every project and filed in no category", () => {
    const key = WORKSPACES_BY_PROJECT.groupBy({ project: null });
    expect(projects.flatMap((group) => group.items.map((project) => project.key))).not.toContain(key);
    const lookup = categoryLookup(projects, [...workspaces, { key, items: [ref("laptop", "loose")] }]);
    expect(lookup(withHost(ask("loose"), "laptop"))).toBeUndefined();
    expect(lookup(withHost(ask("w1"), "laptop"))).toBe("work");
  });
});

describe("matchesCategory", () => {
  const unlisted = withHost(ask("archived"), "laptop");

  it("shows every ask, unlisted ones too, with no filter", () => {
    expect(matchesCategory(null, unlisted, categoryOf)).toBe(true);
  });

  it("shows only the picked category's asks", () => {
    expect(matchesCategory("work", withHost(ask("w1"), "laptop"), categoryOf)).toBe(true);
    expect(matchesCategory("work", withHost(ask("w1"), "server"), categoryOf)).toBe(false);
    expect(matchesCategory(UNCATEGORIZED, withHost(ask("w2"), "laptop"), categoryOf)).toBe(true);
  });

  it("keeps an unlisted workspace's ask out of every category, Uncategorized included", () => {
    expect(matchesCategory("work", unlisted, categoryOf)).toBe(false);
    expect(matchesCategory(UNCATEGORIZED, unlisted, categoryOf)).toBe(false);
  });
});

describe("categoryLabel", () => {
  const categories = [{ id: "work", name: "Work" }];

  it("names the filter as the sidebar switcher does", () => {
    expect(categoryLabel(null, categories)).toBe("All projects");
    expect(categoryLabel(UNCATEGORIZED, categories)).toBe("Uncategorized");
    expect(categoryLabel("work", categories)).toBe("Work");
  });
});

describe("followSidebar", () => {
  let categories: typeof import("../client/categories");
  const filter = () => categories.categoryFilterNow();

  beforeEach(async () => {
    vi.resetModules();
    categories = await import("../client/categories");
  });

  it("takes the sidebar's category on the first look", () => {
    categories.followSidebar("work");
    expect(filter()).toBe("work");
  });

  it("keeps a pick made on the Asks screen until the sidebar changes again", () => {
    categories.followSidebar("work");
    categories.setCategoryFilter(UNCATEGORIZED);
    categories.followSidebar("work");
    expect(filter()).toBe(UNCATEGORIZED);
    categories.followSidebar(null);
    expect(filter()).toBeNull();
  });
});

describe("narrowToCategory", () => {
  const categories = [{ id: "work", name: "Work" }];
  const work = (filter: string | null) => ({
    categories,
    filter,
    matches: (candidate: Ask) => matchesCategory(filter, candidate, categoryOf),
  });
  const screen = (asks: Ask[], fields: Partial<ScreenAsks> = {}): ScreenAsks => ({
    pending: false,
    asks,
    readAtOf: () => 0,
    workspaceName: () => "",
    groupOf: (ask) => ask.workspaceId,
    snoozed: new Set(),
    stale: () => false,
    outOfDate: () => false,
    checking: false,
    notices: [],
    unknown: [],
    ...fields,
  });
  const inWork = withHost(ask("w1", { id: "A1" }), "laptop");
  const open = withHost(ask("w2", { id: "A2" }), "laptop");
  const working = withHost(ask("w2", { id: "A3", status: "in_progress" }), "laptop");
  const snoozed = withHost(ask("w1", { id: "A4" }), "server");
  const stale = withHost(ask("w2", { id: "A5" }), "laptop");
  const answered = withHost(ask("w2", { id: "A6" }), "laptop");

  it("leaves the screen as it is with no category picked", () => {
    const asks = screen([inWork, open]);
    expect(narrowToCategory(asks, work(null))).toBe(asks);
  });

  it("keeps the category's asks and counts the ones waiting on you elsewhere, offline hosts' too", () => {
    const narrowed = narrowToCategory(
      screen([inWork, open, working, snoozed, stale, answered], {
        snoozed: new Set([snoozeKey(snoozed)]),
        stale: (candidate) => candidate === stale,
        awaiting: new Set([askKey(answered)]),
      }),
      work("work"),
    );
    expect(narrowed.asks).toEqual([inWork]);
    // A2, and A5 from a host that can't be read now: answers to it wait for its host.
    expect(narrowed.category).toEqual({ name: "Work", needsYouElsewhere: 2 });
  });
});

describe("empty Needs you", () => {
  it("names the picked category and counts the rest", () => {
    expect(nothingWaitingText(undefined)).toBe("Nothing waiting on you.");
    expect(nothingWaitingText({ name: "Work", needsYouElsewhere: 0 })).toBe("Nothing in Work waiting on you.");
    expect(elsewhereText(undefined)).toBeUndefined();
    expect(elsewhereText({ name: "Work", needsYouElsewhere: 0 })).toBeUndefined();
    expect(elsewhereText({ name: "Work", needsYouElsewhere: 1 })).toBe("1 ask waits in other categories.");
    expect(elsewhereText({ name: "Work", needsYouElsewhere: 3 })).toBe("3 asks wait in other categories.");
  });
});
