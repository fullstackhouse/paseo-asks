import { describe, expect, it, vi } from "vitest";
import type { PrState } from "../shared/asks";
import { ghDeploymentDescriptions, summarizeDeployments, type DeploymentNode } from "../server/deployments";
import { describePrChange } from "../server/github";
import { deployChips } from "../shared/deployments";

const node = (createdAt: string, state: string | null, environmentUrl: string | null, logUrl = `https://ci.example.com/${createdAt}`): DeploymentNode => ({
  environment: "preview",
  createdAt,
  latestStatus: state ? { state, logUrl } : null,
  statuses: { nodes: [{ environmentUrl: null }, { environmentUrl }] },
});

const APP = "https://pr-7.example.dev";
const DOCS = "https://docs-pr-7.example.dev";

describe("summarizeDeployments", () => {
  it("keeps one entry per URL, the newest deployment's, labelled by host", () => {
    expect(
      summarizeDeployments([
        node("2026-11-18T10:00:00Z", "FAILURE", APP),
        node("2026-11-18T11:00:00Z", "SUCCESS", APP),
        node("2026-11-18T11:00:01Z", "IN_PROGRESS", DOCS),
      ]),
    ).toEqual([
      { label: "docs-pr-7.example.dev", state: "deploying", url: DOCS, link: "https://ci.example.com/2026-11-18T11:00:01Z" },
      { label: "pr-7.example.dev", state: "ready", url: APP, link: APP },
    ]);
  });

  it("maps states, links failures to their logs, and skips inactive or status-less ones", () => {
    expect(summarizeDeployments([node("1", "ERROR", APP)])).toEqual([
      { label: "pr-7.example.dev", state: "failed", url: APP, link: "https://ci.example.com/1" },
    ]);
    expect(summarizeDeployments([node("1", "QUEUED", APP, "")])[0]).toMatchObject({ state: "deploying", link: APP });
    expect(summarizeDeployments([node("1", "SUCCESS", APP), node("2", "INACTIVE", APP)])).toEqual([]);
    expect(summarizeDeployments([node("1", null, APP)])).toEqual([]);
  });

  it("shows URL-less deployments only while one deploys, as a single entry", () => {
    expect(summarizeDeployments([node("1", "SUCCESS", null), node("2", "FAILURE", null)])).toEqual([]);
    expect(
      summarizeDeployments([node("1", "PENDING", null), node("2", "IN_PROGRESS", null), node("3", "SUCCESS", APP)]),
    ).toEqual([
      { label: "pr-7.example.dev", state: "ready", url: APP, link: APP },
      { label: "Deploying", state: "deploying", link: "https://ci.example.com/2" },
    ]);
  });

  it("returns nothing without deployments", () => {
    expect(summarizeDeployments([])).toEqual([]);
  });
});

const described = (environment: string, description: string, createdAt: string, state: string | null, environmentUrl: string | null): DeploymentNode => ({
  ...node(createdAt, state, environmentUrl),
  environment,
  description,
});

/** A preview and five design atlases on one head commit, each atlas its own environment with a description. */
const ATLASES = ["orders", "invoices", "stock", "returns", "settings"];
const previewWithAtlases = [
  node("2026-12-18T10:00:00Z", "SUCCESS", APP),
  ...ATLASES.map((slug, index) =>
    described(`atlas/${slug}/pr-7`, `Atlas · ${slug[0].toUpperCase()}${slug.slice(1)}`, `2026-12-18T10:0${index + 1}:00Z`, "SUCCESS", `${APP}/prototypes/${slug}/index.html`),
  ),
];

