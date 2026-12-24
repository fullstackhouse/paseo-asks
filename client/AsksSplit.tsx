import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/react-native";
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef, type RefObject } from "react";
import { PanResponder, Platform, Pressable, Text, View, type ViewStyle } from "react-native";
import type { Ask } from "../shared/asks";
import {
  AskDetailBody,
  Button,
  KIND_ICONS,
  Message,
  PrBadge,
  QueueFilters,
  age,
  filterEmpty,
  makeStyles,
  useAnswer,
  type Answer,
  type Styles,
} from "./AsksView";
import { askKey, queueOrder } from "./deck";
import { usePutOff } from "./put-off";
import { snoozeKey } from "./hosted";
import { CHECKING_TEXT } from "./all-hosts";
import { AskIdText, HostNotices, OutOfDate, hostSuffix } from "./host-label";
import { useAnswered, useScreenAsks } from "./screen-asks";
import { elsewhereText, nothingWaitingText } from "./categories";
import type { OpenAgent } from "./navigation";
import { openLink } from "./open-link";
import { askQueue, nextWaitingAsk, type QueueFilter } from "./queue";
import { clampQueueWidth, rememberQueueWidth, rememberedQueueWidth } from "./queue-width";
import { useRevealInScroll } from "./reveal";
import { shortcutFor, shortcutHint, type Shortcuts } from "./shortcuts";

/**
 * The Asks screen on a wide window: the queue on the left, the selected ask in full on the right. Answering an ask
 * selects the next one, like the phone's card deck, and the keyboard moves through the queue and answers.
 */
export function AsksSplit(props: { theme: PluginTheme; openAgent?: OpenAgent }) {
  const { theme, openAgent } = props;
  const styles = useMemo(() => makeStyles(theme, false), [theme]);
  const split = useMemo(() => makeSplitStyles(theme), [theme]);
  const asks = useScreenAsks();
  const snoozed = asks.snoozed;
  const [filter, setFilter] = useState<QueueFilter>("needs_you");
  // Answered asks leave the queue at once; their host's next read moves them out for good (or Undo brings them back).
  const [hidden, hide] = useAnswered(asks);
  // Bumped when an ask is put off, which reorders Needs you.
  const [, setPutOffCount] = useState(0);
  const putOff = usePutOff(useCallback(() => setPutOffCount((count) => count + 1), []));
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  // Where the selection was, so it stays in place when its ask leaves the queue.
  const lastIndex = useRef(0);
  // Set by the keyboard, so the list scrolls the selected row into view; a click needs no scroll.
  const [revealPass, setRevealPass] = useState(0);
  const root = useRef<View>(null);
  const [screenWidth, setScreenWidth] = useState(0);
  const [queueWidth, setQueueWidth] = useState(rememberedQueueWidth);
  // While the column is dragged, a mouse drag would otherwise select the text it passes over.
  const [resizing, setResizing] = useState(false);
  // Until the screen is measured the column keeps its width; after that a narrow window pulls it in.
  const shownQueueWidth = screenWidth ? clampQueueWidth(queueWidth, screenWidth) : queueWidth;

  const queue = askQueue(asks.asks, snoozed, asks.groupOf);
  // Needs you keeps put-off asks at the back; the phone's deck leaves them out.
  const rows = filter === "needs_you" ? queueOrder(queue.needs_you, hidden) : queue[filter];
  const found = rows.findIndex((ask) => askKey(ask) === selectedKey);
  const index = found === -1 ? Math.min(lastIndex.current, rows.length - 1) : found;
  const selected = index >= 0 ? rows[index] : undefined;
  lastIndex.current = Math.max(0, index);

  if (asks.pending) return <Message styles={styles} text="Loading asks…" />;
  if (asks.error) return <Message styles={styles} text={`Could not load asks: ${asks.error}`} danger />;

  const select = (ask: Ask | undefined, fromKeyboard = false) => {
    if (!ask) return;
    setSelectedKey(askKey(ask));
    if (fromKeyboard) setRevealPass((pass) => pass + 1);
  };
  // Where the selection goes once `ask` leaves Needs you: the next ask in its workspace, else the next one below.
  const neighbour = (ask: Ask) => nextWaitingAsk(rows, ask, asks.groupOf);
  const later =
    filter === "needs_you" && rows.length > 1
      ? (ask: Ask) => {
          const next = neighbour(ask);
          putOff(ask, true);
          select(next, true);
        }
      : undefined;
  const empty = asks.checking ? CHECKING_TEXT : filterEmpty(filter, asks.unknown, asks.category);

  return (
    <View
      ref={root}
      onLayout={(event) => setScreenWidth(event.nativeEvent.layout.width)}
      style={[styles.screen, split.screen, resizing && split.resizing]}
    >
      <View style={[split.queue, { width: shownQueueWidth }]}>
        <View style={split.queueHead}>
          <QueueFilters
            styles={styles}
            queue={queue}
            filter={filter}
            onSelect={(next) => {
              setFilter(next);
              setSelectedKey(null);
              lastIndex.current = 0;
            }}
          />
          <HostNotices notices={asks.notices} theme={theme} />
        </View>
        <ScrollView style={split.list}>
          {rows.length === 0 ? (
            <Text style={[styles.queueEmptyText, split.listEmpty]}>{empty}</Text>
          ) : (
            rows.map((ask) => (
              <SplitRow
                key={askKey(ask)}
                ask={ask}
                workspaceName={asks.workspaceName(ask)}
                snoozed={snoozed.has(snoozeKey(ask))}
                stale={asks.outOfDate(ask)}
                selected={ask === selected}
                revealPass={ask === selected ? revealPass : 0}
                styles={styles}
                split={split}
                theme={theme}
                onPress={() => select(ask)}
              />
            ))
          )}
        </ScrollView>
      </View>
      <ResizeHandle
        width={shownQueueWidth}
        split={split}
        onDragging={setResizing}
        onResize={(width) => setQueueWidth(clampQueueWidth(width, screenWidth))}
        onResized={(width) => rememberQueueWidth(clampQueueWidth(width, screenWidth))}
      />
      <View style={split.detailPane}>
        {selected ? (
          <SplitDetail
            key={askKey(selected)}
            ask={selected}
            workspaceName={asks.workspaceName(selected)}
            styles={styles}
            split={split}
            theme={theme}
            openAgent={openAgent}
            root={root}
            onMove={(step) => select(rows[index + step], true)}
            onLater={later && (() => later(selected))}
            onAnswered={() => {
              // Only Needs you loses the ask on an answer; the other views keep it where it is.
              if (filter !== "needs_you") return;
              hide(selected);
              select(neighbour(selected));
            }}
          />
        ) : (
          <View style={split.empty}>
            {asks.unknown.length === 0 && <Icon name="Check" size={28} color={theme.colors.statusSuccess} />}
            <Text style={[split.emptyText, asks.unknown.length > 0 && split.emptyUnsure]}>
              {filter === "needs_you" && asks.unknown.length === 0 ? nothingWaitingText(asks.category) : empty}
            </Text>
            {filter === "needs_you" && asks.unknown.length === 0 && elsewhereText(asks.category) && (
              <Text style={split.emptyUnsure}>{elsewhereText(asks.category)}</Text>
            )}
          </View>
        )}
      </View>
    </View>
  );
}

