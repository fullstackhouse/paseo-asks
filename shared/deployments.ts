import type { Deployment } from "./asks";

/** A card chip: one link, or the described links whose labels share the part before " · " (`Docs · API`, `Docs · Guide`). */
export type DeployChip = { kind: "link"; entry: Deployment } | { kind: "group"; label: string; entries: Deployment[] };

const SEPARATOR = " · ";

/** The group a described link folds into, by the part of its label before " · "; null for one that doesn't fold. */
export const groupLabel = (entry: Deployment): string | null =>
  entry.described && entry.label.includes(SEPARATOR) ? entry.label.slice(0, entry.label.indexOf(SEPARATOR)) : null;

/** A grouped link's name in its group's menu: the part of the label after " · ". */
export const memberLabel = (entry: Deployment): string =>
  groupLabel(entry) === null ? entry.label : entry.label.slice(entry.label.indexOf(SEPARATOR) + SEPARATOR.length);

/**
 * The PR's links as chips (SPEC-060, as paseo-inbox shows them): links without a description (the preview) first, then
 * single links by label, then groups by label, each group's links by name. A group of one stays a plain chip.
 */
export function deployChips(entries: readonly Deployment[]): DeployChip[] {
  const groups = new Map<string, Deployment[]>();
  for (const entry of entries) {
    const group = groupLabel(entry);
    if (group !== null) groups.set(group, [...(groups.get(group) ?? []), entry]);
  }
  const byLabel = (a: Deployment, b: Deployment) => a.label.localeCompare(b.label);
  const undescribed = entries.filter((entry) => !entry.described);
  const singles = entries.filter((entry) => entry.described && (groups.get(groupLabel(entry) ?? "")?.length ?? 1) === 1).sort(byLabel);
  const folded = [...groups].filter(([, members]) => members.length > 1).sort(([a], [b]) => a.localeCompare(b));
  return [
    ...[...undescribed, ...singles].map((entry) => ({ kind: "link" as const, entry })),
    ...folded.map(([label, members]) => ({ kind: "group" as const, label, entries: [...members].sort((a, b) => memberLabel(a).localeCompare(memberLabel(b))) })),
  ];
}
