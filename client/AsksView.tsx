import type { PluginTheme } from "@getpaseo/plugin";
import { useAgent, useRpc, useSettings } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/react-native";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentRef,
  type ReactNode,
  type Ref,
} from "react";
import { Image, Platform, Pressable, Text, View } from "react-native";
import { CHECKING_TEXT, clock, emptyText, settlementText } from "./all-hosts";
import { useAsks } from "./asks-query";
import { asksChanged } from "./changes";
import { useDraft } from "./drafts";
import { HostMenu, MoreMenu, type MenuEntry } from "./menu";
import type { OpenAgent } from "./navigation";
import {
  awaitsYou,
  discussionTitle,
  prLinkOf,
  prPreviewOf,
  refreshAsks,
  waitingOnOf,
  type Action,
  type Ask,
  type Deployment,
  type PrState,
  type WaitingOn,
  type WaitTone,
  canRemind,
} from "../shared/asks";
import { deployChips, memberLabel } from "../shared/deployments";
import { displaySettings } from "../shared/settings";
import type { AskCard as AskCardData } from "../shared/timeline";
import { Markdown } from "@getpaseo/plugin/client/ui";
import { AskMarkdown, FileLink } from "./markdown";
import { OpenPrContext } from "./inbox";
import { Link } from "./link";
import { isFileUrl } from "../shared/links";
import { openLink } from "./open-link";
import { useRevealInScroll } from "./reveal";
import { askQueue, nextWaitingAsk, type GroupOf, type QueueFilter } from "./queue";
import { askKey } from "./deck";
import { askName, failureOf, hostLabel, hostStore, useAskCalls, useAskHostState } from "./every-host";
import { continuePrompt, forkAgentInNewWorkspace, movedNote } from "./continue-on-host";
import { hostOf, replyAgent, snoozeKey } from "./hosted";
import { AskIdText, HostNotices, OutOfDate, hostSuffix } from "./host-label";
import { afterAnswer, useScreenAsks } from "./screen-asks";
import { elsewhereText, NOTHING_WAITING, nothingWaitingText, type ScreenCategory } from "./categories";
import { useQueuedToast, useUndoToast } from "./undo";
import { CategoryPicker } from "./CategoryPicker";
import { type AutocompleteAgent, imageUri, ReplyTextInput, useOptionalImagePicker } from "./images";
import { addImages, skippedText, type AskImage } from "../shared/images";

export { POLL_MS, useAsks } from "./asks-query";

export const KIND_ICONS: Record<Ask["kind"], string> = {
  decision: "Split",
  review: "Eye",
  pr: "GitPullRequest",
  followup: "ListPlus",
  action: "Hand",
  question: "MessageCircle",
};

export type Styles = ReturnType<typeof makeStyles>;

interface ViewProps {
  theme: PluginTheme;
  compact: boolean;
  /** Absent on the global screen: every workspace on this host. */
  workspaceId?: string;
  openAgent?: OpenAgent;
  /** On the global screen: switches to the card deck, shown on the Needs you view. */
  onShowCards?: () => void;
}

export function AsksView(props: ViewProps) {
  return props.workspaceId ? <WorkspaceAsks {...props} /> : <MainAsks {...props} />;
}

export const FILTERS: {
  id: QueueFilter;
  label: string;
  description: string;
  empty: string;
  /** The empty text while some host's asks aren't known: it must not say nothing waits. */
  emptyFromAnswered: string;
}[] = [
  {
    id: "needs_you",
    label: "Needs you",
    description: "Decisions and actions waiting on you.",
    empty: "Nothing waiting on you. In-progress work and other asks are in their own views.",
    emptyFromAnswered: "No asks for you from the hosts that answered.",
  },
  {
    id: "in_progress",
    label: "In progress",
    description: "Work agents are already handling.",
    empty: "No asks in progress.",
    emptyFromAnswered: "No asks in progress on the hosts that answered.",
  },
  {
    id: "other",
    label: "Other",
    description: "Asks from snoozed workspaces or linked to merged or closed PRs.",
    empty: "No other open asks.",
    emptyFromAnswered: "No other open asks on the hosts that answered.",
  },
];

/** A filter's empty text, which says what isn't known while any host can't be read. */
export function filterEmpty(filter: QueueFilter, unknown: readonly string[], category?: ScreenCategory): string {
  const item = FILTERS.find((candidate) => candidate.id === filter)!;
  if (filter !== "needs_you") return emptyText(item.empty, item.emptyFromAnswered, unknown);
  const elsewhere = elsewhereText(category);
  const usual = item.empty.replace(NOTHING_WAITING, nothingWaitingText(category));
  return emptyText(elsewhere ? `${usual} ${elsewhere}` : usual, item.emptyFromAnswered, unknown);
}

function filterDescription(filter: QueueFilter): string {
  return FILTERS.find((candidate) => candidate.id === filter)!.description;
}

function MainAsks({ theme, compact, openAgent, onShowCards }: ViewProps) {
  const styles = useMemo(() => makeStyles(theme, compact), [theme, compact]);
  const asks = useScreenAsks();
  const snoozed = asks.snoozed;
  const [filter, setFilter] = useState<QueueFilter>("needs_you");
  const queue = useMemo(
    () => askQueue(asks.asks, snoozed, asks.groupOf),
    [asks.asks, snoozed, asks.groupOf],
  );
  const open = useOpenAsk(queue[filter], asks.groupOf);

  if (asks.pending) return <Message styles={styles} text="Loading asks…" />;
  if (asks.error) return <Message styles={styles} text={`Could not load asks: ${asks.error}`} danger />;

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.queueContent}>
      <View style={styles.queueWidth}>
        <QueueFilters
          styles={styles}
          queue={queue}
          filter={filter}
          onSelect={(next) => {
            setFilter(next);
            open.close();
          }}
        >
          {onShowCards && filter === "needs_you" && queue.needs_you.length > 0 && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Go through them one card at a time"
              onPress={onShowCards}
              style={({ pressed }) => [styles.filter, pressed && styles.queuePressed]}
            >
              <Icon name="Layers" size={16} color={theme.colors.foregroundMuted} />
              <Text style={styles.filterText}>Cards</Text>
            </Pressable>
          )}
        </QueueFilters>
        <HostNotices notices={asks.notices} theme={theme} />
        <Text style={styles.queueDescription}>{filterDescription(filter)}</Text>
        {queue[filter].length === 0 ? (
          <View style={styles.queueEmpty}>
            <Icon
              name={filter === "needs_you" && asks.unknown.length === 0 ? "Check" : "MessageCircleQuestionMark"}
              size={20}
              color={theme.colors.foregroundMuted}
            />
            <Text style={styles.queueEmptyText}>{asks.checking ? CHECKING_TEXT : filterEmpty(filter, asks.unknown, asks.category)}</Text>
          </View>
        ) : (
          <View style={styles.queueList}>
            {queue[filter].map((ask) => (
              <QueueRow
                key={askKey(ask)}
                ask={ask}
                workspaceName={asks.workspaceName(ask)}
                snoozed={snoozed.has(snoozeKey(ask))}
                stale={asks.outOfDate(ask)}
                styles={styles}
                theme={theme}
                {...open.rowProps(ask)}
                openAgent={openAgent}
              />
            ))}
          </View>
        )}
      </View>
    </ScrollView>
  );
}

/** The Needs you / In progress / Other switch with each view's count; the category picker and `children` sit at its end. */
export function QueueFilters(props: {
  styles: Styles;
  queue: Record<QueueFilter, readonly Ask[]>;
  filter: QueueFilter;
  onSelect(filter: QueueFilter): void;
  children?: ReactNode;
}) {
  const { styles, queue, filter, onSelect } = props;
  return (
    <View style={styles.filters}>
      {FILTERS.map((item) => (
        <Pressable
          key={item.id}
          accessibilityRole="button"
          accessibilityLabel={`${item.label}, ${queue[item.id].length} asks`}
          accessibilityState={{ selected: filter === item.id }}
          onPress={() => onSelect(item.id)}
          style={({ pressed }) => [styles.filter, filter === item.id && styles.filterSelected, pressed && styles.queuePressed]}
        >
          <Text style={[styles.filterText, filter === item.id && styles.filterTextSelected]}>{item.label}</Text>
          <Text style={[styles.filterCount, filter === item.id && styles.filterTextSelected]}>{queue[item.id].length}</Text>
        </Pressable>
      ))}
      <View style={styles.filtersEnd}>
        <CategoryPicker />
        {props.children}
      </View>
    </View>
  );
}

