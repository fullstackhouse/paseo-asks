import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView } from "@getpaseo/plugin/client/react-native";
import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/react-native";
import { useEffect, useMemo, useRef, useState } from "react";
import { Animated, PanResponder, Pressable, Text, View } from "react-native";
import { openVoice, prepareVoice, type Ask } from "../shared/asks";
import {
  AskDetailBody,
  Button,
  KIND_ICONS,
  Message,
  PrBadge,
  age,
  makeStyles,
  useAnswer,
  useAsks,
  type Styles,
} from "./AsksView";
import { askKey, deckOrder, laterKeys, putOff, releasedSwipe, swipeAction } from "./deck";
import type { OpenAgent } from "./navigation";
import { askQueue } from "./queue";
import { useSnoozedWorkspaceIds } from "./snoozed";
import { PHASE_LABELS, useVoiceMode } from "./voice";

/**
 * The asks waiting on you as a deck of cards, one at a time, for a phone: swipe left to put the ask off (it goes to
 * the back of the deck), swipe right to press its recommended button, or answer it on the card with its buttons or a
 * reply. The next card comes up once an answer lands; Undo in the toast brings the ask back.
 */
export function AskDeck(props: { theme: PluginTheme; compact: boolean; openAgent?: OpenAgent; onShowList(): void }) {
  const { theme, compact, openAgent, onShowList } = props;
  const styles = useMemo(() => makeStyles(theme, compact), [theme, compact]);
  const deckStyles = useMemo(() => makeDeckStyles(theme, compact), [theme, compact]);
  const asks = useAsks();
  const snoozed = useSnoozedWorkspaceIds();
  // Bumped when an ask is put off, which reorders the deck.
  const [, setPutOffCount] = useState(0);
  // Answered asks stay hidden until the next read moves them out of the queue (or Undo brings them back).
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => setHidden(new Set()), [asks.dataUpdatedAt]);
  const queue = askQueue(asks.data?.asks ?? [], snoozed).needs_you;
  const deck = deckOrder(queue, laterKeys(), hidden);

  if (asks.isPending) return <Message styles={styles} text="Loading asks…" />;
  if (asks.isError) return <Message styles={styles} text={`Could not load asks: ${asks.error.message}`} danger />;

  const [top, next] = deck;
  return (
    <View style={[styles.screen, deckStyles.screen]}>
      <View style={deckStyles.header}>
        <Text style={deckStyles.count}>{deck.length === 0 ? "Nothing waiting" : `${deck.length} waiting on you`}</Text>
        <Pressable accessibilityRole="button" accessibilityLabel="Show as list" onPress={onShowList} style={deckStyles.headerButton}>
          <Icon name="List" size={16} color={theme.colors.foregroundMuted} />
          <Text style={styles.muted}>List</Text>
        </Pressable>
      </View>
      {top ? (
        <View style={deckStyles.stack}>
          {next && <View style={[deckStyles.card, deckStyles.behind]} />}
          <DeckCard
            key={askKey(top)}
            ask={top}
            workspaceName={asks.data.workspaceNames?.[top.workspaceId] ?? top.workspaceId}
            single={deck.length === 1}
            styles={styles}
            deckStyles={deckStyles}
            theme={theme}
            openAgent={openAgent}
            onPutOff={() => {
              putOff(top);
              setPutOffCount((count) => count + 1);
            }}
            onAnswered={() => setHidden((keys) => new Set([...keys, askKey(top)]))}
          />
        </View>
      ) : (
        <View style={deckStyles.empty}>
          <Icon name="Check" size={28} color={theme.colors.statusSuccess} />
          <Text style={deckStyles.emptyText}>Nothing waiting on you.</Text>
          <Button styles={styles} label="Show all asks" onPress={onShowList} />
        </View>
      )}
    </View>
  );
}

type DeckStyles = ReturnType<typeof makeDeckStyles>;

/** The drag labels repeat the footer, so screen readers skip them. */
const stampProps = {
  accessibilityElementsHidden: true,
  importantForAccessibility: "no-hide-descendants" as const,
  "aria-hidden": true,
};

