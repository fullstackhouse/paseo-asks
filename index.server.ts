import type { PaseoApi } from "@getpaseo/client";
import * as host from "@getpaseo/plugin/server";
import { latestTurn, type PluginServerContext } from "@getpaseo/plugin/server";
import { actOnAsk, discussAsk, listAsks, locateAsk, OPEN_STATUSES, oldestFirst, putOffAsk, refreshAsks, showsIn } from "./shared/asks";
import { AgentDirectory, pickCaller } from "./server/agents";
import { installBridge } from "./server/bridge";
import { Discussions } from "./server/discuss";
import { Gh, ghExec } from "./server/gh";
import { findGh } from "./server/github";
import { PrFeed } from "./server/pr-feed";
import { LastOutputs } from "./server/last-output";
import { HumanMessages } from "./server/human-messages";
import { listen } from "./server/listener";
import { AskNotifier } from "./server/notify";
import { findAskCall } from "./server/locate";
import {
  CLASSIFIER_PROMPT,
  CLASSIFIER_PROMPTS,
  FEWER_CLASSIFIER_PROMPT,
  NUDGE,
  QUIET_NUDGE,
  paseoClassifier,
  shouldNudge,
  waitsOnOwnWork,
} from "./server/nudge";
import { isWorking, Outbox, type Courier } from "./server/outbox";
import { checkFilePaths, diskPathEnv } from "./server/file-paths";
import { dataDir } from "./server/paths";
import { isAsksPermission } from "./server/permissions";
import { toolGrantSupport } from "./server/tool-grants";
import { ghPrReviewOf, hostPrReviewOf } from "./server/review-buttons";
import { AsksService, TOOLS } from "./server/service";
import { instructions } from "./shared/instructions";
import { NO_UPDATE } from "./shared/prompts";
import { AskStore } from "./server/store";
import { pushAskChanges } from "./server/changes";
import { askChanges, type AskChangesEvent } from "./shared/changes";
import { attentionForOpenAsks } from "./server/schedule-attention";
import { PrWatcher } from "./server/watcher";
import { activeWorkspaces, isBackground, mayShowScheduledRun, parentOnThisHost, parentWorkspace, showScheduledRun } from "./server/workspaces";
import { AgentWatches } from "./server/watches";
import { agentSettings, displaySettings, reviewSettings } from "./shared/settings";

// The host folds a turn that answers an automated message with exactly this reply.
const quietTurns = host.NO_UPDATE_REPLY === NO_UPDATE;

const FLUSH_EVERY_MS = 20_000;
// PR changes are pushed by the host's PR service; this backstop pass only re-checks which PRs open asks watch (asks
// closed or archived since) and catches a missed push. It reads no GitHub state of its own.
const PR_EVERY_MS = 10 * 60_000;
// Pushed updates for several PRs arrive together; one watcher pass handles them.
const PR_PUSH_DEBOUNCE_MS = 200;
const STALE_EVERY_MS = 60 * 60 * 1000;

type SubscriptionHandle = (
  this: PluginServerContext,
  contract: typeof askChanges,
  handler: (
    input: Record<string, never>,
    context: { push(event: AskChangesEvent): Promise<void>; signal: AbortSignal },
  ) => void,
) => void;