function QueueRow(props: {
  ask: Ask;
  workspaceName: string;
  snoozed: boolean;
  stale: boolean;
  styles: Styles;
  theme: PluginTheme;
  expanded: boolean;
  reveal?: number;
  onToggle(): void;
  onAnswered?(): boolean | void;
  openAgent?: OpenAgent;
}) {
  const { ask, workspaceName, snoozed, stale, styles, theme, expanded } = props;
  const [hovered, setHovered] = useState(false);
  const onAnswered = useFoldInPlace(props.onAnswered, props.reveal);
  return (
    <View ref={onAnswered.ref} style={styles.queueItem}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${ask.title}, ${workspaceName}${hostSuffix(ask)}`}
        accessibilityHint="Show details and actions"
        accessibilityState={{ expanded }}
        onPress={props.onToggle}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        style={({ pressed }) => [
          styles.queueRow,
          (hovered || pressed || expanded) && styles.queuePressed,
        ]}
      >
        <View style={styles.queueIcon}>
          <Icon name={KIND_ICONS[ask.kind]} size={16} color={theme.colors.foregroundMuted} />
        </View>
        <View style={styles.queueText}>
          <Text style={styles.queueTitle}>{ask.title}</Text>
          <View style={styles.queueMeta}>
            <Text style={styles.queueWorkspace} numberOfLines={1}>
              {workspaceName}
            </Text>
            <AskIdText ask={ask} style={styles.id} />
            <Text style={styles.age}>{age(ask.updatedAt)}</Text>
            {ask.pr && <PrBadge pr={ask.pr} styles={styles} />}
            {snoozed && <Text style={styles.age}>Snoozed</Text>}
            {stale && <OutOfDate style={styles.orphaned} />}
            {ask.orphaned && <Text style={styles.orphaned}>Agent archived</Text>}
          </View>
        </View>
        <View style={styles.queueIcon}>
          <Icon
            name={expanded ? "ChevronUp" : "ChevronDown"}
            size={16}
            color={theme.colors.foregroundMuted}
          />
        </View>
      </Pressable>
      {expanded && (
        <View style={styles.queueDetail}>
          <AskDetail {...props} onAnswered={onAnswered.fold} />
        </View>
      )}
    </View>
  );
}

function WorkspaceAsks({ theme, compact, workspaceId, openAgent }: ViewProps) {
  const styles = useMemo(() => makeStyles(theme, compact), [theme, compact]);
  const asks = useAsks(workspaceId);
  const groups = useMemo(() => {
    const all = asks.data?.asks ?? [];
    return workspaceId ? [[workspaceId, all] as const] : [...groupBy(all, (ask) => ask.workspaceId)];
  }, [asks.data, workspaceId]);
  // The order rows render in: by workspace, then waiting before in progress.
  const rows = useMemo(() => groups.flatMap(([, items]) => statusOrder(items)), [groups]);
  const open = useOpenAsk(rows);

  if (asks.isPending) return <Message styles={styles} text="Loading asks…" />;
  if (asks.isError)
    return <Message styles={styles} text={`Could not load asks: ${asks.error.message}`} danger />;
  const all = asks.data.asks;
  if (all.length === 0)
    return (
      <Message
        styles={styles}
        text={workspaceId ? "Nothing waiting on you here." : "Nothing waiting on you."}
      />
    );

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      {groups.map(([groupId, items]) => (
        <View key={groupId} style={styles.group}>
          {!workspaceId && (
            <Text style={styles.workspace}>{asks.data.workspaceNames?.[groupId] ?? groupId}</Text>
          )}
          <StatusSections
            asks={items}
            styles={styles}
            renderRow={(ask) => (
              <AskRow
                key={askKey(ask)}
                ask={ask}
                styles={styles}
                theme={theme}
                {...open.rowProps(ask)}
                openAgent={openAgent}
              />
            )}
          />
        </View>
      ))}
    </ScrollView>
  );
}

const SECTIONS = ["open", "in_progress"] as const;

/** Asks in the order `StatusSections` draws them. */
function statusOrder(asks: readonly Ask[]): Ask[] {
  return SECTIONS.flatMap((status) => asks.filter((ask) => ask.status === status));
}

/**
 * One ask open at a time in a list of `rows` (in the order they render). Answering the open ask opens the next one
 * that waits on you and scrolls to it, so you can work down the list without tapping each row.
 */
function useOpenAsk(rows: readonly Ask[], groupOf?: GroupOf) {
  // `answered`: the ask whose answer opened this one.
  const [open, setOpen] = useState<{ key: string; answered?: string } | null>(null);
  // The answered ask keeps its slot until the refetch moves it out (closed, or to In progress), which shifts the
  // rows below it: the opened card scrolls to itself once more then.
  const answeredInSlot = rows.some((ask) => askKey(ask) === open?.answered && awaitsYou(ask));
  return {
    close: () => setOpen(null),
    rowProps: (ask: Ask) => {
      const key = askKey(ask);
      const expanded = open?.key === key;
      return {
        expanded,
        reveal: expanded && open.answered ? (answeredInSlot ? 1 : 2) : 0,
        onToggle: () => setOpen(expanded ? null : { key }),
        onAnswered: () => {
          const next = nextWaitingAsk(rows, ask, groupOf);
          setOpen(next ? { key: askKey(next), answered: key } : null);
          return next !== undefined;
        },
      };
    },
  };
}

/** Splits asks into what waits on the human and what the agent is already doing. */
function StatusSections({
  asks,
  styles,
  renderRow,
}: {
  asks: Ask[];
  styles: Styles;
  renderRow: (ask: Ask) => ReactNode;
}) {
  return (
    <>
      {SECTIONS.map((status) => {
        const rows = asks.filter((ask) => ask.status === status);
        if (rows.length === 0) return null;
        return (
          <View key={status} style={styles.section}>
            <Text style={styles.sectionTitle}>
              {status === "open" ? "NEEDS YOU" : "IN PROGRESS"}
            </Text>
            {rows.map(renderRow)}
          </View>
        );
      })}
    </>
  );
}

/** The workspace's asks, this agent's first, and a Refresh that asks this agent to bring its own up to date, for the composer pill's side panel. */
export function AgentAsks(props: {
  theme: PluginTheme;
  compact: boolean;
  workspaceId: string;
  agentId: string;
  openAgent?: OpenAgent;
}) {
  const { theme, compact, workspaceId, agentId, openAgent } = props;
  const styles = useMemo(() => makeStyles(theme, compact), [theme, compact]);
  const asks = useAsks(workspaceId);
  // This agent's asks first, the one it discusses included.
  const ordered = useMemo(() => {
    const own = (ask: Ask) => (ask.ownerAgentId === agentId || ask.discussionAgentId === agentId ? 0 : 1);
    return [...(asks.data?.asks ?? [])].sort((a, b) => own(a) - own(b));
  }, [asks.data, agentId]);
  const rows = useMemo(() => statusOrder(ordered), [ordered]);
  const open = useOpenAsk(rows);
  const refresh = useRpc(refreshAsks);
  const toast = useToast();
  const mutation = useMutation({
    mutationFn: () => refresh({ agentId }),
    onSuccess: ({ sent }) =>
      toast.show(
        sent
          ? "Asked the agent to update its asks."
          : "The agent will update its asks when its turn ends.",
      ),
    onError: (error) => toast.error(error instanceof Error ? error.message : String(error)),
  });

  // The host gives popovers and sheets a bounded canvas without a scroll view: scroll here. Mount
  // the scroll view while loading too: a compact sheet sized to the loading text often misses one
  // that appears later and stays that small.
  return (
    <View style={styles.popoverFrame}>
      <ScrollView style={styles.popoverFrame} contentContainerStyle={styles.popover}>
        {asks.isPending ? (
          <Text style={styles.muted}>Loading asks…</Text>
        ) : asks.isError ? (
          <Text style={styles.danger}>Could not load asks: {asks.error.message}</Text>
        ) : (
          <>
            {ordered.length === 0 && <Text style={styles.muted}>No open asks in this workspace.</Text>}
            <StatusSections
              asks={ordered}
              styles={styles}
              renderRow={(ask) => (
                <AskRow
                  key={askKey(ask)}
                  ask={ask}
                  styles={styles}
                  theme={theme}
                  {...open.rowProps(ask)}
                  openAgent={openAgent}
                  viewingAgentId={agentId}
                />
              )}
            />
            <View style={styles.buttons}>
              <Button
                styles={styles}
                label={mutation.isPending ? "Asking…" : "Refresh asks"}
                disabled={mutation.isPending}
                onPress={() => mutation.mutate()}
              />
            </View>
          </>
        )}
      </ScrollView>
    </View>
  );
}

/**
 * An ask shown in the agent chat where the agent created, updated or resolved it.
 * The card of the agent's latest call on the ask is live: open asks start expanded, with their buttons first (the chat
 * around it already explains the ask), then the body, folded if the setting says so. Older cards show the ask as their
 * call left it, read-only and folded, so scrolling back reads as history.
 */
export function AskCard(
  props: {
    theme: PluginTheme;
    compact: boolean;
    agentId: string;
    openAgent?: OpenAgent;
  } & AskCardData,
) {
  const { theme, compact, agentId, askId, verb, call, openAgent } = props;
  const styles = useMemo(() => makeStyles(theme, compact), [theme, compact]);
  const workspaceId = useAgent(agentId, (agent) => agent.workspaceId);
  // Every card in a chat shares this one query, so a long chat still polls once.
  const asks = useAsks(workspaceId ?? undefined, true);
  // An explainer's calls on the ask it discusses name that ask, which lives in another workspace (see service.find).
  const ask =
    (verb !== "create"
      ? asks.data?.asks.find((candidate) => candidate.discussionAgentId === agentId && candidate.id === askId)
      : undefined) ??
    asks.data?.asks.find((candidate) => candidate.workspaceId === workspaceId && candidate.id === askId);
  // Asks from before lastCall existed have none: every card on them stays live, as they always were.
  // Closed asks need nothing more from the human, so their latest card reads as history too.
  const live = ask && (!ask.lastCall || ask.lastCall === call) && (ask.status === "open" || ask.status === "in_progress");
  const [toggled, setToggled] = useState<boolean | null>(null);
  const expanded = toggled ?? (live ? ask.status === "open" : false);
  const settings = useSettings(displaySettings);

  const loaded = workspaceId && !asks.isPending;
  return (
    <View style={styles.inline}>
      {live ? (
        <AskRow
          ask={ask}
          styles={styles}
          theme={theme}
          expanded={expanded}
          onToggle={() => setToggled(!expanded)}
          onAnswered={() => setToggled(false)}
          openAgent={openAgent}
          viewingAgentId={agentId}
          foldBody={settings.status === "ready" && settings.values.foldChatBodies}
          quiet={ask.status !== "open"}
        />
      ) : loaded ? (
        <EventRow
          {...props}
          current={ask}
          deleted={asks.isSuccess && !ask}
          styles={styles}
          expanded={expanded}
          onToggle={() => setToggled(!expanded)}
        />
      ) : (
        <Text style={styles.muted}>{askId} (loading…)</Text>
      )}
    </View>
  );
}

/** What the update set: "options, status → in progress". */
function changeSummary(card: AskCardData): string {
  return card.changed
    .map((field) => (field === "status" && card.snapshot.status ? `status → ${card.snapshot.status.replace("_", " ")}` : field))
    .join(", ");
}

/** What one agent call did to the ask: "Asked", "Updated options, status → in progress", "Marked done · chose “Merge”". */
function eventSummary(card: AskCardData): string {
  const { verb, snapshot } = card;
  if (verb === "create") return "Asked";
  if (verb === "update") {
    const changes = changeSummary(card);
    return changes ? `Updated ${changes}` : "Updated";
  }
  const closed = snapshot.status === "dropped" ? "Dropped" : snapshot.status === "done" ? "Marked done" : "Resolved";
  return snapshot.choice ? `${closed} · chose “${snapshot.choice}”` : closed;
}

/**
 * One past agent call on an ask, as history: what the call did, then the ask's title. Expanded, it shows what the call
 * set (a create's body and options, an update's new values, a resolve's note), read-only.
 */
function EventRow(
  props: AskCardData & {
    theme: PluginTheme;
    current: Ask | undefined;
    /** The ask no longer exists; the row is all that is left of it. */
    deleted: boolean;
    styles: Styles;
    expanded: boolean;
    onToggle(): void;
  },
) {
  const { askId, snapshot, current, deleted, styles, theme, expanded } = props;
  const kind = snapshot.kind ?? current?.kind;
  const title = snapshot.title ?? current?.title ?? askId;
  const event = eventSummary(props);
  const hasDetail = Boolean(snapshot.note || snapshot.body?.trim() || snapshot.actions?.length || snapshot.links?.length);
  return (
    <View style={[styles.card, styles.quiet]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${askId}: ${event}: ${title}${deleted ? ", since deleted" : ""}`}
        accessibilityState={{ expanded }}
        disabled={!hasDetail}
        onPress={props.onToggle}
        style={styles.row}
      >
        {kind && <Icon name={KIND_ICONS[kind]} size={16} color={theme.colors.foregroundMuted} />}
        <Text style={styles.id}>{askId}</Text>
        <Text style={styles.title} numberOfLines={expanded ? undefined : 1}>
          {event}
          <Text style={styles.muted}> — {title}</Text>
        </Text>
        {deleted && <Text style={[styles.badge, styles.muted]}>deleted</Text>}
      </Pressable>
      {expanded && hasDetail && (
        <View style={styles.detail}>
          {snapshot.note ? <Text style={styles.muted}>{snapshot.note}</Text> : null}
          {snapshot.body?.trim() ? <Markdown>{snapshot.body}</Markdown> : null}
          {snapshot.actions?.length ? (
            <View style={styles.chips}>
              {snapshot.actions.map((action, index) => (
                <Text key={index} style={[styles.badge, styles.muted]}>
                  {action.label}
                  {action.recommended ? " ★" : ""}
                </Text>
              ))}
            </View>
          ) : null}
          {snapshot.links?.map((link) =>
            isFileUrl(link.url) ? (
              <FileLink key={link.url} ask={current} link={link} />
            ) : (
              <Link key={link.url} url={link.url}>
                <Text style={styles.link}>{link.label} ↗</Text>
              </Link>
            ),
          )}
        </View>
      )}
    </View>
  );
}