describe("summarizeDeployments with descriptions", () => {
  it("labels described deployments by their description, one entry per environment", () => {
    const entries = summarizeDeployments(previewWithAtlases);
    expect(entries.map((entry) => entry.label)).toEqual(["pr-7.example.dev", "Atlas · Invoices", "Atlas · Orders", "Atlas · Returns", "Atlas · Settings", "Atlas · Stock"]);
    expect(entries[0]).toEqual({ label: "pr-7.example.dev", state: "ready", url: APP, link: APP });
    expect(entries[2]).toEqual({ label: "Atlas · Orders", state: "ready", url: `${APP}/prototypes/orders/index.html`, link: `${APP}/prototypes/orders/index.html`, described: true });
  });

  it("dedupes described deployments per environment, the newest winning even with a new URL", () => {
    const entries = summarizeDeployments([
      described("docs/pr-7", "Docs", "1", "SUCCESS", `${APP}/docs/v1`),
      described("docs/pr-7", "Docs", "2", "SUCCESS", `${APP}/docs/v2`),
      described("docs/pr-7", "Docs", "3", "INACTIVE", `${APP}/docs/v2`),
      described("guide/pr-7", "Guide", "1", "SUCCESS", `${APP}/guide`),
      described("guide/pr-7", "Guide", "2", "IN_PROGRESS", `${APP}/guide`),
    ]);
    expect(entries).toEqual([{ label: "Guide", state: "deploying", url: `${APP}/guide`, link: "https://ci.example.com/2", described: true }]);
    expect(summarizeDeployments([described("docs/pr-7", "Docs", "1", "SUCCESS", `${APP}/docs/v1`), described("docs/pr-7", "Docs", "2", "SUCCESS", `${APP}/docs/v2`)])).toEqual([
      { label: "Docs", state: "ready", url: `${APP}/docs/v2`, link: `${APP}/docs/v2`, described: true },
    ]);
  });

  it("shows a described deployment without a URL only while it deploys or once it failed, without hiding the ready one", () => {
    expect(summarizeDeployments([described("docs/pr-7", "Docs", "1", "SUCCESS", `${APP}/docs`), described("docs/pr-7", "Docs", "2", null, null)])).toEqual([
      { label: "Docs", state: "ready", url: `${APP}/docs`, link: `${APP}/docs`, described: true },
    ]);
    expect(summarizeDeployments([described("docs/pr-7", "Docs", "1", "FAILURE", null)])).toEqual([
      { label: "Docs", state: "failed", link: "https://ci.example.com/1", described: true },
    ]);
  });

  it("puts undescribed entries first, then the rest by label, and a blank description counts as none", () => {
    expect(
      summarizeDeployments([described("b", "Beta", "1", "SUCCESS", `${APP}/b`), described("a", "Alpha", "2", "SUCCESS", `${APP}/a`), described("x", "  ", "3", "SUCCESS", DOCS)]).map((entry) => entry.label),
    ).toEqual(["docs-pr-7.example.dev", "Alpha", "Beta"]);
  });
});

describe("deployChips", () => {
  const label = (chip: ReturnType<typeof deployChips>[number]) => (chip.kind === "link" ? chip.entry.label : `${chip.label} (${chip.entries.length})`);

  it("folds a preview and five atlases into two chips: the preview and one Atlas group", () => {
    const chips = deployChips(summarizeDeployments(previewWithAtlases));
    expect(chips.map(label)).toEqual(["pr-7.example.dev", "Atlas (5)"]);
    const group = chips[1];
    expect(group.kind === "group" && group.entries.map((entry) => entry.label)).toEqual(["Atlas · Invoices", "Atlas · Orders", "Atlas · Returns", "Atlas · Settings", "Atlas · Stock"]);
  });

  it("orders undescribed links first, then single links by label, then groups, and keeps a group of one a plain chip", () => {
    const entry = (label: string, isDescribed = true) => ({ label, state: "ready" as const, url: `https://x/${label}`, link: `https://x/${label}`, ...(isDescribed ? { described: true } : {}) });
    const chips = deployChips([entry("Zed · One"), entry("Docs · B"), entry("Storybook"), entry("Docs · A"), entry("pr-7.example.dev", false), entry("Api")]);
    expect(chips.map(label)).toEqual(["pr-7.example.dev", "Api", "Storybook", "Zed · One", "Docs (2)"]);
    // " · " in an undescribed label (a host can't have one, but a "Deploying" entry stays put) never folds.
    expect(deployChips([entry("A · B", false), entry("A · C", false)]).map(label)).toEqual(["A · B", "A · C"]);
  });
});

