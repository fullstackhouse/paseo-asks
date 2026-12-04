import { beforeEach, describe, expect, it } from "vitest";
import {
  askKey,
  deckCards,
  keepCurrent,
  markPutOff,
  putOffCount,
  queueOrder,
  readKey,
  releasedSwipe,
  resetPutOff,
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
  beforeEach(() => resetPutOff());

  const queue = [ask("A1"), ask("A2"), ask("A3")];
  const ids = (asks: Ask[]) => asks.map((item) => item.id);

  const put = (item: Ask, at: string) => ({ ...item, putOffAt: at });

  it("keeps the queue's order until something is put off", () => {
    expect(ids(deckCards(queue))).toEqual(["A1", "A2", "A3"]);
    expect(ids(queueOrder(queue))).toEqual(["A1", "A2", "A3"]);
  });

  it("leaves put-off asks out of the deck for good, here or from another device", () => {
    markPutOff(queue[0], true);
    const fromElsewhere = put(queue[1], "2026-12-01T00:00:00Z");
    const asks = [queue[0], fromElsewhere, queue[2]];
    expect(ids(deckCards(asks))).toEqual(["A3"]);
    expect(putOffCount(asks)).toBe(2);
  });

  it("keeps put-off asks in the list, at the back in the order they were put off; one put off here is last", () => {
    markPutOff(queue[0], true);
    const asks = [queue[0], put(queue[1], "2026-12-02T00:00:00Z"), put(queue[2], "2026-12-01T00:00:00Z"), ask("A4")];
    expect(ids(queueOrder(asks))).toEqual(["A4", "A3", "A2", "A1"]);
  });

  it("brings a card back on Undo before the server shows it", () => {
    const shown = put(queue[0], "2026-12-01T00:00:00Z");
    markPutOff(shown, false);
    expect(ids(deckCards([shown, queue[1]]))).toEqual(["A1", "A2"]);
  });

  it("leaves out answered asks until the refetch moves them out", () => {
    const answered = new Set([askKey(queue[1])]);
    expect(ids(deckCards(queue, answered))).toEqual(["A1", "A3"]);
    expect(ids(queueOrder(queue, answered))).toEqual(["A1", "A3"]);
  });

  it("tells same-numbered asks in different workspaces apart", () => {
    const other = ask("A1", { workspaceId: "other" });
    markPutOff(other, true);
    expect(deckCards([other, queue[0]]).map(askKey)).toEqual(["workspace/A1"]);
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

  it("keeps the card you're reading on top when an older ask arrives", () => {
    const older = ask("A0", { createdAt: "2026-11-08T00:00:00Z" });
    expect(ids(keepCurrent([older, ...queue], askKey(queue[0])))).toEqual(["A1", "A0", "A2", "A3"]);
    expect(ids(keepCurrent(queue, askKey(queue[1])))).toEqual(["A2", "A1", "A3"]);
    // Gone from the deck: the queue's order again.
    expect(ids(keepCurrent([older, queue[1]], askKey(queue[0])))).toEqual(["A0", "A2"]);
    expect(ids(keepCurrent(queue, null))).toEqual(["A1", "A2", "A3"]);
  });

  it("reads a card again when its words or buttons change, not when only its status does", () => {
    const before = ask("A1", { body: "x", actions: [action("a")] });
    expect(readKey({ ...before, status: "in_progress" } as Ask)).toBe(readKey(before));
    expect(readKey({ ...before, body: "y" })).not.toBe(readKey(before));
    expect(readKey({ ...before, actions: [action("b")] })).not.toBe(readKey(before));
  });
});