function DeckCard(props: {
  ask: Ask;
  workspaceName: string;
  /** The last card: putting it off brings it straight back, so the hint says so. */
  single: boolean;
  styles: Styles;
  deckStyles: DeckStyles;
  theme: PluginTheme;
  openAgent?: OpenAgent;
  onPutOff(): void;
  onAnswered(): void;
}) {
  const { ask, workspaceName, single, styles, deckStyles, theme, openAgent } = props;
  const answer = useAnswer(ask, props.onAnswered);
  const swipe = swipeAction(ask);
  const [width, setWidth] = useState(360);
  const pan = useRef(new Animated.Value(0)).current;

  // The responder is made once; it reads what changes through this ref.
  const latest = useRef({ width, swipe, answer, onPutOff: props.onPutOff });
  latest.current = { width, swipe, answer, onPutOff: props.onPutOff };

  const springBack = () => Animated.spring(pan, { toValue: 0, useNativeDriver: false, bounciness: 6 }).start();
  const flyOut = (direction: 1 | -1, then: () => void) =>
    Animated.timing(pan, { toValue: direction * latest.current.width * 1.4, duration: 180, useNativeDriver: false }).start(
      () => then(),
    );
  const pressSwipe = () => {
    const { swipe: action, answer: current } = latest.current;
    if (!action || current.mutation.isPending) return springBack();
    flyOut(1, () => current.mutation.mutate({ verb: "action", actionId: action.id }, { onError: springBack }));
  };
  // The last card comes straight back as the top card, so it slides back in.
  const later = () =>
    flyOut(-1, () => {
      latest.current.onPutOff();
      pan.setValue(0);
    });

  const responder = useRef(
    PanResponder.create({
      // Horizontal drags only, so the card's body still scrolls and its text can be selected.
      onMoveShouldSetPanResponder: (_, gesture) =>
        !latest.current.answer.mutation.isPending &&
        Math.abs(gesture.dx) > 12 &&
        Math.abs(gesture.dx) > Math.abs(gesture.dy) * 1.5,
      onPanResponderMove: (_, gesture) => pan.setValue(gesture.dx),
      onPanResponderRelease: (_, gesture) => {
        const direction = releasedSwipe(gesture.dx, gesture.vx, latest.current.width, Boolean(latest.current.swipe));
        if (direction === "left") return later();
        if (direction === "right") return pressSwipe();
        springBack();
      },
      onPanResponderTerminate: () => springBack(),
    }),
  ).current;

  const reach = width * 0.3;
  const rotate = pan.interpolate({ inputRange: [-width, 0, width], outputRange: ["-6deg", "0deg", "6deg"] });
  const laterOpacity = pan.interpolate({ inputRange: [-reach, 0], outputRange: [1, 0], extrapolate: "clamp" });
  const pressOpacity = pan.interpolate({ inputRange: [0, reach], outputRange: [0, 1], extrapolate: "clamp" });

  return (
    <View style={deckStyles.cardSlot}>
      <Animated.View
        {...responder.panHandlers}
        onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
        style={[deckStyles.card, { transform: [{ translateX: pan }, { rotate }] }]}
      >
        <View style={deckStyles.cardHead}>
          <View style={deckStyles.meta}>
            <Icon name={KIND_ICONS[ask.kind]} size={14} color={theme.colors.foregroundMuted} />
            <Text style={deckStyles.metaText} numberOfLines={1}>
              {workspaceName}
            </Text>
            <Text style={styles.id}>{ask.id}</Text>
            <Text style={styles.age}>{age(ask.updatedAt)}</Text>
            {ask.pr && <PrBadge pr={ask.pr} styles={styles} />}
          </View>
          <Text style={deckStyles.title}>{ask.title}</Text>
        </View>
        <ScrollView style={deckStyles.body} contentContainerStyle={deckStyles.bodyContent}>
          <AskDetailBody ask={ask} styles={styles} theme={theme} openAgent={openAgent} answer={answer} />
        </ScrollView>
        {/* What letting go does, shown while the card is dragged. */}
        <Animated.View {...stampProps} style={[deckStyles.stamp, deckStyles.stampLeft, { opacity: laterOpacity }]}>
          <Text style={deckStyles.stampText}>Later</Text>
        </Animated.View>
        {swipe && (
          <Animated.View {...stampProps} style={[deckStyles.stamp, deckStyles.stampRight, { opacity: pressOpacity }]}>
            <Text style={[deckStyles.stampText, deckStyles.stampPress]} numberOfLines={2}>
              {swipe.label}
            </Text>
          </Animated.View>
        )}
      </Animated.View>
      <View style={deckStyles.footer}>
        <Button styles={styles} label="← Later" disabled={answer.mutation.isPending} onPress={later} />
        <Text style={deckStyles.hint} numberOfLines={2}>
          {swipe ? `Swipe right: ${swipe.label}` : single ? "Last one" : "Swipe left for later"}
        </Text>
        {useVoiceMode && !ask.orphaned && <TalkButton ask={ask} theme={theme} styles={styles} deckStyles={deckStyles} />}
      </View>
    </View>
  );
}

/**
 * Talks the ask through out loud with its explainer (the Discuss agent): made idle first, voice mode switched on, then
 * its brief sent, so its first reply is spoken. Voice stops when the card goes, such as once the ask is settled.
 */