describe("describePrChange with deployments", () => {
  const pr = (deployments?: PrState["deployments"]): PrState => ({
    number: 7,
    url: "https://github.com/o/r/pull/7",
    state: "OPEN",
    isDraft: false,
    reviewDecision: null,
    checks: "pending",
    mergeable: "MERGEABLE",
    deployments,
    fetchedAt: "2026-11-18T00:00:00Z",
  });
  const ready = { label: "pr-7.example.dev", state: "ready" as const, url: APP, link: APP };
  const deploying = { ...ready, state: "deploying" as const, link: "https://ci.example.com/1" };

  it("reports a preview that became ready, once", () => {
    expect(describePrChange(pr([deploying]), pr([ready]))).toBe(`PR #7 preview ready: ${APP}`);
    expect(describePrChange(pr([]), pr([ready]))).toBe(`PR #7 preview ready: ${APP}`);
    expect(describePrChange(pr([ready]), pr([ready]))).toBeNull();
  });

  it("reports links one line per chip: described ones by label, a group once as a whole", () => {
    const atlas = (title: string, state: "ready" | "deploying") => ({ label: `Atlas · ${title}`, state, url: `${APP}/prototypes/${title}`, link: `${APP}/prototypes/${title}`, described: true });
    const docs = { label: "Docs", state: "ready" as const, url: `${APP}/docs`, link: `${APP}/docs`, described: true };
    const titles = ["Orders", "Stock", "Returns"];
    expect(describePrChange(pr([deploying, ...titles.map((title) => atlas(title, "deploying"))]), pr([ready, docs, ...titles.map((title) => atlas(title, "ready"))]))).toBe(
      `PR #7 preview ready: ${APP}, Docs ready: ${APP}/docs, Atlas (3) ready`,
    );
    // Part of a group: only the members that just became ready, by name.
    expect(describePrChange(pr([ready, atlas("Orders", "deploying"), atlas("Stock", "deploying"), atlas("Returns", "ready")]), pr([ready, atlas("Orders", "ready"), atlas("Stock", "deploying"), atlas("Returns", "ready")]))).toBe(
      "PR #7 Atlas ready: Orders",
    );
    // A described link keeps its identity across a new URL (one entry per environment).
    expect(describePrChange(pr([docs]), pr([{ ...docs, url: `${APP}/docs2`, link: `${APP}/docs2` }]))).toBeNull();
  });

  it("stays quiet when a ready link only changes label kind (snapshots from before descriptions, a failed read)", () => {
    const url = `${APP}/prototypes/orders`;
    const byHost = { label: "pr-7.example.dev", state: "ready" as const, url, link: url };
    const described = { label: "Atlas · Orders", state: "ready" as const, url, link: url, described: true };
    expect(describePrChange(pr([ready, byHost]), pr([ready, described]))).toBeNull();
    expect(describePrChange(pr([ready, described]), pr([ready, byHost]))).toBeNull();
  });

  it("stays quiet when the earlier snapshot had no deployments lookup", () => {
    expect(describePrChange(pr(), pr([ready]))).toBeNull();
  });
});

describe("ghDeploymentDescriptions", () => {
  it("reads the head commit's deployments in one GraphQL call, each environment's newest description winning", async () => {
    const calls: string[][] = [];
    const describe = ghDeploymentDescriptions(async (args) => {
      calls.push(args);
      return JSON.stringify({ data: { repository: { object: { deployments: { nodes: [
        { environment: "preview", description: null, createdAt: "2026-12-18T09:00:00Z" },
        { environment: "docs/pr-7", description: "Docs", createdAt: "2026-12-18T09:30:00Z" },
        { environment: "docs/pr-7", description: "Docs · API", createdAt: "2026-12-18T10:00:00Z" },
      ] } } } } });
    });
    expect(await describe("https://github.com/o/r/pull/7", "abc123")).toEqual(
      new Map([["preview", null], ["docs/pr-7", "Docs · API"]]),
    );
    expect(calls[0]).toEqual(expect.arrayContaining(["-f", "owner=o", "-f", "name=r", "-f", "sha=abc123"]));
  });

  it("reads nothing for a PR outside github.com, or a commit GitHub doesn't know", async () => {
    const run = vi.fn(async () => JSON.stringify({ data: { repository: { object: null } } }));
    expect(await ghDeploymentDescriptions(run)("https://git.example.com/o/r/pull/7", "abc")).toEqual(new Map());
    expect(run).not.toHaveBeenCalled();
    expect(await ghDeploymentDescriptions(run)("https://github.com/o/r/pull/7", "abc")).toEqual(new Map());
  });
});
