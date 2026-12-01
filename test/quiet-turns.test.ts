import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { beforeEach, describe, expect, it } from "vitest";
import { humanText } from "../server/human-messages";
import { latestReply } from "../server/last-output";
import { unrecordedReply } from "../server/nudge";
import { Outbox, type AgentState, type Courier } from "../server/outbox";
import { AsksService } from "../server/service";
import { AskStore } from "../server/store";
import { PrWatcher } from "../server/watcher";
import type { PrState } from "../shared/asks";
import { parseAsksMessage } from "../shared/messages";
import { NO_UPDATE, NUDGE, QUIET_NUDGE, parseStuckReminder, stuckReminder } from "../shared/prompts";

const WS = "wks_1";
const AGENT = "agent-1";
const PR_URL = "https://github.com/acme/app/pull/30";
const pr = (checks: PrState["checks"]): PrState => ({
  number: 30,
  url: PR_URL,
  state: "OPEN",
  isDraft: false,
  reviewDecision: null,
  checks,
  mergeable: "MERGEABLE",
  fetchedAt: new Date().toISOString(),
});
const user = (text: string): AgentTimelineItem => ({ type: "user_message", text });
const reply = (text: string): AgentTimelineItem => ({ type: "assistant_message", text });

describe("which messages are automated", () => {
  let store: AskStore;
  let outbox: Outbox;
  let service: AsksService;
  let state: AgentState;
  let sent: { text: string; automated: boolean }[];
  let checks: PrState["checks"];
  let watcher: PrWatcher;

  beforeEach(async () => {
    const dir = mkdtempSync(join(tmpdir(), "asks-quiet-"));
    store = new AskStore(dir);
    state = "idle";
    sent = [];
    checks = "pending";
    const courier: Courier = {
      state: async () => state,
      send: async (_agentId, text, _id, automated) => void sent.push({ text, automated }),
    };
    outbox = new Outbox(dir, courier);
    service = new AsksService(store, outbox, async (agentId) => (agentId === AGENT ? WS : null));
    watcher = new PrWatcher(store, service, async (urls) => new Map(urls.map((url) => [url, pr(checks)])));
    await service.callTool(AGENT, "ask_create", {
      kind: "pr",
      title: "Merge PR #30",
      subscribe: true,
      links: [{ label: "PR #30", url: PR_URL }],
      actions: [{ label: "Merge when green", kind: "send", prompt: "Merge PR #30 once checks pass" }],
    });
    await watcher.refresh();
  });

  const click = () => service.act({ workspaceId: WS, id: "A1", verb: "action", actionId: "a1" });
  const prChanges = async () => {
    checks = checks === "failing" ? "passing" : "failing";
    await watcher.refresh();
  };

  it("marks a PR change and a stuck reminder, never a click", async () => {
    await prChanges();
    await outbox.flush(AGENT);
    expect(sent).toEqual([{ text: expect.stringContaining("checks failing"), automated: true }]);

    sent = [];
    await click();
    await outbox.flush(AGENT);
    expect(sent).toEqual([{ text: expect.stringContaining("Merge when green"), automated: false }]);

    sent = [];
    await service.remindStuck(AGENT, WS, true);
    await outbox.flush(AGENT);
    expect(sent).toEqual([{ text: expect.stringContaining(NO_UPDATE), automated: true }]);
  });

  it("sends a batch that holds a click as the human's, whichever came first", async () => {
    for (const steps of [[click, prChanges], [prChanges, click]]) {
      state = "running";
      sent = [];
      for (const step of steps) {
        await step();
        await outbox.flush(AGENT);
      }
      state = "idle";
      await outbox.flush(AGENT);

      expect(sent).toHaveLength(1);
      expect(sent[0]!.text).toContain("Merge when green");
      expect(sent[0]!.text).toContain("PR #30 checks");
      expect(sent[0]!.automated).toBe(false);
      await store.update(WS, "A1", { status: "open" });
    }
  });

  it("sends the human's Refresh as theirs", async () => {
    await service.refresh(AGENT);
    expect(sent).toEqual([{ text: expect.any(String), automated: false }]);
  });

  it("keeps asking for the full reply on hosts without quiet turns", async () => {
    await prChanges();
    await click();
    await outbox.flush(AGENT);
    sent = [];
    await service.remindStuck(AGENT, WS);
    await outbox.flush(AGENT);
    expect(sent[0]!.text).toContain("send your last reply to the human again, in full");
    expect(sent[0]!.text).not.toContain(NO_UPDATE);
  });
});

describe("reading both reminder wordings", () => {
  const asks = [{ id: "A3", title: "Merge PR #30 (squash), then deploy" }];

  it.each([false, true])("recognizes a stuck reminder (quiet turns: %s)", (quietTurns) => {
    const text = stuckReminder(asks, quietTurns);
    expect(parseStuckReminder(text)).toEqual(asks);
    expect(parseAsksMessage(text)).toMatchObject({ askId: "A3" });
    expect(humanText(text)).toEqual([]);
    expect(unrecordedReply([user(text), reply("Should I merge?")], () => false)).toBeNull();
  });

  it.each([NUDGE, QUIET_NUDGE])("recognizes an unrecorded-ask reminder", (text) => {
    expect(parseAsksMessage(text)?.event).toContain("Reminded the agent");
    expect(humanText(text)).toEqual([]);
    expect(unrecordedReply([user(text), reply("Should I merge?")], () => false)).toBeNull();
  });

  it("asks only for news or the marker on hosts with quiet turns", () => {
    for (const text of [QUIET_NUDGE, stuckReminder(asks, true)]) {
      expect(text).toContain(NO_UPDATE);
      expect(text).not.toContain("in full");
    }
  });
});

describe("a no-update reply", () => {
  // A change-request update is a tool call, so the latest turn reaches back to the answer before it.
  const turn = [user("Ship it"), reply("Shipped. Should I deploy?"), reply(`${NO_UPDATE}\n`)];

  it("is not checked for unrecorded asks, and neither is the answer before it again", () => {
    expect(unrecordedReply(turn, () => false)).toBeNull();
  });

  it("does not replace the answer a side chat starts from", () => {
    expect(latestReply(turn)).toBe("Shipped. Should I deploy?");
    expect(latestReply([user("[asks] reminder"), reply(NO_UPDATE)])).toBe("");
  });
});