export default function contribute(server: PluginServerContext) {
  server.registerSettings(displaySettings);
  const reviews = server.registerSettings(reviewSettings);
  const actOnReviewChanges = async () => {
    const state = await reviews.read();
    return state.status !== "ready" || state.values.actOnReviewChanges;
  };
  const agentRules = server.registerSettings(agentSettings);
  const agentOptions = async () => {
    const state = await agentRules.read();
    return state.status === "ready" ? state.values : agentSettings.schema.parse({});
  };
  const dir = dataDir();
  const mcp = installBridge(dir);
  // The daemon session behind `paseo` lives as long as this subprocess; any hook or handler hands it over.
  let paseo: PaseoApi | null = null;
  // Set once the PR watcher exists: its first pass needs a session to follow PRs with.
  let onSession: () => void = () => undefined;
  const capture = (api: PaseoApi) => {
    if (paseo) return;
    paseo = api;
    onSession();
  };
  const requirePaseo = () => {
    if (!paseo) throw new Error("No daemon session yet");
    return paseo;
  };

  const agents = new AgentDirectory(dir, async (agentId) => {
    const handle = requirePaseo().agents.ref(agentId);
    await handle.refresh();
    return handle.workspaceId;
  });
  const callerIn = async (cwd: string) => {
    // The caller is mid-turn during its own tool call; background workspaces are left out unless asked for.
    const { entries } = await requirePaseo().agents.list({
      includeBackground: true,
      filter: { statuses: ["running"], includeBackground: true },
      page: { limit: 200 },
    });
    return pickCaller(
      entries.map((entry) => entry.agent),
      cwd,
    );
  };
  const store = new AskStore(dir);
  const notifier = new AskNotifier(store, {
    ready: () => paseo !== null,
    workspace: (id) => requirePaseo().workspaces.ref(id).refresh(),
    send: async ({ open, ...notification }) => {
      const sent = await server.notifications?.send({ ...notification, open: { type: "agent", ...open } });
      return sent?.status === "sent" ? sent.notificationId : null;
    },
    withdraw: (notificationId) => server.notifications?.withdraw?.(notificationId),
  });
  store.onChange((workspaceId) => {
    notifier.settle(workspaceId).catch((error) => console.error("[asks] could not withdraw a notification", error));
  });
  store.onWaiting((ask) => notifier.add(ask));
  const courier: Courier = {
    async state(agentId) {
      const handle = requirePaseo().agents.ref(agentId);
      const found = await handle.refresh();
      if (!found || handle.archivedAt) return "gone";
      if (handle.status !== "running" && handle.status !== "initializing") return "idle";
      // COMPAT(supportsSteering): hosts before fullstackhouse/paseo#115 omit it; those wait for the turn to end.
      return handle.capabilities?.supportsSteering ? "steerable" : "running";
    },
    async send(agentId, text, messageId, automated, images) {
      // `automated` is not in the npm SDK's type yet.
      const options = {
        messageId,
        activeTurnBehavior: "steer" as const,
        ...(automated && quietTurns ? { automated } : {}),
        ...(images.length ? { images } : {}),
      };
      await requirePaseo().agents.ref(agentId).send(text, options);
    },
  };
  const outbox = new Outbox(dir, courier, async (deliveries, reason) => {
    for (const { workspaceId, askId } of deliveries) {
      const ask = askId ? store.get(workspaceId, askId) : undefined;
      if (!ask || !OPEN_STATUSES.includes(ask.status)) continue;
      // Gone: nobody will hear a click, but the human still has to see what it was waiting on.
      // Failed (e.g. the agent's worktree was deleted): the click never arrived, so nobody is working
      // on it. Hand it back with its buttons; a later click retries, and once the host archives the
      // agent the gone path orphans the ask.
      await store.update(workspaceId, ask.id, reason === "gone" ? { orphaned: true, status: "open" } : { status: "open" });
    }
  });
  const ghPath = findGh();
  if (!ghPath) console.error("[asks] gh not found; review-button checks need it on hosts without the PR service");
  // One Gh for every call, so a spent rate limit pauses them all.
  const gh = ghPath ? new Gh(ghExec(ghPath)) : null;
  // Without a daemon session nothing can be looked up, so asks stay in their own workspace.
  const parentWorkspaceOf = (agentId: string, workspaceId: string) =>
    paseo
      ? parentWorkspace(
          {
            parentOf: (id) => parentOnThisHost(paseo!, id),
            workspaceOf: (id) => agents.workspaceOf(id),
            isBackground: (id) => isBackground(paseo!, id),
          },
          agentId,
          workspaceId,
        )
      : Promise.resolve(null);
  const service = new AsksService(
    store,
    outbox,
    (agentId) => agents.workspaceOf(agentId),
    // Until a hook or RPC hands over a daemon session (e.g. right after a reload), every workspace counts as visible.
    // Intended: going through requirePaseo would fail every asks call in that window, visible agents' too.
    (workspaceId) => (paseo ? isBackground(paseo, workspaceId) : Promise.resolve(false)),
    async (workspaceId, body) => {
      const workspace = paseo ? await paseo.workspaces.ref(workspaceId).refresh() : null;
      return workspace?.workspaceDirectory ? checkFilePaths(body, workspace.workspaceDirectory, diskPathEnv) : { body, notes: [] };
    },
    hostPrReviewOf(
      () => (paseo?.changeRequests ? (urls: string[]) => paseo!.changeRequests!.read(urls) : null),
      gh ? ghPrReviewOf((args) => gh.run(args)) : null,
    ),
    parentWorkspaceOf,
    (agentId, workspaceId) => (paseo ? showScheduledRun(paseo, agentId, workspaceId) : Promise.resolve(false)),
    (agentId, workspaceId) => (paseo ? mayShowScheduledRun(paseo, agentId, workspaceId) : Promise.resolve(false)),
  );
  const lastOutputs = new LastOutputs(dir);
  const humanMessages = new HumanMessages(dir);
  // Until a hook or RPC hands over a daemon session (e.g. right after a reload), every workspace is polled.
  const liveWorkspaces = async () => (paseo ? new Set((await activeWorkspaces(paseo)).keys()) : null);
  // PR state comes from the host's PR service, pushed: one subscription per watched PR, deployments included.
  let pushedPass: ReturnType<typeof setTimeout> | undefined;
  const feed = new PrFeed(
    () => paseo,
    () => {
      pushedPass ??= setTimeout(() => {
        pushedPass = undefined;
        void watcher.refresh();
      }, PR_PUSH_DEBOUNCE_MS);
    },
  );
  const watches = new AgentWatches(() => paseo);
  const watcher = new PrWatcher(store, service, feed.fetch, actOnReviewChanges, liveWorkspaces, (urls) => feed.retain(urls), {
    watches,
    isIdle: async (agentId) => !isWorking(await courier.state(agentId).catch(() => "running" as const)),
  });
  // The start-up pass below runs before any hook hands over a session and can't follow anything; this one can.
  onSession = () => void watcher.refresh();
  // Short-lived classifier agents the plugin starts itself; its hooks leave them alone.
  const helpers = new Set<string>();
  const classifierFor = paseoClassifier(requirePaseo, helpers, async () =>
    (await agentOptions()).frequency === "fewer" ? FEWER_CLASSIFIER_PROMPT : CLASSIFIER_PROMPT,
  );

  server.before("agent.create", ({ request }, { paseo: api }) => {
    capture(api);
    if (request.config.systemPrompt && CLASSIFIER_PROMPTS.has(request.config.systemPrompt)) return request;
    return {
      ...request,
      config: { ...request.config, mcpServers: { ...request.config.mcpServers, asks: mcp } },
    };
  });
  server.before("agent.session_open", ({ request }, { paseo: api }) => {
    capture(api);
    if (request.workspaceId && !helpers.has(request.agentId))
      agents.remember(request.agentId, request.workspaceId);
  });
  server.on("agent.created", ({ agent }, { paseo: api }) => {
    capture(api);
    if (agent.workspaceId && !helpers.has(agent.id)) agents.remember(agent.id, agent.workspaceId);
  });
  server.on("agent.turn_ended", async ({ agent, outcome }, { paseo: api }) => {
    capture(api);
    if (helpers.has(agent.id)) return;
    void outbox.flush(agent.id);
    const timeline = await latestTurn(api.agents.ref(agent.id).timeline);
    lastOutputs.record(agent.id, timeline);
    const human = humanMessages.record(agent.id, timeline);
    // Agents sometimes ask in chat and skip ask_create; one reminder per such turn. A read-only side chat (a
    // discussion in the ask's own workspace) talks to the human directly and could not carry out an ask of its own.
    const sideChat = service.discussing(agent.id).some((ask) => !ask.discussionWorkspaceId);
    if (outcome.kind !== "completed" || !agent.workspaceId || sideChat) return;
    const workspaceId = agent.workspaceId;
    if ((await isBackground(api, workspaceId)) && !(await parentWorkspaceOf(agent.id, workspaceId))) return;
    void service
      .remindStuck(agent.id, workspaceId, quietTurns)
      .then(() => outbox.flush(agent.id))
      .catch(() => {});
    const openIds = service.openAskIds(agent.id, workspaceId);
    void waitsOnOwnWork(api.agents.ref(agent.id))
      .then((waiting) => !waiting && shouldNudge(timeline, (id) => openIds.has(id), classifierFor(agent), human))
      .then(async (nudge) => {
        // The classifier takes a few seconds. If the human has moved on, steer the reminder into the new
        // turn; only an agent that can't take a steer is left alone.
        if (!nudge) return;
        const state = await courier.state(agent.id);
        if (state === "running" || state === "gone") return;
        service.message(agent.id, workspaceId, quietTurns ? QUIET_NUDGE : NUDGE, { automated: true });
        await outbox.flush(agent.id);
      })
      .catch(() => {});
  });
  // Plan mode (the side chat's read-only mode) and Codex prompt even for preapproved MCP tools. The asks
  // tools only touch asks, so answer those prompts here instead of interrupting the human.
  server.on("agent.permission_requested", async (event, { paseo: api }) => {
    const { agent, request } = event;
    capture(api);
    // A classifier only needs to answer; never let it put a prompt in front of the human.
    if (helpers.has(agent.id)) {
      await api.agents.ref(agent.id).respondToPermission({
        requestId: request.id,
        response: { behavior: "deny", message: "Answer without tools." },
      });
      return;
    }
    if (!isAsksPermission(request, (event as { tool?: { server: string } }).tool)) return;
    await api.agents
      .ref(agent.id)
      .respondToPermission({ requestId: request.id, response: { behavior: "allow" } });
  });
  // A scheduled run that leaves asks waiting on you is marked Needs you, so Paseo keeps its workspace
  // (and these asks) instead of archiving it.
  try {
    server.addHook("schedule.run.finish.before", async ({ request }, { paseo: api }) => {
      capture(api);
      const attention = attentionForOpenAsks(store.list(request.agent.workspaceId ?? undefined), request.agent.id);
      if (!attention || request.attention) return;
      return { ...request, attention };
    });
  } catch {
    // COMPAT(scheduleRunAttention): hosts before fullstackhouse/paseo#106 don't know the hook.
  }
  server.on("agent.archived", ({ agent }, { paseo: api }) => {
    capture(api);
    void outbox.flush(agent.id);
    void service.releaseOwner(agent.id);
    void service.endDiscussion(agent.id);
  });

  server.handle(listAsks, async ({ workspaceId, includeClosed }, { paseo: api }) => {
    capture(api);
    // A workspace also lists the ask it explains, with its buttons, so the human answers it there.
    const asks = (workspaceId ? store.list().filter((ask) => showsIn(ask, workspaceId)) : store.list())
      .filter((ask) => includeClosed || OPEN_STATUSES.includes(ask.status));
    asks.sort(oldestFirst);
    if (workspaceId) return { asks };
    // The global screen has no workspace context, so client state hooks can't resolve names there.
    // Background and archived asks remain available by workspace, but stay out of the global queue.
    const live = await activeWorkspaces(api);
    return {
      asks: asks.filter((ask) => live.has(ask.workspaceId)),
      workspaceNames: Object.fromEntries(live),
    };
  });
  server.handle(actOnAsk, (input, { paseo: api }) => {
    capture(api);
    return service.act(input);
  });
  server.handle(putOffAsk, (input, { paseo: api }) => {
    capture(api);
    return service.putOff(input);
  });
  // COMPAT(pluginSubscriptions): the npm SDK pin types only RPC handlers; hosts from Paseo 0.15 serve this contract
  // (it has `event`) as a subscription and pass `push` and `signal`.
  (server.handle as unknown as SubscriptionHandle).call(server, askChanges, (_input, { push, signal }) =>
    pushAskChanges(store, push, signal),
  );
  server.handle(refreshAsks, ({ agentId }, { paseo: api }) => {
    capture(api);
    return service.refresh(agentId);
  });
  const discussions = new Discussions();
  const exactToolGrants = toolGrantSupport(async () => {
    if (!paseo) throw new Error("no daemon session yet");
    return paseo.providers.snapshot();
  });
  const startDiscussion = (api: PaseoApi, workspaceId: string, id: string, note?: string) => {
    const ask = store.get(workspaceId, id);
    if (!ask) throw new Error(`No ask ${id} in this workspace`);
    return discussions.start(
      { paseo: api, store, mcp, lastOutput: (agentId) => lastOutputs.get(agentId), log: console.log, exactToolGrants },
      ask,
      note,
    );
  };
  server.handle(discussAsk, ({ workspaceId, id, note }, { paseo: api }) => {
    capture(api);
    return startDiscussion(api, workspaceId, id, note);
  });
  server.handle(locateAsk, async ({ workspaceId, id }, { paseo: api }) => {
    capture(api);
    const ask = store.get(workspaceId, id);
    if (!ask) throw new Error(`No ask ${id} in this workspace`);
    const position = await findAskCall(api.agents.ref(ask.ownerAgentId).timeline, ask.id).catch(() => null);
    return position ? { agentId: ask.ownerAgentId, position } : { agentId: ask.ownerAgentId };
  });

  const listening = listen(dir, {
    // Read when an agent's MCP session starts, so a changed setting reaches agents started or resumed after it.
    "/instructions": async () => ({
      instructions: instructions({ ...(await agentOptions()), actOnReviewChanges: await actOnReviewChanges() }),
    }),
    "/tools": async () => ({ tools: TOOLS }),
    "/call": async ({ agentId, cwd, name, arguments: args }) => {
      const result = await service.callTool(
        agentId ?? (cwd ? await callerIn(cwd) : null),
        name,
        args,
      );
      // Follows a newly linked PR now, so its state shows at once.
      if (result.ask && (name === "ask_create" || name === "ask_update")) void watcher.refresh(result.ask);
      return { text: result.text, isError: result.isError };
    },
    // The same disposal the UI does, for scripts and terminal use.
    "/act": async (input) => service.act(actOnAsk.input.parse(input)),
    "/refresh": async (input) => service.refresh(refreshAsks.input.parse(input).agentId),
    "/discuss": async (input) => {
      const { workspaceId, id, note } = discussAsk.input.parse(input);
      return startDiscussion(requirePaseo(), workspaceId, id, note);
    },
  });
  const timer = setInterval(() => {
    // Without a session every send fails, and a message is given up on after a few tries.
    if (!paseo) return;
    if (outbox.pending().length) void outbox.flush();
    void watcher.settle();
  }, FLUSH_EVERY_MS);

  const prTimer = setInterval(() => void watcher.refresh(), PR_EVERY_MS);
  // Also the backlog sweep: the first run after start reopens asks that went stale before this existed.
  const reopenStale = () => {
    if (!paseo) return;
    void service.reopenStale(async (agentId) => isWorking(await courier.state(agentId)));
  };
  const staleTimer = setInterval(reopenStale, STALE_EVERY_MS);
  const firstStale = setTimeout(reopenStale, PR_EVERY_MS);
  void watcher.refresh();

  return async () => {
    clearInterval(timer);
    clearInterval(prTimer);
    notifier.stop();
    if (pushedPass) clearTimeout(pushedPass);
    watches.retain(new Set());
    await feed.close();
    clearInterval(staleTimer);
    clearTimeout(firstStale);
    (await listening).close();
  };
}
