import type {
  PluginButtonBehavior,
  PluginButtonContentProps,
  PluginButtonRegistration,
  PluginClientContext,
  PluginScreenProps,
  PluginSidebarItemProps,
  PluginTimelineItemProps,
  PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/react-native";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useEffect, useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import { AskDeck } from "./client/AskDeck";
import { AsksSplit } from "./client/AsksSplit";
import { AsksMessage } from "./client/AsksMessage";
import { asksChanged, onAsksChanged, type SubscribingClient, watchAskChanges } from "./client/changes";
import { agentOpenerFor, type OpenAgent } from "./client/navigation";
import { inboxReview, OpenPrContext } from "./client/inbox";
import { RenderingHost } from "./client/markdown";
import { AgentAsks, AskCard, AsksView, POLL_MS, useAsks, WorkspaceAskEntry } from "./client/AsksView";
import { SettingsScreen } from "./client/SettingsScreen";
import { setPlayAudio } from "./client/voice";
import { combinedCount, countBadge, queuedOutcomeText, settlementText } from "./client/all-hosts";
import { useCategoryFilter } from "./client/categories";
import { CategoryPicker, PickerInHeader } from "./client/CategoryPicker";
import { disposeHostStore, EveryHostContext, hostLabel, hostStore, useEveryHost } from "./client/every-host";
import { EVERY_HOST } from "./client/hosts-api";
import { observeSnoozedWorkspaces, onSnoozedChange, snoozedWorkspaceIds, useSnoozedWorkspaceIds } from "./client/snoozed";
import { listAsks, waitingByWorkspace, waitingCount, workspaceAsks } from "./shared/asks";
import { createWorkspaceSummaries, type SummaryEntryProps } from "./client/summary";
import { ASKS_MESSAGE, AsksMessageSchema, parseAsksMessage, type AsksMessage as AsksMessageData } from "./shared/messages";
import { ASK_CARD, AskCardSchema, askCardFor, type AskCard as AskCardData } from "./shared/timeline";

function WorkspacePanel(props: PluginWorkspacePanelProps) {
  const { theme, layout, workspaceId, navigation } = props;
  return (
    <RenderingHost.Provider value={props.host.id}>
      <OpenPrContext.Provider value={inboxReview(props)}>
        <AsksView
          theme={theme}
          compact={layout.compact}
          workspaceId={workspaceId}
          openAgent={navigation ? agentOpenerFor(navigation) : undefined}
        />
      </OpenPrContext.Provider>
    </RenderingHost.Provider>
  );
}

/** An ask in the host's Overview: a waiting one answered in place instead of in the Asks panel, or one in progress. */
function OverviewAskEntry(props: SummaryEntryProps) {
  const { theme, layout, workspaceId, entryId, defaultExpanded, expanded, onExpandedChange, navigation, nothingMoving } =
    props;
  return (
    <RenderingHost.Provider value={props.host.id}>
      <OpenPrContext.Provider value={inboxReview(props)}>
        <WorkspaceAskEntry
          theme={theme}
          compact={layout.compact}
          workspaceId={workspaceId}
          askId={entryId}
          defaultExpanded={defaultExpanded}
          expanded={expanded}
          onExpandedChange={onExpandedChange}
          openAgent={navigation ? agentOpenerFor(navigation) : undefined}
          nothingMoving={nothingMoving}
        />
      </OpenPrContext.Provider>
    </RenderingHost.Provider>
  );
}

/**
 * Older hosts give chat cards and pill popovers no `navigation`, so there they open an agent by visiting
 * the Asks screen with `open`, which has navigation and hands off at once. Set in `contribute`.
 */
let openAgentViaScreen: OpenAgent | undefined;

type Navigation = PluginScreenProps["navigation"];

/** Opens agents through the host's navigation when it passes one (FSH fork), else via the Asks screen. */
function agentOpener(props: object): OpenAgent | undefined {
  const navigation = (props as { navigation?: Navigation }).navigation;
  return navigation ? agentOpenerFor(navigation) : openAgentViaScreen;
}

/**
 * On a phone, whether the Asks screen shows the card deck (the default) or the list; it opens the way you last left
 * it. A wide window always shows the split view, which goes through asks one at a time too.
 */
let showCards = true;

function GlobalScreen(props: PluginScreenProps) {
  const { theme, layout, navigation, params } = props;
  const open = params.open;
  // The host the agent belongs to, when the opener named one: with `hostPicker: false` this screen may render for
  // another host than the one that opened it.
  const openOn = params.host;
  const [cards, setCards] = useState(() => params.view === "cards" || showCards);
  useEffect(() => {
    if (open && navigation) navigation.openAgent({ agentId: open, ...(openOn && { serverId: openOn }) });
  }, [open, openOn, navigation]);
  // The command "Go through asks one card at a time" on a screen already open.
  useEffect(() => {
    if (params.view === "cards") setCards(true);
  }, [params.view]);
  const show = (next: boolean) => {
    showCards = next;
    setCards(next);
  };
  const openAgent = navigation ? agentOpenerFor(navigation) : undefined;
  // COMPAT(pluginHeaderActions): see `PickerInHeader`.
  const { setHeaderActions } = props as { setHeaderActions?: (node: ReactNode | null) => void };
  useEffect(() => {
    if (!setHeaderActions) return;
    setHeaderActions(<CategoryPicker inHeader />);
    return () => setHeaderActions(null);
  }, [setHeaderActions]);
  const pickerInHeader = setHeaderActions !== undefined;
  const screen = (
    <PickerInHeader.Provider value={pickerInHeader}>
      <RenderingHost.Provider value={props.host.id}>
        <OpenPrContext.Provider value={inboxReview(props)}>
          {!layout.compact ? (
            <AsksSplit theme={theme} openAgent={openAgent} />
          ) : cards ? (
            <AskDeck theme={theme} compact={layout.compact} openAgent={openAgent} onShowList={() => show(false)} />
          ) : (
            <AsksView theme={theme} compact={layout.compact} openAgent={openAgent} onShowCards={() => show(true)} />
          )}
        </OpenPrContext.Provider>
      </RenderingHost.Provider>
    </PickerInHeader.Provider>
  );
  if (!EVERY_HOST) return screen;
  return (
    <EveryHostContext.Provider value={true}>
      <SettledToasts />
      {screen}
    </EveryHostContext.Provider>
  );
}

/**
 * While the Asks screen is open: says how a read settled an answer whose outcome was unknown, and how an answer that
 * waited for its host ended.
 */
function SettledToasts() {
  const toast = useToast();
  useQueuedToasts();
  useEffect(
    () =>
      hostStore().onSettled(({ askId, serverId, settlement, verb }) => {
        const label = hostLabel(serverId);
        const text =
          verb === "discuss" && settlement === "reached"
            ? `${askId}: its discussion started on ${label}; open it from the ask.`
            : `${askId}: ${settlementText(settlement, label)}`;
        if (settlement === "reached") toast.show(text);
        else toast.show(text, { variant: "warning" });
      }),
    [toast],
  );
  return null;
}

/** Mounted toasters for `useQueuedToasts`; only the newest shows an event, so the sidebar and screen don't both. */
const queuedToasters: object[] = [];

/**
 * Says how an answer that waited for its host ended. The sidebar count reads hosts too, so the answer can go out while
 * the Asks screen is closed: both mount this, and one of them speaks.
 */
function useQueuedToasts() {
  const toast = useToast();
  useEffect(() => {
    const me = {};
    queuedToasters.push(me);
    const stop = hostStore().onQueued((event) => {
      if (queuedToasters[queuedToasters.length - 1] !== me) return;
      const text = queuedOutcomeText(event, hostLabel(event.serverId));
      if (event.outcome === "sent" && event.notified !== false) toast.show(text);
      else toast.show(text, { variant: "warning" });
    });
    return () => {
      stop();
      queuedToasters.splice(queuedToasters.indexOf(me), 1);
    };
  }, [toast]);
}

/** The FSH host's needs-input orange; older hosts only have the status warning. */
function attentionColor(theme: PluginSidebarItemProps["theme"]): string {
  return (theme.colors as { attention?: string }).attention ?? theme.colors.statusWarning;
}

function SidebarItem(props: PluginSidebarItemProps) {
  return EVERY_HOST ? <EveryHostSidebarItem {...props} /> : <OneHostSidebarItem {...props} />;
}

/**
 * Waiting asks in the Asks category filter on every host whose asks are current, each leaving out its own snoozed
 * workspaces. A host that can't be
 * counted adds a warning mark; a first read still running shows an ellipsis, so the count never reads as "nothing".
 */
function EveryHostSidebarItem({ theme, currentScreen, openScreen }: PluginSidebarItemProps) {
  const snapshot = useEveryHost();
  useQueuedToasts();
  const { matches } = useCategoryFilter();
  const badge = countBadge(combinedCount(snapshot.hosts, matches));
  const color = attentionColor(theme);
  const trailing =
    badge.text || badge.warning || badge.loading ? (
      <View accessible accessibilityLabel={badge.accessibilityLabel} style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
        {badge.text && <Text style={{ color, fontSize: 12, fontWeight: "600" }}>{badge.text}</Text>}
        {badge.warning && <Icon name="TriangleAlert" size={12} color={theme.colors.statusWarning} />}
        {badge.loading && <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>…</Text>}
      </View>
    ) : undefined;
  return (
    <SidebarRow
      icon="MessageCircleQuestionMark"
      active={currentScreen?.screenId === "asks"}
      onPress={() => openScreen({ screenId: "asks" })}
      trailing={trailing}
    />
  );
}

function OneHostSidebarItem({ theme, currentScreen, openScreen }: PluginSidebarItemProps) {
  const asks = useAsks();
  const snoozed = useSnoozedWorkspaceIds();
  const { matches } = useCategoryFilter();
  const waiting = waitingCount((asks.data?.asks ?? []).filter(matches), snoozed);
  return (
    <SidebarRow
      icon="MessageCircleQuestionMark"
      active={currentScreen?.screenId === "asks"}
      onPress={() => openScreen({ screenId: "asks" })}
      trailing={waiting > 0 ? <Text style={{ color: attentionColor(theme), fontSize: 12, fontWeight: "600" }}>{waiting}</Text> : undefined}
    />
  );
}

function TimelineCard(props: PluginTimelineItemProps<AskCardData>) {
  const { theme, layout, agentId, item } = props;
  return (
    <RenderingHost.Provider value={props.host.id}>
      <OpenPrContext.Provider value={inboxReview(props)}>
        <AskCard theme={theme} compact={layout.compact} agentId={agentId} openAgent={agentOpener(props)} {...item.data} />
      </OpenPrContext.Provider>
    </RenderingHost.Provider>
  );
}

function TimelineMessage({ theme, item }: PluginTimelineItemProps<AsksMessageData>) {
  return <AsksMessage theme={theme} {...item.data} />;
}

function PillPopover(props: PluginButtonContentProps) {
  const { theme, layout, workspaceId, close, ...context } = props;
  if (context.context !== "agent") return null;
  const open = agentOpener(props);
  const openAgent: OpenAgent | undefined = open
    ? (agentId, position, serverId) => {
        close();
        open(agentId, position, serverId);
      }
    : undefined;
  const openInbox = inboxReview(props);
  const openPr = openInbox
    ? (prUrl: string) => {
        close();
        openInbox(prUrl);
      }
    : undefined;
  return (
    <RenderingHost.Provider value={props.host.id}>
      <OpenPrContext.Provider value={openPr}>
        <AgentAsks theme={theme} compact={layout.compact} workspaceId={workspaceId} agentId={context.agentId} openAgent={openAgent} />
      </OpenPrContext.Provider>
    </RenderingHost.Provider>
  );
}

// Older hosts ignore the presentation hint and keep their existing popover.
const asksPopover: Extract<PluginButtonBehavior, { kind: "popover" }> & { presentation: "side-panel" } = {
  kind: "popover",
  presentation: "side-panel",
  Content: PillPopover,
};

/** The pill's face: how many asks in its workspace wait on you, hidden while none do. */
function pillFace(count: number): { label: string; visible: boolean } {
  return { label: String(count), visible: count > 0 };
}

/**
 * The pill shows only while asks wait on you, so it always `needsYou`: FSH hosts put it first on the
 * composer track, ahead of Tasks and Subagents (fullstackhouse/paseo, plugin `PluginButton.needsYou`).
 * Not in the SDK pin, so the descriptor is a variable, which skips the excess-property check; older
 * hosts ignore the field.
 */
const pillButton = {
  title: "Asks",
  icon: "MessageCircleQuestionMark",
  ...pillFace(0),
  needsYou: true,
  behavior: asksPopover,
};

/** A composer pill per agent whose workspace has asks waiting on you; pressing it shows them and a Refresh. */
function contributePills(client: PluginClientContext): () => void {
  const pills = new Map<string, { workspaceId: string; pill: PluginButtonRegistration }>();
  const summaries = createWorkspaceSummaries(client, OverviewAskEntry);
  const lifetime = new AbortController();

  const register = (agent: { id: string; workspaceId?: string | null }) => {
    if (lifetime.signal.aborted || !agent.workspaceId || pills.has(agent.id)) return;
    const { id: agentId, workspaceId } = agent;
    pills.set(agentId, {
      workspaceId,
      pill: client.addComposerPill({
        id: "asks",
        workspaceId,
        agentId,
        button: pillButton,
      }),
    });
  };
  const drop = (agentId: string) => {
    pills.get(agentId)?.pill.remove();
    pills.delete(agentId);
  };

  const refreshCounts = async () => {
    // Closed asks too: a workspace that ever had an ask reports "Nothing waiting" rather than nothing.
    const { asks } = await client.rpc(listAsks, { includeClosed: true });
    const waiting = waitingByWorkspace(asks);
    for (const { workspaceId, pill } of pills.values()) {
      pill.update(pillFace(waiting.get(workspaceId)?.count ?? 0));
    }
    // Every workspace with asks, even one whose agents are gone, plus ones already reported, so a count drops to 0.
    const summary = workspaceAsks(asks, snoozedWorkspaceIds());
    const workspaceIds = new Set([...summary.keys(), ...summaries.workspaceIds()]);
    for (const workspaceId of workspaceIds) summaries.set(workspaceId, summary.get(workspaceId));
  };
  const timer = setInterval(() => void refreshCounts().catch(() => undefined), POLL_MS * 2);
  const stopListening = onAsksChanged(() => void refreshCounts().catch(() => undefined));

  void client.paseo.agents
    .list({ subscribe: {}, signal: lifetime.signal })
    .then(({ subscription }) => {
      subscription.subscribe({
        snapshot: ({ entries }) => {
          for (const agentId of [...pills.keys()]) drop(agentId);
          for (const { agent } of entries) register(agent);
          void refreshCounts().catch(() => undefined);
        },
        update: (message) => {
          if (message.type !== "agent_update") return;
          const update = message.payload;
          if (update.kind === "upsert") return register(update.agent);
          drop(update.agentId);
        },
      });
      return undefined;
    })
    .catch((error) => {
      if (!lifetime.signal.aborted) console.error("[asks] agent observation failed", error);
    });

  return () => {
    lifetime.abort();
    clearInterval(timer);
    stopListening();
    for (const agentId of [...pills.keys()]) drop(agentId);
    summaries.clear();
  };
}

export default function contribute(client: PluginClientContext) {
  setPlayAudio((audio) => client.playAudio(audio));
  openAgentViaScreen = (agentId, _position, serverId) =>
    client.openScreen({ screenId: "asks", params: { open: agentId, ...(serverId !== undefined && { host: serverId }) } });
  client.addWorkspacePanel({
    id: "asks",
    title: "Asks",
    icon: "MessageCircleQuestionMark",
    context: "workspace",
    locations: ["workspace", "explorer"],
    Component: WorkspacePanel,
  });
  // With `getPluginRpc` the screen lists every host itself, so it needs no host picker. Older apps ignore the field,
  // but they never get it: they keep the picker and the one-host screen.
  client.addScreen({ id: "asks", title: "Asks", Component: GlobalScreen, ...(EVERY_HOST && { hostPicker: false }) });
  client.addSettingsScreen({ id: "asks", title: "Settings", icon: "Settings", Component: SettingsScreen });
  client.addSidebarHeaderItem({ id: "asks", title: "Asks", Component: SidebarItem });
  client.addCommandCenterItem({
    id: "open-asks",
    title: "Open asks for this workspace",
    icon: "MessageCircleQuestionMark",
    context: "workspace",
    keywords: ["asks", "decisions", "inbox"],
    onSelect: ({ openPanel }) => openPanel("asks"),
  });
  client.addCommandCenterItem({
    id: "open-all-asks",
    title: "Open asks across workspaces",
    icon: "MessageCircleQuestionMark",
    context: "global",
    keywords: ["asks", "decisions", "inbox"],
    onSelect: ({ openScreen }) => openScreen({ screenId: "asks" }),
  });
  client.addCommandCenterItem({
    id: "open-ask-cards",
    title: "Go through asks one card at a time",
    icon: "Layers",
    context: "global",
    keywords: ["asks", "cards", "deck", "triage", "swipe"],
    onSelect: ({ openScreen }) => openScreen({ screenId: "asks", params: { view: "cards" } }),
  });
  // An asks tool call in the chat becomes the ask itself, so it can be read and answered in place.
  client.addTimelineTransformer({
    id: "ask-cards",
    query: { itemType: "tool_call" },
    transform: ({ item }) => {
      const data = askCardFor(item);
      return data && { items: [{ type: "plugin", ...ASK_CARD, data }] };
    },
  });
  client.addTimelineRenderer({ ...ASK_CARD, schema: AskCardSchema, Component: TimelineCard });
  // An [asks] message reads as what the human did; the agent still gets the instructions in its text.
  client.addTimelineTransformer({
    id: "asks-messages",
    query: { itemType: "user_message" },
    transform: ({ item }) => {
      const data = parseAsksMessage(item.text);
      return data && { items: [{ type: "plugin", ...ASKS_MESSAGE, data }] };
    },
  });
  client.addTimelineRenderer({ ...ASKS_MESSAGE, schema: AsksMessageSchema, Component: TimelineMessage });
  const stopPills = contributePills(client);
  const stopSnoozed = observeSnoozedWorkspaces(client, "asks");
  // The server pushes every ask change (an agent's ask_create/update/resolve, the PR watcher), so pills, Overview and
  // open Asks views re-read at once; their polls stay as the backstop.
  const stopWatching = watchAskChanges(client as PluginClientContext & SubscribingClient);
  // Snoozing changes which asks count as waiting, so re-count without waiting for the poll.
  const stopSnoozeRefresh = onSnoozedChange(() => asksChanged());
  return () => {
    stopPills();
    stopSnoozed();
    stopWatching();
    stopSnoozeRefresh();
    disposeHostStore();
  };
}
