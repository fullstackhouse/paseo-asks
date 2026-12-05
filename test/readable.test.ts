import { describe, expect, it } from "vitest";
import { checkReadable, unreadableReason } from "../server/readable";

// The ask that prompted this check, then wordings that name things by what they do.
const UNREADABLE: [string, string[]][] = [
  ["#2516 (Phase 7) waits on #2524: merge #2524 so #2516's CI can pass?", ["Wait for #2524"]],
  ["Merge the schedule-limit fix so dictionary fields can ship?", ["Wait for its owner", "Merge #2524, then #2516"]],
  ["Deliver PRs #41–#46 in order", ["Deliver all in order"]],
];

const READABLE: [string, string[]][] = [
  ["Merge the schedule-limit fix so dictionary fields can ship?", ["Merge both in order", "Wait for its owner"]],
  ["Review spec PR #6: product structure", ["Approve the spec", "Request changes", "Open PR"]],
  ["Merge PR #30 when green", ["Merge when green", "Start once #12 is merged"]],
  ["Approve deploying 1.2.3 to production?", ["Approve", "Not yet"]],
  ["Deliver the six billing PRs in order", ["Deliver all in order"]],
  // The same number twice is still one PR.
  ["Merge #30 now, or rebase #30 first?", ["Merge now", "Rebase first"]],
];

describe("unreadableReason", () => {
  it.each(UNREADABLE)("flags %s", (title, labels) => {
    expect(unreadableReason(title, labels)).not.toBeNull();
  });
  it.each(READABLE)("passes %s", (title, labels) => {
    expect(unreadableReason(title, labels)).toBeNull();
  });
  it("refuses with the way to name it", () => {
    expect(() => checkReadable("#1 waits on #2", [])).toThrow(/by what it does .*numbers go in links/);
  });
});