type SplitStyles = ReturnType<typeof makeSplitStyles>;

/** The queue column's right edge: drag it to resize the column. Screen readers adjust it in steps. */
function ResizeHandle(props: {
  width: number;
  split: SplitStyles;
  onDragging(dragging: boolean): void;
  onResize(width: number): void;
  onResized(width: number): void;
}) {
  const { split } = props;
  const [dragging, setDraggingState] = useState(false);
  const setDragging = (next: boolean) => {
    setDraggingState(next);
    latest.current.onDragging(next);
  };
  const latest = useRef(props);
  latest.current = props;
  const start = useRef(0);
  const responder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: () => {
        start.current = latest.current.width;
        // The press that starts the drag may already have begun a selection.
        (globalThis as { getSelection?(): { removeAllRanges(): void } | null }).getSelection?.()?.removeAllRanges();
        setDragging(true);
      },
      onPanResponderMove: (_, gesture) => latest.current.onResize(start.current + gesture.dx),
      onPanResponderRelease: (_, gesture) => {
        setDragging(false);
        latest.current.onResized(start.current + gesture.dx);
      },
      onPanResponderTerminate: () => {
        setDragging(false);
        latest.current.onResized(latest.current.width);
      },
    }),
  ).current;
  const step = (delta: number) => {
    props.onResize(props.width + delta);
    props.onResized(props.width + delta);
  };
  return (
    <View
      {...responder.panHandlers}
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel="Queue width"
      accessibilityValue={{ text: `${props.width} pixels` }}
      accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
      onAccessibilityAction={(event) => step(event.nativeEvent.actionName === "increment" ? 40 : -40)}
      style={split.handle}
    >
      <View style={[split.handleLine, dragging && split.handleLineActive]} />
    </View>
  );
}

