import * as hostClient from "@getpaseo/plugin/client";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { Ask } from "../shared/asks";
import { askKey, hostOf, workspaceKey } from "./hosted";
import { askQueue } from "./queue";
import type { ScreenAsks } from "./screen-asks";

/**
 * COMPAT(projectCategories): FSH apps from fullstackhouse/paseo#320 export the sidebar's project categories
 * (`useProjectCategories`) and the state hooks that tie a workspace to its project's category (`useProjects`,
 * `useWorkspaces`). Typed locally until the npm SDK pin has them. Older apps leave them undefined and the Asks screen
 * shows no category filter. Remove the fallback after 2027-06-01.
 */
interface Category {
  readonly id: string;
  readonly name: string;
}
interface Ref {
  readonly key: string;
  readonly hostId: string;
  readonly id: string;
}
interface Group {
  readonly key: string;
  readonly items: readonly Ref[];
}
interface ProjectSnapshot {
  readonly category: Category | null;
}
interface WorkspaceSnapshot {
  /** Null for a workspace that belongs to no project. */
  readonly project: Ref | null;
}

const sdk = hostClient as {
  useProjectCategories?: () => { readonly categories: readonly Category[]; readonly selection: string | null };
  useProjects?: (query: { groupBy(project: ProjectSnapshot): string }) => readonly Group[];
  useWorkspaces?: (query: { groupBy(workspace: WorkspaceSnapshot): string }) => readonly Group[];
};

const hooks =
  sdk.useProjectCategories && sdk.useProjects && sdk.useWorkspaces
    ? { categories: sdk.useProjectCategories, projects: sdk.useProjects, workspaces: sdk.useWorkspaces }
    : undefined;

/** Which asks the Asks screen shows: every ask (`null`), asks from projects in no category, or one category's id. */
export type CategoryFilter = null | typeof UNCATEGORIZED | string;
export const UNCATEGORIZED = "uncategorized";

/** Where an ask's workspace is filed: a category id, `UNCATEGORIZED`, or `undefined` when this device doesn't know it. */
export type CategoryOf = (ask: Ask) => string | undefined;

/**
 * Whether `ask` passes `filter`. An ask whose workspace this device doesn't list (archived, on a host it can't read)
 * shows only under every ask: a category can't claim it.
 */
export function matchesCategory(filter: CategoryFilter, ask: Ask, categoryOf: CategoryOf): boolean {
  return filter === null || categoryOf(ask) === filter;
}

/**
 * Category lookup by workspace. `byWorkspace` is keyed by `workspaceKey(hostId, workspaceId)` and `byWorkspaceId` by
 * the bare id, for asks read without a host (the one-host screen). An ask goes by its own workspace, else by its
 * owner's parent's: a background child's workspace isn't listed.
 */
export function categoryLookup(
  projectGroups: readonly Group[],
  workspaceGroups: readonly Group[],
): CategoryOf {
  const categoryOfProject = new Map<string, string>();
  for (const group of projectGroups) for (const project of group.items) categoryOfProject.set(project.key, group.key);
  const byWorkspace = new Map<string, string>();
  const byWorkspaceId = new Map<string, string>();
  for (const group of workspaceGroups) {
    const category = categoryOfProject.get(group.key);
    if (category === undefined) continue;
    for (const workspace of group.items) {
      byWorkspace.set(workspaceKey(workspace.hostId, workspace.id), category);
      byWorkspaceId.set(workspace.id, category);
    }
  }
  const find = (ask: Ask, workspaceId: string) => {
    const host = hostOf(ask);
    return host ? byWorkspace.get(workspaceKey(host.serverId, workspaceId)) : byWorkspaceId.get(workspaceId);
  };
  return (ask) => find(ask, ask.workspaceId) ?? (ask.parentWorkspaceId ? find(ask, ask.parentWorkspaceId) : undefined);
}

// One filter for the list, the split view, the cards and the sidebar count, so switching views keeps it. Kept in
// memory: the SDK stores no UI state.
let selected: CategoryFilter = null;
// The sidebar's selection as last seen; `undefined` until the first look.
let sidebarSeen: CategoryFilter | undefined;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function setCategoryFilter(next: CategoryFilter): void {
  if (next === selected) return;
  selected = next;
  for (const listener of listeners) listener();
}

/**
 * Takes the sidebar's category whenever it changes there (and on the first look), so picking a category in the
 * sidebar narrows the asks too. A pick on the Asks screen holds until the sidebar changes again.
 */