/**
 * One waiting ask in the host's Overview, the same row the Asks panel shows, so it can be answered there.
 * Every entry shares the workspace's asks query, so a list of them polls once.
 */
export function WorkspaceAskEntry(props: {
  theme: PluginTheme;
  compact: boolean;
  workspaceId: string;
  askId: string;
  defaultExpanded: boolean;
  /** Host-owned open state, when the host keeps one entry open at a time. */
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  openAgent?: OpenAgent;
  /** Set by the host for an ask in progress that nothing moves; its facts line turns to the warning tone. */
  nothingMoving?: boolean;
}) {
  const { theme, compact, workspaceId, askId, defaultExpanded, onExpandedChange, openAgent } = props;
  const styles = useMemo(() => makeStyles(theme, compact), [theme, compact]);
  const asks = useAsks(workspaceId);
  const [localExpanded, setLocalExpanded] = useState(defaultExpanded);
  const expanded = props.expanded ?? localExpanded;
  const setExpanded = props.expanded === undefined ? setLocalExpanded : onExpandedChange;
  // The workspace's own ask first; else the one it explains.
  const ask =
    asks.data?.asks.find((candidate) => candidate.workspaceId === workspaceId && candidate.id === askId) ??
    asks.data?.asks.find((candidate) => candidate.id === askId);
  if (!ask) return null;
  if (ask.status === "in_progress")
    return (
      <InProgressAskRow
        ask={ask}
        styles={styles}
        theme={theme}
        expanded={expanded}
        nothingMoving={props.nothingMoving ?? false}
        onToggle={() => setExpanded?.(!expanded)}
        onTakenBack={() => setExpanded?.(false)}
        openAgent={openAgent}
      />
    );
  return (
    <AskRow
      ask={ask}
      styles={styles}
      theme={theme}
      expanded={expanded}
      onToggle={() => setExpanded?.(!expanded)}
      // A host that owns the open state opens the next waiting move once this ask leaves Your move; closing it here
      // would tell the host the human closed it, and nothing would open.
      onAnswered={props.expanded === undefined ? () => setLocalExpanded(false) : undefined}
      openAgent={openAgent}
    />
  );
}

/** About three lines of body before "More". */
const BODY_PREVIEW_HEIGHT = 64;

