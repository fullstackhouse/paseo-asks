import { beforeEach, describe, expect, it } from "vitest";
import {
  askKey,
  deckOrder,
  laterKeys,
  putOff,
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

  it("keeps the queue's order until something is put off", () => {
    expect(ids(deckOrder(queue, laterKeys()))).toEqual(["A1", "A2", "A3"]);
  });

  it("moves put-off asks to the back, in the order they were put off", () => {
    putOff(queue[0]);
    putOff(queue[1]);
    expect(ids(deckOrder(queue, laterKeys()))).toEqual(["A3", "A1", "A2"]);
    // Putting off the front card again, once every card was put off, cycles the deck like flashcards.
    putOff(queue[2]);
    putOff(queue[0]);
    expect(ids(deckOrder(queue, laterKeys()))).toEqual(["A2", "A3", "A1"]);
  });

  it("undoes a Later by putting the order back", () => {
    putOff(queue[1]);
    const before = laterKeys();
    putOff(queue[0]);
    expect(ids(deckOrder(queue, laterKeys()))).toEqual(["A3", "A2", "A1"]);
    restoreLater(before);
    expect(ids(deckOrder(queue, laterKeys()))).toEqual(["A1", "A3", "A2"]);
  });

  it("brings a new ask in front of put-off ones", () => {
    putOff(queue[0]);
    expect(ids(deckOrder([...queue, ask("A4")], laterKeys()))).toEqual(["A2", "A3", "A4", "A1"]);
  });

  it("leaves out answered asks until the refetch moves them out", () => {
    expect(ids(deckOrder(queue, laterKeys(), new Set([askKey(queue[1])])))).toEqual(["A1", "A3"]);
  });

  it("tells same-numbered asks in different workspaces apart", () => {
    const other = ask("A1", { workspaceId: "other" });
    putOff(other);
    expect(deckOrder([other, queue[0]], laterKeys()).map(askKey)).toEqual(["workspace/A1", "other/A1"]);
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