function SplitRow(props: {
  ask: Ask;
  workspaceName: string;
  snoozed: boolean;
  stale: boolean;
  selected: boolean;
  revealPass: number;
  styles: Styles;
  split: SplitStyles;
  theme: PluginTheme;
  onPress(): void;
}) {
  const { ask, workspaceName, snoozed, stale, selected, styles, split, theme } = props;
  const [hovered, setHovered] = useState(false);
  const ref = useRef<View>(null);
  const reveal = useRevealInScroll();
  useEffect(() => {
    if (props.revealPass) reveal(ref.current);
  }, [props.revealPass, reveal]);
  return (
    <Pressable
      ref={ref}
      accessibilityRole="button"
      accessibilityLabel={`${ask.title}, ${workspaceName}${hostSuffix(ask)}`}
      accessibilityState={{ selected }}
      onPress={props.onPress}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      style={[split.row, hovered && styles.queuePressed, selected && split.rowSelected]}
    >
      <View style={styles.queueIcon}>
        <Icon name={KIND_ICONS[ask.kind]} size={16} color={selected ? theme.colors.foreground : theme.colors.foregroundMuted} />
      </View>
      <View style={styles.queueText}>
        <Text style={styles.queueTitle} numberOfLines={2}>
          {ask.title}
        </Text>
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
    </Pressable>
  );
}

function SplitDetail(props: {
  ask: Ask;
  workspaceName: string;
  styles: Styles;
  split: SplitStyles;
  theme: PluginTheme;
  openAgent?: OpenAgent;
  /** The whole split view: the keys work only while it is on screen. */
  root: RefObject<View | null>;
  onMove(step: 1 | -1): void;
  onLater?(): void;
  onAnswered(): void;
}) {
  const { ask, workspaceName, styles, split, theme, openAgent } = props;
  const answer = useAnswer(ask, props.onAnswered);
  const replyRef = useRef<ComponentRef<typeof TextInput>>(null);
  const actions = ask.status === "open" ? ask.actions : [];
  useShortcuts(props.root, {
    move: props.onMove,
    later: props.onLater,
    reply: () => replyRef.current?.focus(),
    press: (index) => pressAction(ask, answer.locked ? undefined : actions[index], answer),
  });

  return (
    <ScrollView style={split.detailScroll} contentContainerStyle={split.detailContent}>
      <View style={split.detailWidth}>
        <View style={split.head}>
          <View style={split.meta}>
            <Icon name={KIND_ICONS[ask.kind]} size={14} color={theme.colors.foregroundMuted} />
            <Text style={split.metaText} numberOfLines={1}>
              {workspaceName}
            </Text>
            <AskIdText ask={ask} style={styles.id} />
            <Text style={styles.age}>{age(ask.updatedAt)}</Text>
            {ask.pr && <PrBadge pr={ask.pr} styles={styles} />}
            {props.onLater && (
              <View style={split.later}>
                <Button styles={styles} label="Later" disabled={answer.mutation.isPending} onPress={props.onLater} />
              </View>
            )}
          </View>
          <Text style={split.title}>{ask.title}</Text>
        </View>
        <AskDetailBody ask={ask} styles={styles} theme={theme} openAgent={openAgent} answer={answer} replyRef={replyRef} />
        {Platform.OS === "web" && !answer.locked && <Text style={split.keys}>{shortcutHint(actions.length, Boolean(props.onLater))}</Text>}
      </View>
    </ScrollView>
  );
}

/** What a number key does: the same as pressing the button, so a link button opens its link. */
function pressAction(ask: Ask, action: Ask["actions"][number] | undefined, answer: Answer) {
  if (!action || answer.mutation.isPending || answer.locked) return;
  if (action.kind === "open" && action.url) return openLink(action.url);
  answer.mutation.mutate({ verb: "action", actionId: action.id });
}

/** The bits of the DOM the shortcuts use; the client builds without the DOM types, since it also runs on native. */
interface KeyEvent {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  defaultPrevented: boolean;
  target: KeyElement | null;
  preventDefault(): void;
}
interface KeyElement {
  isContentEditable?: boolean;
  tagName?: string;
  blur?(): void;
}
interface ScreenElement {
  contains(element: unknown): boolean;
  checkVisibility?(): boolean;
  offsetParent: unknown;
}
interface KeyTarget {
  activeElement: unknown;
  body: unknown;
  addEventListener(type: "keydown", listener: (event: KeyEvent) => void, capture: boolean): void;
  removeEventListener(type: "keydown", listener: (event: KeyEvent) => void, capture: boolean): void;
}