/**
 * An ask its agent holds, in the Overview's In progress: what it waits on and how long it sat. Open, it shows the
 * start of the body, a facts line, the links, and the human's ways in: take it over, remind the agent, show the chat.
 */
function InProgressAskRow(props: {
  ask: Ask;
  styles: Styles;
  theme: PluginTheme;
  expanded: boolean;
  nothingMoving: boolean;
  onToggle(): void;
  onTakenBack(): void;
  openAgent?: OpenAgent;
}) {
  const { ask, styles, theme, expanded, nothingMoving } = props;
  const waiting = waitingOnOf(ask);
  const toneColor = (tone: WaitTone) =>
    ({ success: theme.colors.statusSuccess, warning: theme.colors.statusWarning, danger: theme.colors.statusDanger, muted: theme.colors.foregroundMuted })[tone];
  const word = nothingMoving ? { text: "nothing moving", tone: "warning" as const } : waiting;
  return (
    <View style={[styles.card, expanded && styles.cardExpanded]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${ask.id}: ${ask.title}`}
        accessibilityState={{ expanded }}
        onPress={props.onToggle}
        style={styles.row}
      >
        <Icon name="MessageCircleQuestionMark" size={16} color={theme.colors.foregroundMuted} />
        <Text style={styles.title} numberOfLines={expanded ? undefined : 1}>
          {ask.title}
        </Text>
        <Text style={styles.age} numberOfLines={1}>
          {word && <Text style={{ color: toneColor(word.tone) }}>{word.text} · </Text>}
          {age(ask.updatedAt)}
        </Text>
        <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={14} color={theme.colors.foregroundMuted} />
      </Pressable>
      {expanded && <InProgressDetail {...props} waiting={waiting} warn={nothingMoving || Boolean(ask.orphaned)} />}
    </View>
  );
}

function InProgressDetail({
  ask,
  styles,
  theme,
  nothingMoving,
  waiting,
  warn,
  onTakenBack,
  openAgent,
}: {
  ask: Ask;
  styles: Styles;
  theme: PluginTheme;
  nothingMoving: boolean;
  waiting: WaitingOn | undefined;
  warn: boolean;
  onTakenBack(): void;
  openAgent?: OpenAgent;
}) {
  const calls = useAskCalls();
  const openPr = useContext(OpenPrContext);
  const queryClient = useQueryClient();
  const toast = useToast();
  const [bodyOpened, setBodyOpened] = useState(false);
  const [bodyHeight, setBodyHeight] = useState(0);
  const undoToast = useUndoToast();
  const mutation = useMutation({
    mutationFn: (verb: "reopen" | "remind") => calls.act(ask, { verb }),
    // An answer is sent once: a retry could act twice.
    retry: false,
    onSuccess: ({ notified, ask: after }, verb) => {
      if (verb === "reopen") onTakenBack();
      undoToast(ask, verb, { notified, after });
      afterAnswer(ask, queryClient);
    },
    // `useAskCalls` already locked the ask when the outcome is unknown; this only says so.
    onError: (error) => showFailure(toast, failureOf(ask, error)),
  });
  // Reminded until the owner changes the ask or ends a turn without moving it (`canRemind`): then the human may remind again.
  const reminded = canRemind(ask) ? undefined : ask.remindedAt;
  const facts = [
    ask.orphaned ? "Agent archived" : "",
    waiting?.line ?? "",
    nothingMoving ? "nothing moving" : "",
    ask.takenAt ? `taken ${ago(ask.takenAt)}` : "",
    `last moved ${ago(ask.updatedAt)}`,
  ].filter(Boolean);
  const factsLine = facts.join(" · ");
  const body = ask.body?.trim();
  const clipped = !bodyOpened && bodyHeight > BODY_PREVIEW_HEIGHT;
  return (
    <View style={styles.detail}>
      {body ? (
        <View>
          <View style={bodyOpened ? undefined : { maxHeight: BODY_PREVIEW_HEIGHT, overflow: "hidden" }}>
            <View onLayout={(event) => setBodyHeight(event.nativeEvent.layout.height)}>
              <AskMarkdown ask={ask}>{body}</AskMarkdown>
            </View>
          </View>
          {(clipped || bodyOpened) && (
            <Pressable accessibilityRole="button" onPress={() => setBodyOpened(!bodyOpened)} style={{ alignSelf: "flex-start" }}>
              <Text style={styles.link}>{bodyOpened ? "Less" : "More"}</Text>
            </Pressable>
          )}
        </View>
      ) : null}
      <Text style={[styles.prDetail, warn && { color: theme.colors.statusWarning }]}>
        {factsLine.charAt(0).toUpperCase() + factsLine.slice(1)}
      </Text>
      {ask.links.length > 0 && (
        <View style={styles.chips}>
          {ask.links.map((link) => {
            if (isFileUrl(link.url)) return <FileLink key={link.url} ask={ask} link={link} />;
            const pr = openPr && prPreviewOf(link.url);
            return (
              <Link
                key={link.url}
                url={link.url}
                accessibilityHint={pr ? "Opens in Inbox" : undefined}
                onPress={pr ? () => openPr(pr) : undefined}
                style={[styles.chip, styles.linkChip]}
              >
                <Icon name={prLinkOf(link.url) ? "GitPullRequest" : "Link"} size={12} color={theme.colors.foregroundMuted} />
                <Text style={[styles.chipText, { color: theme.colors.foreground }]} numberOfLines={1}>
                  {link.label}
                  {pr ? "" : " ↗"}
                </Text>
              </Link>
            );
          })}
        </View>
      )}
      <View style={styles.buttons}>
        <Button styles={styles} label="Take over" disabled={mutation.isPending} onPress={() => mutation.mutate("reopen")} />
        {ask.orphaned ? null : reminded ? (
          <View style={styles.reminded}>
            <Icon name="Check" size={14} color={theme.colors.foregroundMuted} />
            <Text style={styles.muted}>Reminded {ago(reminded)}</Text>
          </View>
        ) : (
          <Button styles={styles} label="Remind agent" disabled={mutation.isPending} onPress={() => mutation.mutate("remind")} />
        )}
        {openAgent && (
          <Button
            styles={styles}
            label="Show in chat"
            onPress={() => calls.showInChat(ask, openAgent)}
          />
        )}
      </View>
    </View>
  );
}

/**
 * Folds an answered card and scrolls back to it: folding a long card leaves the sheet's scroll offset past
 * it, below the next ask. The card still sits in its slot when the scroll lands; the refetch then moves it to
 * In progress and the next waiting ask takes that slot. When the list opened another ask instead (`fold` returns
 * true), that ask scrolls to itself: a card scrolls to itself whenever its non-zero `revealPass` changes.
 */
function useFoldInPlace(fold?: () => boolean | void, revealPass = 0) {
  const ref = useRef<View>(null);
  const reveal = useRevealInScroll();
  useEffect(() => {
    if (revealPass) reveal(ref.current);
  }, [revealPass, reveal]);
  return {
    ref,
    fold: () => {
      if (fold?.() !== true) reveal(ref.current);
    },
  };
}

function AskRow(props: {
  ask: Ask;
  styles: Styles;
  theme: PluginTheme;
  expanded: boolean;
  /** Non-zero scrolls to the card, and each new value scrolls again: the list opened it after you answered another. */
  reveal?: number;
  onToggle(): void;
  /** Returns true when the list opened another ask, which then scrolls to itself. */
  onAnswered?(): boolean | void;
  openAgent?: OpenAgent;
  /** The agent whose chat this is shown in, so "Show in chat" does not point at itself. */
  viewingAgentId?: string;
  foldBody?: boolean;
  /** In the chat, for an ask that is not waiting on the human: drawn flat so it does not compete with ones that are. */
  quiet?: boolean;
}) {
  const { ask, styles, theme, expanded } = props;
  const onAnswered = useFoldInPlace(props.onAnswered, props.reveal);
  return (
    <View ref={onAnswered.ref} style={[styles.card, props.quiet ? styles.quiet : expanded && styles.cardExpanded]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${ask.id}: ${ask.title}`}
        onPress={props.onToggle}
        style={styles.row}
      >
        <Icon name={KIND_ICONS[ask.kind]} size={16} color={theme.colors.foregroundMuted} />
        <Text style={styles.id}>{ask.id}</Text>
        <Text style={styles.title} numberOfLines={expanded ? undefined : 1}>
          {ask.title}
        </Text>
        {ask.pr && <PrBadge pr={ask.pr} styles={styles} />}
        {ask.orphaned && <Text style={styles.orphaned}>orphaned</Text>}
        <Text style={styles.age}>{age(ask.updatedAt)}</Text>
      </Pressable>
      {expanded && <AskDetail {...props} onAnswered={onAnswered.fold} />}
    </View>
  );
}

