import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { isWorking, Outbox, type AgentState, type Courier } from "../server/outbox";
import { attentionForOpenAsks } from "../server/schedule-attention";
import { AsksService, BACKGROUND_SKIP, TOOLS } from "../server/service";
import { AskStore } from "../server/store";
import { AskSchema, actOnAsk, showsIn } from "../shared/asks";
import { addImages, MAX_IMAGE_BYTES, skippedText, type AskImage } from "../shared/images";

class FakeCourier implements Courier {
  states = new Map<string, AgentState>();
  sent: { agentId: string; text: string; messageId: string; images?: AskImage[] }[] = [];
  failNext = false;
  failAlways = false;
  async state(agentId: string) {
    return this.states.get(agentId) ?? "idle";
  }
  async send(agentId: string, text: string, messageId: string, _automated: boolean, images: AskImage[] = []) {
    if (this.failNext || this.failAlways) {
      this.failNext = false;
      throw new Error("daemon said no");
    }
    this.sent.push({ agentId, text, messageId, ...(images.length ? { images } : {}) });
  }
}

const WS = "wks_1";
const AGENT = "agent-1";

describe("asks", () => {
  let dir: string;
  let store: AskStore;
  let courier: FakeCourier;
  let outbox: Outbox;
  let service: AsksService;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "asks-"));
    store = new AskStore(dir);
    courier = new FakeCourier();
    outbox = new Outbox(dir, courier, async (deliveries, reason) => {
      for (const delivery of deliveries)
        if (delivery.askId)
          await store.update(
            delivery.workspaceId,
            delivery.askId,
            reason === "gone" ? { orphaned: true } : { status: "open" },
          );
    });
    service = new AsksService(store, outbox, async (agentId) => (agentId === AGENT ? WS : null));
  });

  const decision = {
    kind: "decision",
    title: "Squash-only merges?",
    actions: [
      { label: "a: leave as is", kind: "resolve" },
      { label: "b: squash-only", kind: "resolve", recommended: true },
    ],
  };

  it("refuses a pr, follow-up or action ask with no button, and takes a Keep", async () => {
    for (const kind of ["pr", "followup", "action"]) {
      const result = await service.callTool(AGENT, "ask_create", { kind, title: "Next move" });
      expect(result.isError).toBe(true);
      expect(result.text).toContain(`A ${kind} ask needs at least one button`);
    }
    expect(store.list(WS)).toHaveLength(0);
    const keep = await service.callTool(AGENT, "ask_create", { kind: "pr", title: "FYI", actions: [{ kind: "resolve", label: "Keep" }] });
    expect(keep.text).toMatch(/^A1 \[open\] pr/);
    // A review has its own reply box, and an update that leaves the buttons alone passes.
    expect((await service.callTool(AGENT, "ask_create", { kind: "review", title: "Look at X" })).isError).toBeUndefined();
    expect((await service.callTool(AGENT, "ask_update", { id: "A1", body: "more" })).isError).toBeUndefined();
    const cleared = await service.callTool(AGENT, "ask_update", { id: "A1", actions: [] });
    expect(cleared.isError).toBe(true);
  });

  it("numbers asks per workspace and persists them", async () => {
    const first = await service.callTool(AGENT, "ask_create", decision);
    const second = await service.callTool(AGENT, "ask_create", {
      kind: "followup", actions: [{ kind: "resolve", label: "Keep" }],
      title: "File issue for retention switch",
    });
    expect(first.text).toMatch(/^A1 \[open\] decision/);
    expect(second.text).toMatch(/^A2 /);
    expect(new AskStore(dir).list(WS).map((ask) => ask.id)).toEqual(["A1", "A2"]);
  });

  it("tells change listeners about each write, after it lands, until they stop listening", async () => {
    const seen: string[][] = [];
    const stop = store.onChange((workspaceId) => seen.push([workspaceId, ...store.list(workspaceId).map((ask) => ask.status)]));
    await service.callTool(AGENT, "ask_create", decision);
    await service.callTool(AGENT, "ask_update", { id: "A1", status: "in_progress" });
    stop();
    await service.callTool(AGENT, "ask_resolve", { id: "A1" });
    expect(seen).toEqual([
      [WS, "open"],
      [WS, "in_progress"],
    ]);
  });

  it("rejects a bundled ask on create and update, saving nothing", async () => {
    const bundled = await service.callTool(AGENT, "ask_create", {
      kind: "review",
      title: "Answer the 6 open questions",
      actions: [{ label: "Approve as proposed", kind: "send", prompt: "Approve as proposed" }],
    });
    expect(bundled.isError).toBe(true);
    expect(bundled.text).toMatch(/one ask per question/);
    expect(store.list(WS)).toEqual([]);

    await service.callTool(AGENT, "ask_create", decision);
    const relabelled = await service.callTool(AGENT, "ask_update", {
      id: "A1",
      actions: [{ label: "Accept all recommendations", kind: "resolve" }],
    });
    expect(relabelled.isError).toBe(true);
    expect(store.get(WS, "A1")?.actions.map((action) => action.label)).toEqual(["a: leave as is", "b: squash-only"]);
  });

  it("preserves Markdown source through creation, persistence and the response schema", async () => {
    const body =
      "# Plan\n\n```mermaid\nflowchart LR\nA --> B\n```\n\n[Guide][guide]\n\n[guide]: https://example.com";
    await service.callTool(AGENT, "ask_create", { ...decision, body });
    const [ask] = new AskStore(dir).list(WS);
    expect(AskSchema.parse(ask).body).toBe(body);
  });

  it("records nothing for an agent in a background workspace, and tells it so", async () => {
    let background = true;
    const scoped = new AsksService(store, outbox, async () => WS, async () => background);
    expect(await scoped.callTool(AGENT, "ask_create", decision)).toEqual({ text: BACKGROUND_SKIP });
    expect(store.list(WS)).toEqual([]);
    // The human opened the run's chat, so it isn't background any more.
    background = false;
    expect((await scoped.callTool(AGENT, "ask_create", decision)).text).toMatch(/^A1 /);
  });

  it("keeps a background child's asks for its parent's panel, numbered apart from the parent's own", async () => {
    const LEAD = "lead-1";
    const LEAD_WS = "wks_lead";
    const CHILD_WS = "wks_child";
    const lead = new AsksService(store, outbox, async () => LEAD_WS);
    await lead.callTool(LEAD, "ask_create", decision);
    await lead.callTool(LEAD, "ask_create", { ...decision, title: "Second?" });
    const child = new AsksService(
      store,
      outbox,
      async () => CHILD_WS,
      async () => true,
      undefined,
      null,
      async (agentId, workspaceId) => (agentId === AGENT && workspaceId === CHILD_WS ? LEAD_WS : null),
    );

    const created = await child.callTool(AGENT, "ask_create", { ...decision, title: "Frozen modules?" });

    expect(created.text).toMatch(/^A3 /);
    const [ask] = store.list(CHILD_WS);
    expect(ask).toMatchObject({ id: "A3", workspaceId: CHILD_WS, parentWorkspaceId: LEAD_WS, ownerAgentId: AGENT });
    expect(showsIn(ask!, LEAD_WS)).toBe(true);
    // The lead's next ask doesn't reuse the child's id, and its list shows the child's ask so it isn't filed twice.
    expect((await lead.callTool(LEAD, "ask_create", { ...decision, title: "Third?" })).text).toMatch(/^A4 /);
    expect((await lead.callTool(LEAD, "ask_list", {})).text).toContain("Frozen modules?");
    // The child still updates its own ask from the background workspace.
    expect((await child.callTool(AGENT, "ask_update", { id: "A3", status: "dropped" })).isError).toBeFalsy();
    expect(store.get(CHILD_WS, "A3")?.status).toBe("dropped");
  });

  it("brings a hidden workspace into the sidebar for a new ask where it may, so a scheduled run ending with it open is kept", async () => {
    let background = true;
    const shown: string[] = [];
    const run = new AsksService(
      store,
      outbox,
      async () => WS,
      async () => background,
      undefined,
      null,
      async () => null,
      async (_agentId, workspaceId) => {
        shown.push(workspaceId);
        background = false;
        return true;
      },
      async () => true,
    );

    // Agents list before creating: a "skipped" here read as "asks are off", and the run never raised its ask.
    expect(await run.callTool(AGENT, "ask_list", {})).toEqual({ text: "No asks." });
    expect(shown).toEqual([]);
    expect((await run.callTool(AGENT, "ask_create", decision)).text).toMatch(/^A1 /);
    expect(shown).toEqual([WS]);
    expect(attentionForOpenAsks(store.list(WS), AGENT)).toEqual({ reason: "plugin", message: "1 open ask: Squash-only merges?" });
  });

  it("skips a new ask whose hidden workspace may not be shown", async () => {
    const run = new AsksService(store, outbox, async () => WS, async () => true, undefined, null, async () => null, async () => false);
    expect(await run.callTool(AGENT, "ask_create", decision)).toEqual({ text: BACKGROUND_SKIP });
    expect(store.list(WS)).toEqual([]);
  });

  it("still skips a background agent with no visible parent", async () => {
    const orphan = new AsksService(store, outbox, async () => WS, async () => true, undefined, null, async () => null);
    expect(await orphan.callTool(AGENT, "ask_create", decision)).toEqual({ text: BACKGROUND_SKIP });
  });

  it("never answers a hidden run it may bring out with the skip, whichever tool it calls", async () => {
    const run = new AsksService(store, outbox, async () => WS, async () => true, undefined, null, async () => null, async () => true, async () => true);
    const calls: [string, unknown][] = [
      ["ask_list", {}],
      ["ask_update", { id: "A9", status: "done" }],
      ["ask_resolve", { id: "A9" }],
      ["ask_create", decision],
    ];
    expect(calls.map(([name]) => name).sort()).toEqual(TOOLS.map((tool) => tool.name).sort());
    for (const [name, args] of calls) expect((await run.callTool(AGENT, name, args)).text, name).not.toBe(BACKGROUND_SKIP);
  });

  it("still skips every tool for a hidden agent it may not bring out", async () => {
    const helper = new AsksService(store, outbox, async () => WS, async () => true, undefined, null, async () => null, async () => false, async () => false);
    expect(await helper.callTool(AGENT, "ask_list", {})).toEqual({ text: BACKGROUND_SKIP });
    expect(await helper.callTool(AGENT, "ask_resolve", { id: "A1" })).toEqual({ text: BACKGROUND_SKIP });
  });

  it("rejects a decision without two options, and a call with no agent id", async () => {
    const bad = await service.callTool(AGENT, "ask_create", { kind: "decision", title: "x" });
    expect(bad.isError).toBe(true);
    expect((await service.callTool(null, "ask_create", decision)).isError).toBe(true);
  });

  it("delivers a human's choice to the owning agent once, and only after its turn ends", async () => {
    await service.callTool(AGENT, "ask_create", decision);
    courier.states.set(AGENT, "running");
    const { ask, notified } = await service.act({
      workspaceId: WS,
      id: "A1",
      verb: "action",
      actionId: "a2",
      note: "and update AGENTS.md",
    });
    await outbox.flush();
    expect(ask.status).toBe("done");
    expect(ask.outcome).toMatchObject({ label: "b: squash-only", by: "human" });
    expect(notified).toBe(true);
    expect(courier.sent).toEqual([]);

    courier.states.set(AGENT, "idle");
    await outbox.flush(AGENT);
    await outbox.flush(AGENT);
    expect(courier.sent).toHaveLength(1);
    expect(courier.sent[0]!.text).toBe(
      '[asks] A1 (Squash-only merges?) resolved: b: squash-only. Note from the human: "and update AGENTS.md"',
    );
  });

  it("records the send action the human chose, so the in-progress card can show it", async () => {
    await service.callTool(AGENT, "ask_create", {
      kind: "pr",
      title: "Ship the export fix",
      actions: [{ label: "Merge (squash)", kind: "send", prompt: "Merge PR #30 with squash" }],
    });
    const { ask } = await service.act({ workspaceId: WS, id: "A1", verb: "action", actionId: "a1", note: "after lunch" });
    expect(ask.status).toBe("in_progress");
    expect(ask.outcome).toMatchObject({ actionId: "a1", label: "Merge (squash)", note: "after lunch", by: "human" });
  });

  it("steers a human's choice into a running turn when the provider can take it", async () => {
    await service.callTool(AGENT, "ask_create", decision);
    courier.states.set(AGENT, "steerable");
    await service.act({ workspaceId: WS, id: "A1", verb: "action", actionId: "a1" });
    await outbox.flush();
    expect(courier.sent).toHaveLength(1);
    expect(outbox.pending(AGENT)).toEqual([]);
  });

  it("keeps an in-progress ask open while its agent works a steerable turn", async () => {
    await service.callTool(AGENT, "ask_create", { kind: "followup", actions: [{ kind: "resolve", label: "Keep" }], title: "Retention switch" });
    await service.callTool(AGENT, "ask_update", { id: "A1", status: "in_progress" });
    courier.states.set(AGENT, "steerable");
    const later = new Date(Date.now() + 7 * 24 * 3600 * 1000);
    const reopened = await service.reopenStale(async (id) => isWorking(await courier.state(id)), later);
    expect(reopened.map((ask) => ask.id)).toEqual([]);
  });

  it("batches several answers into one message", async () => {
    await service.callTool(AGENT, "ask_create", decision);
    await service.callTool(AGENT, "ask_create", { kind: "followup", actions: [{ kind: "resolve", label: "Keep" }], title: "Retention switch" });
    courier.states.set(AGENT, "running");
    await service.act({ workspaceId: WS, id: "A1", verb: "action", actionId: "a1" });
    await service.act({ workspaceId: WS, id: "A2", verb: "drop" });
    courier.states.set(AGENT, "idle");
    await outbox.flush();
    expect(courier.sent).toHaveLength(1);
    expect(courier.sent[0]!.text.split("\n")).toHaveLength(2);
  });

  it("a send action puts the ask in progress until the agent resolves it", async () => {
    await service.callTool(AGENT, "ask_create", {
      kind: "pr",
      title: "PR #30 ready",
      actions: [{ label: "Merge", kind: "send", prompt: "Merge PR #30 with squash" }],
    });
    const { ask } = await service.act({
      workspaceId: WS,
      id: "A1",
      verb: "action",
      actionId: "a1",
    });
    await outbox.flush();
    expect(ask.status).toBe("in_progress");
    expect(courier.sent[0]!.text).toContain("Merge PR #30 with squash");
    expect(courier.sent[0]!.text).toContain("call ask_resolve for A1");

    await service.callTool(AGENT, "ask_resolve", { id: "A1", note: "merged" });
    expect(store.get(WS, "A1")).toMatchObject({
      status: "done",
      outcome: { by: "agent", note: "merged" },
    });
    expect(courier.sent).toHaveLength(1);
  });

  it("tells the agent to keep a watched PR ask open while the PR still waits on the human", async () => {
    await service.callTool(AGENT, "ask_create", {
      kind: "pr",
      title: "Request review on PR #30",
      links: [{ label: "PR #30", url: "https://github.com/example/shop/pull/30" }],
      subscribe: true,
      actions: [
        {
          label: "Request review from alice",
          kind: "send",
          prompt: "Request review on PR #30 from alice",
        },
      ],
    });
    await service.callTool(AGENT, "ask_create", {
      kind: "pr",
      title: "PR #31 ready",
      links: [{ label: "PR #31", url: "https://github.com/example/shop/pull/31" }],
      actions: [{ label: "Merge", kind: "send", prompt: "Merge PR #31 with squash" }],
    });
    await service.act({ workspaceId: WS, id: "A1", verb: "action", actionId: "a1" });
    await service.act({ workspaceId: WS, id: "A2", verb: "action", actionId: "a1" });
    await outbox.flush();

    const [watched, unwatched] = courier.sent.map((message) => message.text);
    expect(watched).toContain("keep the ask in progress instead of resolving it");
    expect(unwatched).not.toContain("keep the ask in progress");
  });

  it("an update that leaves out the body keeps it", async () => {
    await service.callTool(AGENT, "ask_create", { ...decision, body: "Pick one." });
    await service.callTool(AGENT, "ask_update", { id: "A1", status: "in_progress" });
    await service.callTool(AGENT, "ask_update", { id: "A1", actions: [{ label: "Merge", kind: "send" }] });
    await service.callTool(AGENT, "ask_resolve", { id: "A1", note: "Done" });
    expect(store.get(WS, "A1")!.body).toBe("Pick one.");
  });

  it("new options on an in-progress ask hand it back to the human", async () => {
    await service.callTool(AGENT, "ask_create", {
      kind: "pr",
      title: "PR #30 ready",
      actions: [{ label: "Merge", kind: "send", prompt: "Merge PR #30 with squash" }],
    });
    await service.act({ workspaceId: WS, id: "A1", verb: "action", actionId: "a1" });
    await service.callTool(AGENT, "ask_update", { id: "A1", body: "Working on it" });
    expect(store.get(WS, "A1")!.status).toBe("in_progress");

    await service.callTool(AGENT, "ask_update", {
      id: "A1",
      actions: [{ label: "I merged it", kind: "resolve" }],
    });
    expect(store.get(WS, "A1")!.status).toBe("open");

    await service.callTool(AGENT, "ask_update", {
      id: "A1",
      actions: [{ label: "Retry", kind: "send" }],
      status: "in_progress",
    });
    // Buttons on an in-progress ask can't be clicked, so an explicit in_progress doesn't hide them.
    expect(store.get(WS, "A1")!.status).toBe("open");
  });

  it("new options don't reopen an ask whose click the agent hasn't received yet", async () => {
    await service.callTool(AGENT, "ask_create", {
      kind: "followup",
      title: "Hide nav entries",
      actions: [{ label: "Do it", kind: "send", prompt: "After #877 merges, open the PR" }],
    });
    courier.states.set(AGENT, "running");
    await service.act({ workspaceId: WS, id: "A1", verb: "action", actionId: "a1" });
    // Mid-turn, unaware of the click, the agent rewords the action.
    await service.callTool(AGENT, "ask_update", {
      id: "A1",
      actions: [{ label: "Do it", kind: "send", prompt: "Open the PR" }],
    });
    expect(store.get(WS, "A1")!.status).toBe("in_progress");
    expect(store.get(WS, "A1")!.actions[0]!.prompt).toBe("Open the PR");

    courier.states.set(AGENT, "idle");
    await outbox.flush();
    expect(courier.sent).toHaveLength(1);
  });

  it("moves an open ask to in progress on a reply, and back to open on new options", async () => {
    await service.callTool(AGENT, "ask_create", decision);
    await service.act({ workspaceId: WS, id: "A1", verb: "reply", note: "Why not both?" });
    expect(store.get(WS, "A1")).toMatchObject({ status: "in_progress", outcome: { note: "Why not both?", by: "human" } });
    await outbox.flush();
    expect(courier.sent).toHaveLength(1);

    await service.callTool(AGENT, "ask_update", {
      id: "A1",
      actions: [{ label: "Both", kind: "resolve" }, { label: "Squash only", kind: "resolve" }],
    });
    expect(store.get(WS, "A1")!.status).toBe("open");
  });

  it("leaves the status of an ask nobody waits on when the human replies", async () => {
    await service.callTool(AGENT, "ask_create", decision);
    await service.callTool(AGENT, "ask_update", { id: "A1", status: "done" });
    await service.act({ workspaceId: WS, id: "A1", verb: "reply", note: "One more thing" });
    expect(store.get(WS, "A1")!.status).toBe("done");
  });

  describe("images", () => {
    const png = (data: string): AskImage => ({ data, mimeType: "image/png" });
    const kept = () => JSON.parse(readFileSync(join(dir, "outbox.json"), "utf8")) as { images?: AskImage[] }[];

    it("ride with the batch to the owner, all of them, and leave the outbox once sent", async () => {
      await service.callTool(AGENT, "ask_create", decision);
      await service.callTool(AGENT, "ask_create", { kind: "question", title: "Which logo?" });
      courier.states.set(AGENT, "running");
      await service.act({ workspaceId: WS, id: "A1", verb: "reply", note: "like this", images: [png("aaaa")] });
      await service.act({ workspaceId: WS, id: "A2", verb: "reply", images: [png("bbbb"), png("cccc")] });
      expect(kept().flatMap((entry) => entry.images ?? [])).toHaveLength(3);
      courier.states.set(AGENT, "idle");
      await outbox.flush();
      expect(courier.sent).toHaveLength(1);
      expect(courier.sent[0]!.images).toEqual([png("aaaa"), png("bbbb"), png("cccc")]);
      expect(courier.sent[0]!.text).toContain('[asks] A1 (Squash-only merges?) reply from the human: "like this".');
      expect(courier.sent[0]!.text).toContain("[asks] A2 (Which logo?) reply from the human: 2 images, attached.");
      expect(kept().some((entry) => "images" in entry)).toBe(false);
    });

    it("leave the outbox when the agent is gone", async () => {
      await service.callTool(AGENT, "ask_create", decision);
      courier.states.set(AGENT, "gone");
      await service.act({ workspaceId: WS, id: "A1", verb: "done", images: [png("aaaa")] });
      await outbox.flush();
      expect(kept().some((entry) => "images" in entry)).toBe(false);
    });

    it("are dropped with a pending answer that is undone", async () => {
      await service.callTool(AGENT, "ask_create", decision);
      courier.states.set(AGENT, "running");
      await service.act({ workspaceId: WS, id: "A1", verb: "reply", images: [png("aaaa")] });
      await service.act({ workspaceId: WS, id: "A1", verb: "undo" });
      expect(kept()).toEqual([]);
    });

    it("make a reply on their own, but a reply needs text or one", async () => {
      await service.callTool(AGENT, "ask_create", decision);
      await expect(service.act({ workspaceId: WS, id: "A1", verb: "reply" })).rejects.toThrow("A reply needs text or an image");
      await service.act({ workspaceId: WS, id: "A1", verb: "reply", images: [png("aaaa")] });
      expect(store.get(WS, "A1")!.undo?.what).toBe("sent 1 image");
    });

    it("are capped at five per answer", () => {
      const input = { workspaceId: WS, id: "A1", verb: "reply" as const };
      expect(actOnAsk.input.safeParse({ ...input, images: Array(5).fill(png("aaaa")) }).success).toBe(true);
      expect(actOnAsk.input.safeParse({ ...input, images: Array(6).fill(png("aaaa")) }).success).toBe(false);
      expect(actOnAsk.input.safeParse({ ...input, images: [{ data: "aaaa" }] }).success).toBe(false);
    });

    it("are added up to five, skipping any over 5 MB decoded, and say what they left out", () => {
      const big = png("A".repeat(Math.ceil((MAX_IMAGE_BYTES + 3) / 3) * 4));
      const added = addImages(Array(3).fill(png("aaaa")), [big, png("bbbb"), png("cccc"), png("dddd")]);
      expect(added.images).toHaveLength(5);
      expect(added.images.slice(3)).toEqual([png("bbbb"), png("cccc")]);
      expect(skippedText(added)).toBe("Left out 2 images: 1 over 5 MB, 1 past the limit of 5.");
      expect(skippedText(addImages([], [png("aaaa")]))).toBeUndefined();
      // Exactly 5 MB decoded still fits.
      const atLimit = png(`${"A".repeat(Math.ceil(MAX_IMAGE_BYTES / 3) * 4 - 1)}=`);
      expect(addImages([], [atLimit]).images).toHaveLength(1);
    });
  });

  it("survives a restart with messages still pending", async () => {
    await service.callTool(AGENT, "ask_create", decision);
    courier.states.set(AGENT, "running");
    await service.act({ workspaceId: WS, id: "A1", verb: "done" });
    const revived = new Outbox(dir, courier);
    courier.states.set(AGENT, "idle");
    await revived.flush();
    expect(courier.sent).toHaveLength(1);
  });

  it("retries a failed send", async () => {
    await service.callTool(AGENT, "ask_create", decision);
    courier.failNext = true;
    await service.act({ workspaceId: WS, id: "A1", verb: "done" }); // its own flush fails
    await outbox.flush();
    expect(courier.sent).toHaveLength(1);
    expect(outbox.pending()).toHaveLength(0);
  });

  it("hands a click back to the human when it can't be delivered", async () => {
    await service.callTool(AGENT, "ask_create", {
      kind: "pr",
      title: "Merge PR #30?",
      actions: [{ label: "Merge", kind: "send", prompt: "Merge PR #30 with squash" }],
    });
    courier.failAlways = true;
    await service.act({ workspaceId: WS, id: "A1", verb: "action", actionId: "a1" });
    expect(store.get(WS, "A1")?.status).toBe("in_progress");
    for (let attempt = 0; attempt < 5; attempt++) await outbox.flush();
    expect(outbox.pending()).toHaveLength(0);
    // Back to open, so the human sees the buttons again instead of an ask nobody works on.
    expect(store.get(WS, "A1")?.status).toBe("open");
    expect(store.get(WS, "A1")?.orphaned).toBeFalsy();
  });

  it("orphans an open ask whose agent is gone, and stops notifying", async () => {
    await service.callTool(AGENT, "ask_create", { kind: "question", title: "Which region?" });
    courier.states.set(AGENT, "gone");
    await service.act({ workspaceId: WS, id: "A1", verb: "reply", note: "eu-central" });
    await outbox.flush();
    expect(store.get(WS, "A1")?.orphaned).toBe(true);
    expect((await service.act({ workspaceId: WS, id: "A1", verb: "done" })).notified).toBe(false);
  });

  it("lists active asks (open and in progress) by default, labelled by status", async () => {
    await service.callTool(AGENT, "ask_create", decision);
    await service.callTool(AGENT, "ask_create", { kind: "question", title: "Other" });
    await service.callTool(AGENT, "ask_create", { kind: "followup", actions: [{ kind: "resolve", label: "Keep" }], title: "Later" });
    await service.callTool(AGENT, "ask_update", { id: "A2", status: "dropped" });
    await service.callTool(AGENT, "ask_update", { id: "A3", status: "in_progress" });
    const active = ["A1 [open] decision: Squash-only merges?", "A3 [in_progress] followup: Later"];
    expect((await service.callTool(AGENT, "ask_list", {})).text.split("\n")).toEqual(active);
    expect((await service.callTool(AGENT, "ask_list", { status: "active" })).text.split("\n")).toEqual(active);
    expect(
      (await service.callTool(AGENT, "ask_list", { status: "all" })).text.split("\n"),
    ).toHaveLength(3);
  });
  describe("waitingOn", () => {
    const followup = { kind: "followup", actions: [{ kind: "resolve", label: "Keep" }], title: "Release with the cache fix" };

    it("records what an ask in progress waits on, keeps it across updates, and stamps when it was taken", async () => {
      await service.callTool(AGENT, "ask_create", followup);
      const taken = await service.callTool(AGENT, "ask_update", { id: "A1", status: "in_progress", waitingOn: "next release" });
      // The tool result is parsed by chat cards and hashed by the e2e cassettes: waitingOn stays out of it.
      expect(taken.text.split("\n")[0]).toBe("A1 [in_progress] followup: Release with the cache fix");
      expect(taken.text).not.toContain("next release");
      const ask = store.get(WS, "A1")!;
      expect(ask).toMatchObject({ status: "in_progress", waitingOn: "next release" });
      expect(ask.takenAt).toBe(ask.updatedAt);
      await service.callTool(AGENT, "ask_update", { id: "A1", body: "Cut 4.12" });
      expect(store.get(WS, "A1")).toMatchObject({ waitingOn: "next release", takenAt: ask.takenAt });
      await service.callTool(AGENT, "ask_update", { id: "A1", waitingOn: "  " });
      expect(store.get(WS, "A1")!.waitingOn).toBeUndefined();
    });

    it("clears it whenever the ask leaves in progress", async () => {
      const leave = async (how: () => Promise<unknown>) => {
        await service.callTool(AGENT, "ask_update", { id: "A1", status: "in_progress", waitingOn: "CI on #12" });
        await how();
        const ask = store.get(WS, "A1")!;
        expect(ask.status).not.toBe("in_progress");
        expect(ask.waitingOn).toBeUndefined();
        expect(ask.takenAt).toBeUndefined();
      };
      await service.callTool(AGENT, "ask_create", followup);
      await leave(() => service.callTool(AGENT, "ask_update", { id: "A1", actions: [{ label: "Cut it", kind: "send" }] }));
      await leave(() => service.act({ workspaceId: WS, id: "A1", verb: "reopen" }));
      await leave(() => service.releaseOwner(AGENT));
      await leave(() => service.callTool(AGENT, "ask_resolve", { id: "A1" }));
    });

    it("drops a waitingOn given to an ask that is not in progress", async () => {
      await service.callTool(AGENT, "ask_create", followup);
      await service.callTool(AGENT, "ask_update", { id: "A1", waitingOn: "next release" });
      expect(store.get(WS, "A1")!.waitingOn).toBeUndefined();
    });
  });

  describe("taking an ask back and reminding its agent", () => {
    const merge = {
      kind: "pr",
      title: "PR #30 ready",
      actions: [{ label: "Merge", kind: "send", prompt: "Merge PR #30 with squash" }],
    };
    const inProgress = async () => {
      await service.callTool(AGENT, "ask_create", merge);
      await service.act({ workspaceId: WS, id: "A1", verb: "action", actionId: "a1" });
      await outbox.flush();
      courier.sent = [];
    };

    it("reopen hands an ask in progress back to the human with its buttons, and tells the owner", async () => {
      await inProgress();
      const { ask, notified } = await service.act({ workspaceId: WS, id: "A1", verb: "reopen" });
      expect(ask).toMatchObject({ status: "open", actions: [{ id: "a1", label: "Merge", kind: "send" }] });
      expect(notified).toBe(true);
      await outbox.flush();
      expect(courier.sent.map((sent) => sent.text)).toEqual(["[asks] A1 (PR #30 ready): the human took it over; leave it to them."]);
    });

    it("remind tells the owner and records remindedAt without counting as a change", async () => {
      await inProgress();
      const before = store.get(WS, "A1")!;
      const { ask, notified } = await service.act({ workspaceId: WS, id: "A1", verb: "remind" });
      expect(notified).toBe(true);
      expect(ask.status).toBe("in_progress");
      expect(ask.updatedAt).toBe(before.updatedAt);
      expect(ask.remindedAt! >= ask.updatedAt).toBe(true);
      await outbox.flush();
      expect(courier.sent.map((sent) => sent.text)).toEqual([
        "[asks] A1 (PR #30 ready) shows nothing moving: update it or hand it back.",
      ]);
    });

    it("refuses both on an ask that is not in progress, and remind on one whose agent is gone", async () => {
      await service.callTool(AGENT, "ask_create", merge);
      await expect(service.act({ workspaceId: WS, id: "A1", verb: "reopen" })).rejects.toThrow(/not in progress/);
      await expect(service.act({ workspaceId: WS, id: "A1", verb: "remind" })).rejects.toThrow(/not in progress/);
      await service.callTool(AGENT, "ask_update", { id: "A1", status: "in_progress" });
      await store.update(WS, "A1", { orphaned: true });
      await expect(service.act({ workspaceId: WS, id: "A1", verb: "remind" })).rejects.toThrow(/agent is gone/);
      // Taking it back still works: nobody is told.
      expect(await service.act({ workspaceId: WS, id: "A1", verb: "reopen" })).toMatchObject({ ask: { status: "open" }, notified: false });
    });
  });
});