/**
 * Desktop keys for the split view. Escape leaves the reply field so the keys work again. The SDK doesn't tell a
 * screen whether it is showing, and a screen opened as a tab stays mounted behind other tabs, so a key counts only
 * while the view is visible and focus is in it or nowhere (not in a pane next to it): a number key must never
 * press a button you can't see.
 */
function useShortcuts(root: RefObject<View | null>, shortcuts: Shortcuts) {
  const latest = useRef(shortcuts);
  latest.current = shortcuts;
  useEffect(() => {
    const document = Platform.OS === "web" ? (globalThis as { document?: KeyTarget }).document : undefined;
    if (!document) return;
    const onKeyDown = (event: KeyEvent) => {
      const { target } = event;
      const editing = Boolean(
        target && (target.isContentEditable || target.tagName === "INPUT" || target.tagName === "TEXTAREA"),
      );
      // On web a host View's ref is its DOM element.
      const screen = root.current as unknown as ScreenElement | null;
      if (!screen || !(screen.checkVisibility?.() ?? screen.offsetParent !== null)) return;
      const focus = document.activeElement;
      if (focus && focus !== document.body && !screen.contains(focus)) return;
      if (editing && event.key === "Escape") return target?.blur?.();
      // A DOM event's fields are getters on its prototype, which a spread would drop.
      const { key, metaKey, ctrlKey, altKey } = event;
      const shortcut = shortcutFor({ key, metaKey, ctrlKey, altKey, editing });
      if (!shortcut || event.defaultPrevented) return;
      event.preventDefault();
      shortcut(latest.current);
    };
    // Capture: react-native-web's TextInput stops its key events from bubbling, so Escape would never arrive.
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, []);
}

function makeSplitStyles(theme: PluginTheme) {
  const { colors } = theme;
  return {
    screen: { flexDirection: "row" as const },
    // Not in React Native's view types; react-native-web passes it to CSS, where the text inside inherits it.
    resizing: { userSelect: "none" } as ViewStyle,
    queue: { borderRightWidth: 1, borderRightColor: colors.border },
    // Centred on the queue's border, wider than it so it is easy to grab; adds no width to the row.
    handle: {
      width: 9,
      marginLeft: -5,
      marginRight: -4,
      zIndex: 1,
      alignItems: "center" as const,
      // React Native's types allow only auto and pointer; react-native-web passes any CSS cursor through.
      cursor: "col-resize" as "pointer",
    },
    handleLine: { width: 2, flex: 1 },
    handleLineActive: { backgroundColor: colors.accent },
    queueHead: { padding: 12, borderBottomWidth: 1, borderBottomColor: colors.border },
    list: { flex: 1 },
    listEmpty: { padding: 16 },
    row: {
      flexDirection: "row" as const,
      alignItems: "flex-start" as const,
      gap: 12,
      paddingHorizontal: 14,
      paddingVertical: 12,
      borderBottomWidth: 1,
      borderBottomColor: colors.border,
      borderLeftWidth: 2,
      borderLeftColor: "transparent",
    },
    rowSelected: { backgroundColor: colors.surface2, borderLeftColor: colors.accent },
    detailPane: { flex: 1, minWidth: 0 },
    detailScroll: { flex: 1 },
    detailContent: { paddingHorizontal: 32, paddingVertical: 24 },
    detailWidth: { width: "100%" as const, maxWidth: 760, alignSelf: "center" as const, gap: 4 },
    head: { gap: 10, paddingHorizontal: 12, paddingBottom: 8 },
    meta: { flexDirection: "row" as const, alignItems: "center" as const, gap: 8, flexWrap: "wrap" as const, minHeight: 32 },
    metaText: { color: colors.foregroundMuted, fontSize: 12, flexShrink: 1 },
    later: { marginLeft: "auto" as const },
    title: { color: colors.foreground, fontSize: 20, lineHeight: 28, fontWeight: "600" as const },
    keys: { color: colors.foregroundMuted, fontSize: 12, paddingHorizontal: 12, paddingTop: 12 },
    empty: { flex: 1, alignItems: "center" as const, justifyContent: "center" as const, gap: 12 },
    emptyText: { color: colors.foreground, fontSize: 16 },
    emptyUnsure: { color: colors.foregroundMuted, fontSize: 14, textAlign: "center" as const, maxWidth: 420 },
  };
}