export type Answer = ReturnType<typeof useAnswer>;

/**
 * The human's answer to one ask: the reply draft and the act that sends it with the note, then the Undo toast.
 * Shared by the ask's detail and the card deck's swipe, so both send the same thing.
 */
export function useAnswer(ask: Ask, onAnswered?: () => void) {
  const calls = useAskCalls();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [note, setNote] = useDraft(ask.workspaceId, ask.id, hostOf(ask)?.serverId);
  // Held in memory only, unlike the text: a draft store of images would outgrow what it is for.
  const [images, setImages] = useState<AskImage[]>([]);
  const undoToast = useUndoToast();
  const queuedToast = useQueuedToast();
  const host = useAskHostState(ask);
  const mutation = useMutation({
    mutationFn: async (input: { verb: "action" | "done" | "drop" | "reply"; actionId?: string }) => {
      const answer = { note, ...(images.length ? { images } : {}), ...input };
      // Decided against the store at the tap: a host that can't be read now gets the answer when it is back.
      if (hostOf(ask) && hostStore().isStale(ask)) return { queued: hostStore().queue(ask, answer) };
      return { sent: await calls.act(ask, answer) };
    },
    // An answer is sent once: a retry could act twice.
    retry: false,
    onSuccess: (result, { verb, actionId }) => {
      if (result.sent) undoToast(ask, verb, { actionId, note, notified: result.sent.notified, after: result.sent.ask });
      else queuedToast(ask, result.queued);
      setNote("");
      setImages([]);
      onAnswered?.();
      if (result.sent) afterAnswer(ask, queryClient);
    },
    // The text stays in the box either way. On an unknown outcome `useAskCalls` locked the ask until a read settles
    // it or the human confirms they checked.
    onError: (error) => showFailure(toast, failureOf(ask, error)),
  });
  /** An answer waits for the host, is being confirmed, or its outcome is still unknown: nothing more may be sent. */
  const locked = host.locked;
  const attach = (incoming: AskImage[]) => {
    if (!incoming.length) return;
    const added = addImages(images, incoming);
    setImages(added.images);
    const skipped = skippedText(added);
    if (skipped) toast.show(skipped, { variant: "warning" });
  };
  const removeImage = (index: number) => setImages(images.filter((_, at) => at !== index));
  const canReply = Boolean(note.trim()) || images.length > 0;
  /** Sends the text and images as a reply, when there is something to send and nothing blocks it. */
  const reply = () => {
    if (!mutation.isPending && !locked && canReply) mutation.mutate({ verb: "reply" });
  };
  return { note, setNote, images, attach, removeImage, canReply, reply, mutation, locked, host };
}

function AskDetail(props: Omit<AskDetailProps, "answer"> & { onAnswered?(): void }) {
  const answer = useAnswer(props.ask, props.onAnswered);
  return <AskDetailBody {...props} answer={answer} />;
}

interface AskDetailProps {
  ask: Ask;
  styles: Styles;
  theme: PluginTheme;
  openAgent?: OpenAgent;
  viewingAgentId?: string;
  /** Keep the body behind a "Details" link. */
  foldBody?: boolean;
  answer: Answer;
  /** Lets a keyboard shortcut put the cursor in the reply field. */
  replyRef?: Ref<ComponentRef<typeof TextInput>>;
  /** The card deck draws the reply field itself, pinned under the card's scrolling body. */
  replyOutside?: boolean;
  /** A button drawn outside the detail (the deck's bottom bar), left out of the row here. */
  omitActionId?: string;
}

/** An ask's body, links, PR state, buttons, menu and reply field, answering through `answer`. */
export function AskDetailBody({
  ask,
  styles,
  theme,
  openAgent,
  viewingAgentId,
  foldBody = false,
  answer,
  replyRef,
  replyOutside = false,
  omitActionId,
}: AskDetailProps) {
  const openPr = useContext(OpenPrContext);
  const queryClient = useQueryClient();
  const toast = useToast();
  const { note, setNote, mutation } = answer;
  const [bodyOpened, setBodyOpened] = useState(false);
  const bodyShown = !foldBody || bodyOpened;
  const calls = useAskCalls();
  // Agent ids belong to a host: an ask from another host opens its agents there.
  const serverId = hostOf(ask)?.serverId;
  const discussion = useMutation({
    mutationFn: () => calls.discuss(ask, note),
    retry: false,
    onSuccess: ({ agentId }) => {
      setNote("");
      afterAnswer(ask, queryClient);
      openAgent?.(agentId, undefined, serverId);
    },
    onError: (error) => showFailure(toast, failureOf(ask, error)),
  });
  const { locked, host } = answer;
  const busy = mutation.isPending || discussion.isPending || locked;
  const press = (action: Action) => {
    if (action.kind === "open" && action.url) return openLink(action.url);
    mutation.mutate({ verb: "action", actionId: action.id });
  };
  const reply = () => {
    if (!discussion.isPending) answer.reply();
  };

  const closed = ask.status === "done" || ask.status === "dropped";
  const continueOnHost = () => {
    forkAgentInNewWorkspace?.({
      serverId,
      agentId: ask.ownerAgentId,
      prompt: continuePrompt(ask, serverId ? hostLabel(serverId) : undefined),
      // Runs once the human starts the agent, after this card may be gone.
      onStarted: (started) => {
        const toHost = hostLabel(started.serverId);
        calls.act(ask, { verb: "done", note: movedNote(started, toHost) }).then(
          () => {
            toast.show(`${askName(ask)} moved to ${toHost}`);
            afterAnswer(ask, queryClient);
          },
          (error) => showFailure(toast, failureOf(ask, error)),
        );
      },
    }).catch((error) => showFailure(toast, failureOf(ask, error)));
  };
  const menuItems: MenuEntry[] = [
    ...(closed
      ? []
      : [{ id: "done", label: "Mark done", icon: "CircleCheck", onSelect: () => mutation.mutate({ verb: "done" }) }]),
    // An ask you already answered has nothing left to settle: only its live discussion reopens.
    ...(ask.orphaned || !(ask.status === "open" || ask.discussionAgentId)
      ? []
      : [
          {
            id: "discuss",
            label: ask.discussionAgentId ? "Open discussion" : "Discuss",
            icon: "MessagesSquare",
            onSelect: () => discussion.mutate(),
          },
        ]),
    // Hands this ask to an agent the human starts elsewhere, with this agent's chat; the ask closes as moved and the asking agent keeps the rest of its workspace.
    ...(forkAgentInNewWorkspace && !closed && !ask.orphaned
      ? [{ id: "continue", label: "Fork in a new workspace…", icon: "GitFork", onSelect: () => continueOnHost() }]
      : []),
    ...(openAgent && ask.ownerAgentId !== viewingAgentId
      ? [{ id: "chat", label: "Show in chat", icon: "MessageSquare", onSelect: () => calls.showInChat(ask, openAgent) }]
      : []),
    ...(closed
      ? []
      : [
          { id: "sep", separator: true as const },
          {
            id: "drop",
            label: "Drop ask",
            icon: "CircleX",
            destructive: true,
            onSelect: () => mutation.mutate({ verb: "drop" }),
          },
        ]),
  ];
  // An ask from a host that can't be read now keeps the moves that can wait for the host: its buttons, reply, Mark
  // done and Drop. Discuss, forking and its chat need the host there and then.
  const menuShown = host.stale ? menuItems.filter((item) => item.id === "done" || item.id === "sep" || item.id === "drop") : menuItems;
  const menu = menuShown.length > 0 && <MoreMenu items={menuShown} disabled={busy} styles={styles} />;
  const actions = ask.status === "open" ? ask.actions.filter((action) => action.id !== omitActionId) : [];

  return (
    <View style={styles.detail}>
      {host.stale && !host.catchingUp && !host.queued && (
        <Text style={styles.orphaned}>
          {host.readAt ? `As read at ${clock(host.readAt)}. ` : ""}An answer waits here until {host.label} is back.
        </Text>
      )}
      {host.queued && (
        <View style={styles.unknownRow}>
          <Text accessibilityLiveRegion="polite" style={[styles.muted, styles.unknownText]}>
            Waiting for {host.label}: you {host.queued.what ?? "answered"}. It is sent once {host.label} is back, if the
            ask hasn't changed.
          </Text>
          <Button styles={styles} label="Take back" onPress={() => hostStore().cancelQueued(askKey(ask))} />
        </View>
      )}
      {host.confirming && !host.unknown && (
        <Text accessibilityLiveRegion="polite" style={styles.muted}>
          Sent to {host.label}. It can be answered again once {host.label} confirms it.
        </Text>
      )}
      {host.unknown && host.unknown.phase !== "watching" && (
        <View style={styles.unknownRow}>
          <Text accessibilityLiveRegion="polite" style={[styles.orphaned, styles.unknownText]}>
            {settlementText(host.unknown.phase, host.label ?? "")}
          </Text>
          {/* Never a resend: this only unlocks the card after the human looked. Not offered before a read. */}
          {host.unknown.phase !== "pending" && !host.stale && (
            <Button styles={styles} label="I've checked" onPress={() => hostStore().confirmChecked(askKey(ask))} />
          )}
        </View>
      )}
      {ask.status !== "open" && ask.outcome && <OutcomeLine ask={ask} styles={styles} />}
      {ask.orphaned && (
        <Text style={styles.orphaned}>
          The agent that raised this is archived. Closing it here notifies nobody.
        </Text>
      )}
      {foldBody && ask.body?.trim() ? (
        <Pressable accessibilityRole="button" onPress={() => setBodyOpened(!bodyOpened)}>
          <Text style={styles.link}>{bodyOpened ? "Hide details" : "Details"}</Text>
        </Pressable>
      ) : null}
      {bodyShown && ask.body?.trim() ? <AskMarkdown ask={ask}>{ask.body}</AskMarkdown> : null}
      {ask.links.map((link) => {
        if (isFileUrl(link.url)) return <FileLink key={link.url} ask={ask} link={link} />;
        const pr = openPr && prPreviewOf(link.url);
        return pr ? (
          <InboxLink key={link.url} url={link.url} onPress={() => openPr(pr)}>
            <Text style={styles.link}>{link.label}</Text>
          </InboxLink>
        ) : (
          <Link key={link.url} url={link.url}>
            <Text style={styles.link}>{link.label} ↗</Text>
          </Link>
        );
      })}
      {ask.pr &&
        (openPr ? (
          <InboxLink url={ask.pr.url} onPress={() => openPr(ask.pr!.url)}>
            <PrDetail pr={ask.pr} styles={styles} />
          </InboxLink>
        ) : (
          <PrDetail pr={ask.pr} styles={styles} />
        ))}
      {ask.pr?.deployments?.length ? <Deployments deployments={ask.pr.deployments} styles={styles} /> : null}
      {ask.discussionWorkspaceId &&
        ask.discussionAgentId &&
        ask.discussionAgentId !== viewingAgentId &&
        ask.status !== "done" &&
        ask.status !== "dropped" && (
        <DiscussedIn ask={ask} styles={styles} open={openAgent && !host.stale ? (agentId) => openAgent(agentId, undefined, serverId) : undefined} />
      )}
      {actions.length > 0 && (
        <View style={styles.actionRow}>
          <View style={styles.buttons}>
            {actions.map((action) => (
              <Button
                key={action.id}
                styles={styles}
                primary={action.recommended}
                disabled={busy}
                label={`${action.label}${action.kind === "open" ? " ↗" : ""}`}
                onPress={() => press(action)}
              />
            ))}
          </View>
          {menu}
        </View>
      )}
      {!replyOutside && (
        <View style={styles.replyRow}>
          <ReplyField
            note={note}
            setNote={setNote}
            images={answer.images}
            onAddImages={answer.attach}
            onRemoveImage={answer.removeImage}
            busy={busy}
            onSend={reply}
            autocompleteAgent={replyAgent(ask, host.stale)}
            styles={styles}
            theme={theme}
            replyRef={replyRef}
          />
          {actions.length === 0 && menu}
        </View>
      )}
      {replyOutside && actions.length === 0 && menu ? <View style={styles.menuRow}>{menu}</View> : null}
    </View>
  );
}