export function followSidebar(selection: CategoryFilter): void {
  if (selection === sidebarSeen) return;
  sidebarSeen = selection;
  setCategoryFilter(selection);
}

/** The picked filter as stored, before it is checked against the categories that still exist. */
export function categoryFilterNow(): CategoryFilter {
  return selected;
}

export interface CategoryFilterState {
  /** The sidebar's categories in its order; empty when there are none or the app can't tell. */
  categories: readonly Category[];
  /** The filter in force: a category deleted since it was picked counts as every ask. */
  filter: CategoryFilter;
  matches(ask: Ask): boolean;
}

const NO_FILTER: CategoryFilterState = { categories: [], filter: null, matches: () => true };

function useNoCategories(): CategoryFilterState {
  return NO_FILTER;
}

function useCategories(): CategoryFilterState {
  const { categories, selection } = hooks!.categories();
  useEffect(() => followSidebar(selection), [selection]);
  const projectGroups = hooks!.projects(PROJECTS_BY_CATEGORY);
  const workspaceGroups = hooks!.workspaces(WORKSPACES_BY_PROJECT);
  const chosen = useSyncExternalStore(subscribe, categoryFilterNow);
  return useMemo(() => {
    const filter =
      chosen === null || categories.length === 0
        ? null
        : chosen === UNCATEGORIZED || categories.some((category) => category.id === chosen)
          ? chosen
          : null;
    if (filter === null) return { categories, filter, matches: () => true };
    const categoryOf = categoryLookup(projectGroups, workspaceGroups);
    return { categories, filter, matches: (ask: Ask) => matchesCategory(filter, ask, categoryOf) };
  }, [categories, projectGroups, workspaceGroups, chosen]);
}

const PROJECTS_BY_CATEGORY = { groupBy: (project: ProjectSnapshot) => project.category?.id ?? UNCATEGORIZED };
/**
 * Exported for tests. Workspaces without a project share a key no project has, so `categoryLookup` files them nowhere:
 * like in the sidebar, a category never shows them, Uncategorized included.
 */
export const WORKSPACES_BY_PROJECT = { groupBy: (workspace: WorkspaceSnapshot) => workspace.project?.key ?? "" };

/** The Asks category filter, for the screen and the sidebar count. Hosts without the category hooks get none: every ask, no picker. */
export const useCategoryFilter: () => CategoryFilterState = hooks ? useCategories : useNoCategories;

/** The picker's label for `filter`. */
export function categoryLabel(filter: CategoryFilter, categories: readonly Category[]): string {
  if (filter === null) return "All projects";
  if (filter === UNCATEGORIZED) return "Uncategorized";
  return categories.find((category) => category.id === filter)?.name ?? "All projects";
}

export interface ScreenCategory {
  name: string;
  /** Asks in Needs you that the category leaves out. */
  needsYouElsewhere: number;
}

/**
 * The screen's asks in the picked category. Host notices and unknown hosts stay: they aren't about one category. An
 * ask answered on the screen (`awaiting`) no longer counts as waiting elsewhere.
 */
export function narrowToCategory(asks: ScreenAsks, category: CategoryFilterState): ScreenAsks {
  if (category.filter === null) return asks;
  const kept: Ask[] = [];
  const elsewhere: Ask[] = [];
  for (const ask of asks.asks) {
    if (category.matches(ask)) kept.push(ask);
    else if (!asks.awaiting?.has(askKey(ask))) elsewhere.push(ask);
  }
  const needsYouElsewhere = askQueue(elsewhere, asks.snoozed).needs_you.length;
  return { ...asks, asks: kept, category: { name: categoryLabel(category.filter, category.categories), needsYouElsewhere } };
}

/** Needs you, empty: names the picked category, so an empty screen doesn't read as nothing waiting anywhere. */
export function nothingWaitingText(category: ScreenCategory | undefined): string {
  return category ? `Nothing in ${category.name} waiting on you.` : NOTHING_WAITING;
}

export const NOTHING_WAITING = "Nothing waiting on you.";

/** Under an empty Needs you: how many asks wait on you in the categories the screen leaves out. */
export function elsewhereText(category: ScreenCategory | undefined): string | undefined {
  const count = category?.needsYouElsewhere ?? 0;
  if (count === 0) return undefined;
  return count === 1 ? "1 ask waits in other categories." : `${count} asks wait in other categories.`;
}
