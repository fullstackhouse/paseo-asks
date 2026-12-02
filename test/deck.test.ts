import { beforeEach, describe, expect, it } from "vitest";
import {
  askKey,
  deckCards,
  nextReturn,
  putOff,
  putOffAsks,
  putOffCount,
  queueOrder,
  readKey,
  releasedSwipe,
  resetLater,
  restoreLater,
  swipeAction,
  withHeld,
} from "../client/deck";
import type { Action, Ask } from "../shared/asks";

const ask = (id: string, fields: Partial<Ask> = {}): Ask => ({
  id,
  workspaceId: "workspace",
  ownerAgentId: "agent",
  title: id,
  kind: "decision",
  status: "open",
  actions: [],
  links: [],
  createdAt: "2026-11-09T00:00:00Z",
  updatedAt: "2026-11-09T00:00:00Z",
  ...fields,
});

const action = (id: string, fields: Partial<Action> = {}): Action => ({ id, label: id, kind: "resolve", ...fields });

describe("ask deck", () => {
  beforeEach(() => resetLater());

  const queue = [ask("A1"), ask("A2"), ask("A3")];
  const ids = (asks: Ask[]) => asks.map((item) => item.id);

  const HOUR = 60 * 60 * 1000;
  const t0 = Date.parse("2026-12-02T10:00:00Z");

  it("keeps the queue's order until something is put off", () => {
    expect(ids(deckCards(queue, putOffAsks(), t0))).toEqual(["A1", "A2", "A3"]);
    expect(ids(queueOrder(queue, putOffAsks(), t0))).toEqual(["A1", "A2", "A3"]);
  });

  it("leaves a put-off ask out of the deck for an hour, then brings it back in its place", () => {
    putOff(queue[0], t0);
    expect(ids(deckCards(queue, putOffAsks(), t0 + 1))).toEqual(["A2", "A3"]);
    expect(putOffCount(queue, putOffAsks(), t0 + 1)).toBe(1);
    expect(nextReturn(putOffAsks(), t0 + 1)).toBe(t0 + HOUR);
    expect(ids(deckCards(queue, putOffAsks(), t0 + HOUR - 1))).toEqual(["A2", "A3"]);
    expect(ids(deckCards(queue, putOffAsks(), t0 + HOUR))).toEqual(["A1", "A2", "A3"]);
    expect(putOffCount(queue, putOffAsks(), t0 + HOUR)).toBe(0);
    expect(nextReturn(putOffAsks(), t0 + HOUR)).toBeUndefined();
  });

  it("empties the deck when every card is put off", () => {
    for (const item of queue) putOff(item, t0);
    expect(deckCards(queue, putOffAsks(), t0 + 1)).toEqual([]);
    expect(putOffCount(queue, putOffAsks(), t0 + 1)).toBe(3);
  });

  it("keeps put-off asks in the list, at the back in the order they were put off, for the hour", () => {
    putOff(queue[1], t0);
    putOff(queue[0], t0 + 5);
    expect(ids(queueOrder(queue, putOffAsks(), t0 + 10))).toEqual(["A3", "A2", "A1"]);
    expect(ids(queueOrder(queue, putOffAsks(), t0 + HOUR + 1))).toEqual(["A2", "A3", "A1"]);
    expect(ids(queueOrder(queue, putOffAsks(), t0 + HOUR + 5))).toEqual(["A1", "A2", "A3"]);
  });

  it("undoes a Later by putting the put-off asks back", () => {
    putOff(queue[1], t0);
    const before = putOffAsks();
    putOff(queue[0], t0 + 1);
    expect(ids(deckCards(queue, putOffAsks(), t0 + 2))).toEqual(["A3"]);
    restoreLater(before);
    expect(ids(deckCards(queue, putOffAsks(), t0 + 2))).toEqual(["A1", "A3"]);
  });

  it("leaves out answered asks until the refetch moves them out", () => {
    const answered = new Set([askKey(queue[1])]);
    expect(ids(deckCards(queue, putOffAsks(), t0, answered))).toEqual(["A1", "A3"]);
    expect(ids(queueOrder(queue, putOffAsks(), t0, answered))).toEqual(["A1", "A3"]);
  });

  it("tells same-numbered asks in different workspaces apart", () => {
    const other = ask("A1", { workspaceId: "other" });
    putOff(other, t0);
    expect(deckCards([other, queue[0]], putOffAsks(), t0 + 1).map(askKey)).toEqual(["workspace/A1"]);
  });

  it("swipes right to the recommended button, never to a link or a closed ask", () => {
    const merge = action("merge", { kind: "send", recommended: true });
    expect(swipeAction(ask("A1", { actions: [action("a"), merge] }))).toBe(merge);
    expect(swipeAction(ask("A1", { actions: [action("a"), action("b")] }))).toBeUndefined();
    expect(swipeAction(ask("A1", { actions: [action("docs", { kind: "open", url: "https://x.dev", recommended: true })] }))).toBeUndefined();
    expect(swipeAction(ask("A1", { status: "in_progress", actions: [merge] }))).toBeUndefined();
  });

  it("counts a release as a swipe when far or fast enough", () => {
    expect(releasedSwipe(-130, 0, 400, true)).toBe("left");
    expect(releasedSwipe(130, 0, 400, true)).toBe("right");
    expect(releasedSwipe(60, 0, 400, true)).toBeUndefined();
    expect(releasedSwipe(40, 1.2, 400, true)).toBe("right");
    expect(releasedSwipe(10, 2, 400, true)).toBeUndefined();
    // Nothing to press: a right swipe springs back, a left one still puts the ask off.
    expect(releasedSwipe(200, 0, 400, false)).toBeUndefined();
    expect(releasedSwipe(-200, 0, 400, false)).toBe("left");
  });

  it("keeps the ask you're talking to first while it's in progress, until it closes", () => {
    const talking = ask("A3", { status: "in_progress" });
    expect(ids(withHeld([queue[0], queue[1]], [...queue.slice(0, 2), talking], askKey(talking)))).toEqual(["A3", "A1", "A2"]);
    expect(ids(withHeld([queue[0], queue[1]], [...queue.slice(0, 2), ask("A3", { status: "done" })], askKey(talking)))).toEqual(["A1", "A2"]);
    expect(ids(withHeld(queue, queue, askKey(queue[2])))).toEqual(["A3", "A1", "A2"]);
    expect(ids(withHeld(queue, queue, null))).toEqual(["A1", "A2", "A3"]);
  });

  it("reads a card again when its words or buttons change, not when only its status does", () => {
    const before = ask("A1", { body: "x", actions: [action("a")] });
    expect(readKey({ ...before, status: "in_progress" } as Ask)).toBe(readKey(before));
    expect(readKey({ ...before, body: "y" })).not.toBe(readKey(before));
    expect(readKey({ ...before, actions: [action("b")] })).not.toBe(readKey(before));
  });
});