/**
 * The reply box: grows with its text, Enter sends on web, a send button once there is text or an image. `trailing`
 * sits inside it, at the right. With `onAddImages`, pasted images and (where the host has a picker) picked ones show
 * as thumbnails above it.
 */
export function ReplyField(props: {
  note: string;
  setNote(note: string): void;
  images?: AskImage[];
  onAddImages?(images: AskImage[]): void;
  onRemoveImage?(index: number): void;
  busy: boolean;
  onSend(): void;
  /** Who reads the reply: typing `/` offers that agent's skills, as its chat does. */
  autocompleteAgent?: AutocompleteAgent;
  styles: Styles;
  theme: PluginTheme;
  replyRef?: Ref<ComponentRef<typeof TextInput>>;
  placeholder?: string;
  /** Extra style for the field, e.g. the deck's rounded one. */
  inputStyle?: object;
  /** Shown at the field's right while it is empty (the deck's mic). */
  trailing?: ReactNode;
}) {
  const { note, setNote, busy, onSend, styles, theme, onAddImages } = props;
  const images = props.images ?? [];
  const picker = useOptionalImagePicker();
  const toast = useToast();
  const pick = () =>
    void picker!.pickImages().then(
      (picked) => onAddImages!(picked),
      (error: unknown) => toast.error(error instanceof Error ? error.message : String(error)),
    );
  // One line when empty, then the field follows its text up to about six lines and scrolls.
  // The height comes from a hidden copy of the text at the field's width. The field's own
  // content size can't be used: on web it is the textarea's scroll height, which never drops
  // below the field's current height, so the field grew on every keystroke and never shrank.
  const [textHeight, setTextHeight] = useState(0);
  const inputHeight = Math.min(132, Math.max(36, Math.ceil(textHeight)));
  // Scroll (the field's default) only past the cap: a classic scrollbar narrows the field, so its text wraps
  // onto more lines than the measuring copy and the last line gets cut off.
  const inputOverflow = textHeight > 132 ? undefined : "hidden";
  // Once the field scrolls, keep the send button clear of its scrollbar. Paseo styles web scrollbars
  // `thin` (11px in Chromium); native scrollbars overlay the text, so the button stays put there.
  const sendRight = Platform.OS === "web" && inputOverflow === undefined ? 15 : 4;
  return (
    <View style={styles.replyBox}>
      {images.length > 0 && (
        <View style={styles.thumbs}>
          {images.map((image, index) => (
            <View key={`${index}-${image.data.length}`} style={styles.thumb}>
              <Image source={{ uri: imageUri(image) }} style={styles.thumbImage} accessibilityLabel={`Image ${index + 1}`} />
              {props.onRemoveImage && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Remove image ${index + 1}`}
                  disabled={busy}
                  onPress={() => props.onRemoveImage!(index)}
                  hitSlop={6}
                  style={styles.thumbRemove}
                >
                  <Icon name="X" size={10} color={theme.colors.foreground} />
                </Pressable>
              )}
            </View>
          ))}
        </View>
      )}
      <View style={styles.replyLine}>
        {picker && onAddImages && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Attach images"
            disabled={busy}
            onPress={pick}
            style={[styles.attach, busy && styles.buttonDisabled]}
          >
            <Icon name="ImagePlus" size={16} color={theme.colors.foregroundMuted} />
          </Pressable>
        )}
        <View style={styles.replyField}>
          <Text
            accessible={false}
            aria-hidden
            pointerEvents="none"
            style={[styles.input, props.inputStyle, styles.inputMeasure]}
            onLayout={(event) => setTextHeight(event.nativeEvent.layout.height)}
          >
            {`${note}\u200b`}
          </Text>
          <ReplyTextInput
            ref={props.replyRef}
            value={note}
            onChangeText={setNote}
            onPasteImages={onAddImages}
            autocompleteAgent={props.autocompleteAgent}
            placeholder={props.placeholder ?? "Reply to the agent…"}
            placeholderTextColor={styles.placeholder.color}
            style={[styles.input, props.inputStyle, { height: inputHeight, overflow: inputOverflow }]}
            multiline
            numberOfLines={1}
            onKeyPress={(event) => {
              // Desktop/web: Enter sends the reply, Shift+Enter adds a line. Native keeps Return as newline.
              const e = event.nativeEvent as typeof event.nativeEvent & {
                shiftKey?: boolean;
                isComposing?: boolean;
              };
              if (Platform.OS !== "web" || e.key !== "Enter" || e.shiftKey || e.isComposing) return;
              event.preventDefault();
              onSend();
            }}
          />
          {note.trim() || images.length ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Send reply"
              disabled={busy}
              onPress={onSend}
              style={[styles.send, { right: sendRight }]}
            >
              <Icon name="SendHorizontal" size={16} color={theme.colors.accentForeground} />
            </Pressable>
          ) : props.trailing ? (
            <View style={[styles.trailing, { right: sendRight }]}>{props.trailing}</View>
          ) : null}
        </View>
      </View>
    </View>
  );
}

/** Where the ask is being explained; opens the explainer's chat, in its own workspace. */
function DiscussedIn({ ask, styles, open }: { ask: Ask; styles: Styles; open?: (agentId: string) => void }) {
  const label = `Being discussed in ${discussionTitle(ask)}`;
  if (!open) return <Text style={styles.prDetail}>{label}</Text>;
  return (
    <Pressable accessibilityRole="link" onPress={() => open(ask.discussionAgentId!)}>
      <Text style={styles.link}>{label} →</Text>
    </Pressable>
  );
}

/** What happened to an ask that no longer waits on you: "You chose QA-approve + merge · 2m ago". */
function OutcomeLine({ ask, styles }: { ask: Ask; styles: Styles }) {
  const { outcome } = ask;
  if (!outcome) return null;
  const who = outcome.by === "human" ? "You" : "The agent";
  const what = outcome.label
    ? `${who} chose “${outcome.label}”`
    : ask.status === "dropped"
      ? `Dropped by ${who === "You" ? "you" : "the agent"}`
      : ask.status === "done"
        ? `Marked done by ${who === "You" ? "you" : "the agent"}`
        : `${who} answered`;
  return (
    <Text style={styles.muted}>
      {what}
      {outcome.note ? `: ${outcome.note}` : ""} · {age(outcome.at)} ago
    </Text>
  );
}

const PR_STATE: Record<PrState["state"], string> = {
  OPEN: "open",
  MERGED: "merged",
  CLOSED: "closed",
};
const CHECKS: Record<PrState["checks"], string> = {
  passing: "checks ✓",
  failing: "checks ✗",
  pending: "checks …",
  none: "",
};

export function PrBadge({ pr, styles }: { pr: PrState; styles: Styles }) {
  const tone =
    pr.state === "CLOSED" || pr.checks === "failing"
      ? styles.bad
      : pr.state === "MERGED" || pr.checks === "passing"
        ? styles.good
        : styles.muted;
  const label =
    pr.state === "OPEN" ? (pr.isDraft ? "draft" : CHECKS[pr.checks] || "open") : PR_STATE[pr.state];
  return <Text style={[styles.badge, tone]}>{label}</Text>;
}

function PrDetail({ pr, styles }: { pr: PrState; styles: Styles }) {
  const parts = [
    `PR #${pr.number} ${pr.isDraft ? "draft" : PR_STATE[pr.state]}`,
    CHECKS[pr.checks],
    pr.reviewDecision ? pr.reviewDecision.toLowerCase().replace(/_/g, " ") : "no review decision",
    pr.state === "OPEN" && pr.mergeable === "CONFLICTING" ? "has conflicts" : "",
  ].filter(Boolean);
  return <Text style={styles.prDetail}>{parts.join(" · ")}</Text>;
}

const DEPLOYMENT: Record<Deployment["state"], { mark: string; verb: string; tone: "good" | "muted" | "bad" }> = {
  ready: { mark: "●", verb: "", tone: "good" },
  deploying: { mark: "◌", verb: "deploying ", tone: "muted" },
  failed: { mark: "✕", verb: "failed ", tone: "bad" },
};

/** A group's mark: failed if any link failed, else deploying if any deploys, else ready. */
const groupState = (entries: readonly Deployment[]): Deployment["state"] =>
  entries.some((entry) => entry.state === "failed") ? "failed" : entries.some((entry) => entry.state === "deploying") ? "deploying" : "ready";

/**
 * The PR's links (SPEC-060): `● pr-7.example.dev ↗` per preview URL, `● Docs ↗` for a described link, and links sharing
 * the part of their label before " · " folded into one chip, `● Atlas (5) ▾`, whose menu lists the rest of each label.
 * Ready ones open the page, the rest their logs.
 */
function Deployments({ deployments, styles }: { deployments: Deployment[]; styles: Styles }) {
  return (
    <View style={styles.chips}>
      {deployChips(deployments).map((chip) =>
        chip.kind === "link" ? (
          <DeploymentChip key={`${chip.entry.url ?? ""}:${chip.entry.label}`} deployment={chip.entry} styles={styles} />
        ) : (
          <DeploymentGroup key={`group:${chip.label}`} label={chip.label} entries={chip.entries} styles={styles} />
        ),
      )}
    </View>
  );
}

function DeploymentChip({ deployment, label = deployment.label, styles }: { deployment: Deployment; label?: string; styles: Styles }) {
  const { mark, verb, tone } = DEPLOYMENT[deployment.state];
  // The URL-less entry's label already says "Deploying".
  const text = `${deployment.url || deployment.described ? verb : ""}${label}`;
  const link = deployment.link;
  const content = (
    <Text style={[styles.chipText, styles[tone]]} numberOfLines={1}>
      {`${mark} ${text}${link ? " ↗" : ""}`}
    </Text>
  );
  return link ? (
    <Link url={link} accessibilityLabel={text} style={styles.chip}>
      {content}
    </Link>
  ) : (
    <View accessibilityLabel={text} style={styles.chip}>
      {content}
    </View>
  );
}

/** Links of one kind as one chip: the host's menu, or on hosts without one a chip that expands them in place. */
function DeploymentGroup({ label, entries, styles }: { label: string; entries: Deployment[]; styles: Styles }) {
  const [open, setOpen] = useState(false);
  const { mark, tone } = DEPLOYMENT[groupState(entries)];
  const title = `${label} (${entries.length})`;
  const accessibilityLabel = `${label}: ${entries.length} links`;
  if (HostMenu) {
    const items: MenuEntry[] = entries.map((entry) => ({
      id: entry.label,
      label: entry.state === "ready" ? memberLabel(entry) : `${DEPLOYMENT[entry.state].verb}${memberLabel(entry)}`,
      icon: "ExternalLink",
      disabled: !entry.link,
      onSelect: () => entry.link && openLink(entry.link),
    }));
    return (
      <View style={[styles.chip, styles.groupChip]}>
        <Text style={[styles.chipText, styles[tone]]}>{mark}</Text>
        <HostMenu items={items} compactMode="sheet" trigger={{ icon: "ChevronDown", label: title, accessibilityLabel }} />
      </View>
    );
  }
  return (
    <>
      <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel} accessibilityState={{ expanded: open }} onPress={() => setOpen(!open)} style={styles.chip}>
        <Text style={[styles.chipText, styles[tone]]} numberOfLines={1}>
          {`${mark} ${title} ${open ? "▴" : "▾"}`}
        </Text>
      </Pressable>
      {open ? entries.map((entry) => <DeploymentChip key={entry.label} deployment={entry} label={memberLabel(entry)} styles={styles} />) : null}
    </>
  );
}

/** A PR link that opens the PR's review screen in paseo-inbox. */
function InboxLink({ url, onPress, children }: { url: string; onPress(): void; children: ReactNode }) {
  return (
    <Link url={url} accessibilityHint="Opens in Inbox" onPress={onPress} style={{ alignSelf: "flex-start" }}>
      {children}
    </Link>
  );
}

export function Button(props: {
  styles: Styles;
  label: string;
  onPress(): void;
  primary?: boolean;
  disabled?: boolean;
}) {
  const { styles } = props;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      disabled={props.disabled}
      onPress={props.onPress}
      style={[
        styles.button,
        props.primary && styles.buttonPrimary,
        props.disabled && styles.buttonDisabled,
      ]}
    >
      <Text style={props.primary ? styles.buttonPrimaryText : styles.buttonText}>
        {props.label}
      </Text>
    </Pressable>
  );
}

/** A failed send: a warning when its outcome is unknown (the card says the rest), else the error. */
export function showFailure(toast: { show(message: string, options?: { variant?: "default" | "warning" }): void; error(message: string): void }, failure: { unknown: boolean; message: string }): void {
  if (failure.unknown) toast.show(failure.message, { variant: "warning" });
  else toast.error(failure.message);
}

export function Message({ styles, text, danger }: { styles: Styles; text: string; danger?: boolean }) {
  return (
    <View style={[styles.screen, styles.content]}>
      <Text style={danger ? styles.danger : styles.muted}>{text}</Text>
    </View>
  );
}

function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) groups.set(key(item), [...(groups.get(key(item)) ?? []), item]);
  return groups;
}

/** "just now" under a minute, else "5m ago". */
function ago(iso: string): string {
  const time = age(iso);
  return time === "0m" ? "just now" : `${time} ago`;
}

export function age(iso: string): string {
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)}h`;
  return `${Math.round(minutes / 1440)}d`;
}

export function makeStyles(theme: PluginTheme, compact: boolean) {
  const { colors } = theme;
  return {
    screen: { flex: 1, backgroundColor: colors.surface0 },
    content: { padding: compact ? 12 : 16, gap: 16 },
    queueContent: { paddingHorizontal: compact ? 12 : 32, paddingVertical: compact ? 16 : 24 },
    queueWidth: { width: "100%" as const, maxWidth: 960, alignSelf: "center" as const },
    filters: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 4 },
    filter: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 8,
      paddingHorizontal: compact ? 10 : 14,
      minHeight: compact ? 44 : 36,
      borderRadius: 6,
    },
    filtersEnd: { flexDirection: "row" as const, alignItems: "center" as const, gap: 4, marginLeft: "auto" as const },
    filterSelected: { backgroundColor: colors.surface2 },
    filterText: { color: colors.foregroundMuted, fontSize: 14 },
    filterTextSelected: { color: colors.foreground },
    filterCount: {
      color: colors.foregroundMuted,
      fontSize: 12,
      fontVariant: ["tabular-nums" as const],
    },
    queueDescription: {
      color: colors.foregroundMuted,
      fontSize: 13,
      lineHeight: 20,
      marginTop: 12,
      marginBottom: 24,
    },
    queueList: { borderTopWidth: 1, borderTopColor: colors.border },
    queueItem: { borderBottomWidth: 1, borderBottomColor: colors.border },
    queueRow: {
      flexDirection: "row" as const,
      alignItems: "flex-start" as const,
      gap: 12,
      paddingHorizontal: compact ? 8 : 12,
      paddingVertical: 16,
    },
    queuePressed: { backgroundColor: colors.surface1 },
    queueIcon: { paddingTop: 2 },
    queueText: { flex: 1, minWidth: 0, gap: 8 },
    queueTitle: { color: colors.foreground, fontSize: 14, lineHeight: 21 },
    queueMeta: {
      flexDirection: "row" as const,
      flexWrap: "wrap" as const,
      alignItems: "center" as const,
      gap: 8,
    },
    queueWorkspace: {
      color: colors.foregroundMuted,
      fontSize: 12,
      flexShrink: 1,
      maxWidth: "100%" as const,
    },
    queueDetail: {
      paddingLeft: compact ? 0 : 28,
      paddingRight: compact ? 0 : 12,
      paddingBottom: 8,
    },
    queueEmpty: { flexDirection: "row" as const, gap: 12, paddingVertical: 24 },
    queueEmptyText: { color: colors.foregroundMuted, fontSize: 14, lineHeight: 21, flex: 1 },
    // The host caps the popover (420×440) and sheet but neither pads nor scrolls it: AgentAsks does both.
    popoverFrame: { flex: 1, minHeight: 0 },
    popover: { gap: 8, padding: 12 },
    inline: { gap: 6, paddingVertical: 4 },
    group: { gap: 12 },
    section: { gap: 6 },
    workspace: { color: colors.foreground, fontSize: 15, fontWeight: "600" as const },
    sectionTitle: { color: colors.foregroundMuted, fontSize: 11, letterSpacing: 0.5 },
    card: {
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 8,
      backgroundColor: colors.surface1,
    },
    cardExpanded: { borderColor: colors.accent },
    quiet: { backgroundColor: colors.surface0 },
    row: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 8,
      padding: compact ? 12 : 10,
    },
    id: { color: colors.foregroundMuted, fontSize: 12, fontVariant: ["tabular-nums" as const] },
    title: { color: colors.foreground, flex: 1, fontSize: 14 },
    age: { color: colors.foregroundMuted, fontSize: 12 },
    orphaned: { color: colors.statusWarning, fontSize: 12 },
    detail: { paddingHorizontal: compact ? 12 : 10, paddingBottom: 12, gap: 10 },
    link: { color: colors.accent, fontSize: 13 },
    buttons: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8, flex: 1 },
    actionRow: { flexDirection: "row" as const, alignItems: "flex-end" as const, gap: 8 },
    replyRow: { flexDirection: "row" as const, alignItems: "flex-end" as const, gap: 8 },
    replyBox: { flex: 1, gap: 6 },
    replyLine: { flexDirection: "row" as const, alignItems: "flex-end" as const, gap: 6 },
    replyField: { flex: 1, flexDirection: "row" as const, alignItems: "flex-end" as const },
    attach: { padding: 8, borderRadius: 6, borderWidth: 1, borderColor: colors.border },
    thumbs: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 6 },
    thumb: { width: 48, height: 48 },
    thumbImage: { width: 48, height: 48, borderRadius: 6, borderWidth: 1, borderColor: colors.border },
    thumbRemove: {
      position: "absolute" as const,
      top: -5,
      right: -5,
      width: 18,
      height: 18,
      borderRadius: 9,
      alignItems: "center" as const,
      justifyContent: "center" as const,
      backgroundColor: colors.surface2,
      borderWidth: 1,
      borderColor: colors.border,
    },
    trailing: { position: "absolute" as const, bottom: 2 },
    menuRow: { flexDirection: "row" as const, justifyContent: "flex-end" as const },
    send: {
      position: "absolute" as const,
      bottom: 4,
      padding: 6,
      borderRadius: 6,
      backgroundColor: colors.accent,
    },
    fallback: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 4 },
    fallbackItem: { paddingVertical: compact ? 10 : 6, paddingHorizontal: 8 },
    fallbackText: { color: colors.foregroundMuted, fontSize: 13 },
    fallbackDestructive: { color: colors.statusDanger },
    button: {
      paddingVertical: compact ? 10 : 6,
      paddingHorizontal: 12,
      borderRadius: 6,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface2,
    },
    buttonPrimary: { backgroundColor: colors.accent, borderColor: colors.accent },
    buttonDisabled: { opacity: 0.5 },
    buttonText: { color: colors.foreground, fontSize: 13 },
    buttonPrimaryText: { color: colors.accentForeground, fontSize: 13 },
    input: {
      color: colors.foreground,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 6,
      padding: 8,
      paddingRight: 40,
      minHeight: 36,
      maxHeight: 132,
      flex: 1,
      fontSize: 13,
      lineHeight: 18,
    },
    inputMeasure: {
      position: "absolute" as const,
      top: 0,
      left: 0,
      right: 0,
      // One pixel past the field's cap, so overflow shows as a height above 132 without the copy
      // spilling far out of the row. (`undefined` doesn't lift the cap on web.)
      maxHeight: 133,
      opacity: 0,
      borderColor: "transparent",
    },
    placeholder: { color: colors.foregroundMuted },
    badge: { fontSize: 11 },
    good: { color: colors.statusSuccess },
    bad: { color: colors.statusDanger },
    prDetail: { color: colors.foregroundMuted, fontSize: 12 },
    chips: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 6 },
    chip: {
      maxWidth: "100%" as const,
      paddingVertical: compact ? 6 : 3,
      paddingHorizontal: 8,
      borderRadius: 999,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface1,
    },
    chipText: { fontSize: 12 },
    linkChip: { flexDirection: "row" as const, alignItems: "center" as const, gap: 4 },
    groupChip: { flexDirection: "row" as const, alignItems: "center" as const, gap: 2, paddingVertical: 0, paddingRight: 0 },
    reminded: { flexDirection: "row" as const, alignItems: "center" as const, gap: 4, paddingHorizontal: 4 },
    unknownRow: { flexDirection: "row" as const, alignItems: "center" as const, gap: 8 },
    unknownText: { flex: 1, lineHeight: 18 },
    muted: { color: colors.foregroundMuted },
    danger: { color: colors.statusDanger },
  };
}