function TalkButton({ ask, theme, styles, deckStyles }: { ask: Ask; theme: PluginTheme; styles: Styles; deckStyles: DeckStyles }) {
  // A press asks to start voice for the explainer `prepare` returned; the effect starts it once this render's hook is
  // bound to that agent. A new object per press, so pressing again for the same explainer starts again.
  const [request, setRequest] = useState<{ agentId: string } | null>(null);
  const agentId = request?.agentId ?? ask.discussionAgentId ?? "";
  const voice = useVoiceMode!(agentId);
  const prepare = useRpc(prepareVoice);
  const open = useRpc(openVoice);
  const toast = useToast();
  const [starting, setStarting] = useState(false);
  const started = useRef<object | null>(null);
  const latest = useRef(voice);
  latest.current = voice;
  const fail = (error: unknown) => toast.error(error instanceof Error ? error.message : String(error));

  useEffect(() => {
    if (!request || started.current === request) return;
    started.current = request;
    voice
      .start()
      .then(() => open({ workspaceId: ask.workspaceId, id: ask.id, agentId: request.agentId }))
      .catch(fail)
      .finally(() => setStarting(false));
  }, [request, voice]);

  useEffect(
    () => () => {
      if (latest.current.active) void latest.current.stop();
    },
    [],
  );

  const press = () => {
    if (voice.active) return void voice.stop().catch(fail);
    if (!voice.available) return void toast.show(voice.unavailableReason ?? "Voice mode is not available on this host.");
    setStarting(true);
    prepare({ workspaceId: ask.workspaceId, id: ask.id }).then(
      ({ agentId: explainer }) => setRequest({ agentId: explainer }),
      (error: unknown) => {
        setStarting(false);
        fail(error);
      },
    );
  };

  const label = starting && !voice.active ? "Starting…" : voice.active ? PHASE_LABELS[voice.phase] : "Talk";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={voice.active ? `${label}. Stop talking` : "Talk this ask through out loud"}
      disabled={starting && !voice.active}
      onPress={press}
      style={[styles.button, deckStyles.talk, voice.active && deckStyles.talkActive, !voice.available && styles.buttonDisabled]}
    >
      <Icon
        name={voice.active ? "Square" : "Mic"}
        size={14}
        color={voice.active ? theme.colors.accentForeground : theme.colors.foreground}
      />
      <Text style={voice.active ? styles.buttonPrimaryText : styles.buttonText}>{label}</Text>
    </Pressable>
  );
}

function makeDeckStyles(theme: PluginTheme, compact: boolean) {
  const { colors } = theme;
  const card = {
    flex: 1,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 16,
    backgroundColor: colors.surface1,
    overflow: "hidden" as const,
  };
  return {
    screen: { padding: compact ? 12 : 24, gap: 12 },
    header: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      justifyContent: "space-between" as const,
      width: "100%" as const,
      maxWidth: 560,
      alignSelf: "center" as const,
    },
    count: { color: colors.foreground, fontSize: 15, fontWeight: "600" as const },
    headerButton: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 6,
      minHeight: 44,
      paddingHorizontal: 8,
    },
    stack: { flex: 1, width: "100%" as const, maxWidth: 560, alignSelf: "center" as const },
    cardSlot: { flex: 1, gap: 12 },
    card,
    // The next card, peeking out below the top one.
    behind: {
      position: "absolute" as const,
      top: 10,
      left: 10,
      right: 10,
      bottom: 66,
      backgroundColor: colors.surface2,
    },
    cardHead: { padding: compact ? 16 : 20, paddingBottom: 8, gap: 10 },
    meta: { flexDirection: "row" as const, alignItems: "center" as const, gap: 8, flexWrap: "wrap" as const },
    metaText: { color: colors.foregroundMuted, fontSize: 12, flexShrink: 1 },
    title: { color: colors.foreground, fontSize: 19, lineHeight: 26, fontWeight: "600" as const },
    body: { flex: 1 },
    // The detail pads its own sides.
    bodyContent: { paddingHorizontal: compact ? 4 : 10, paddingBottom: 16 },
    stamp: {
      position: "absolute" as const,
      pointerEvents: "none" as const,
      top: 20,
      maxWidth: "60%" as const,
      paddingVertical: 6,
      paddingHorizontal: 12,
      borderRadius: 8,
      borderWidth: 2,
    },
    stampLeft: { right: 20, borderColor: colors.foregroundMuted, backgroundColor: colors.surface2 },
    stampRight: { left: 20, borderColor: colors.accent, backgroundColor: colors.surface2 },
    stampText: { color: colors.foreground, fontSize: 16, fontWeight: "700" as const },
    stampPress: { color: colors.accent },
    footer: { flexDirection: "row" as const, alignItems: "center" as const, gap: 12, minHeight: 44 },
    hint: { color: colors.foregroundMuted, fontSize: 13, flex: 1, textAlign: "right" as const },
    talk: { flexDirection: "row" as const, alignItems: "center" as const, gap: 6 },
    talkActive: { backgroundColor: colors.accent, borderColor: colors.accent },
    empty: { flex: 1, alignItems: "center" as const, justifyContent: "center" as const, gap: 12 },
    emptyText: { color: colors.foreground, fontSize: 16 },
  };
}
