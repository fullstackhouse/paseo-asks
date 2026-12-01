import type { PluginTheme } from "@getpaseo/plugin";
import { usePaseo } from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/react-native";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Animated, PanResponder, Pressable, Text, View } from "react-native";
import type { Ask } from "../shared/asks";
import { spokenText } from "../shared/spoken";
import { emptyText } from "./all-hosts";
import {
  AskDetailBody,
  Button,
  KIND_ICONS,
  Message,
  PrBadge,
  age,
  makeStyles,
  showFailure,
  useAnswer,
  type Answer,
  type Styles,
} from "./AsksView";
import { askKey, deckOrder, laterKeys, putOff, readKey, releasedSwipe, swipeAction, withHeld } from "./deck";
import { readDraft, mergeDraft } from "./drafts";
import { failureOf, useAskCalls } from "./every-host";
import { hostOf } from "./hosted";
import { AskIdText, HostNotices, hostSuffix } from "./host-label";
import type { OpenAgent } from "./navigation";
import { askQueue } from "./queue";
import { afterAnswer, useAnswered, useScreenAsks } from "./screen-asks";
import { useUndoToast } from "./undo";
import { readAloud, useBlockPanelSwipes, useDictation } from "./voice";

/** Whether the deck reads its cards aloud; kept while the app runs, like the Cards view itself. */
let readingAloud = false;

/**
 * The asks waiting on you as a deck of cards, one at a time, for a phone: swipe left to put the ask off (it goes to
 * the back of the deck), swipe right to press its recommended button, or answer it on the card with its buttons or a
 * reply. The next card comes up once an answer lands; Undo in the toast brings the ask back.
 */
export function AskDeck(props: { theme: PluginTheme; compact: boolean; openAgent?: OpenAgent; onShowList(): void }) {
  const { theme, compact, openAgent, onShowList } = props;
  const styles = useMemo(() => makeStyles(theme, compact), [theme, compact]);
  const deckStyles = useMemo(() => makeDeckStyles(theme, compact), [theme, compact]);
  const asks = useScreenAsks();
  // A card swipe would otherwise open the app's sidebar or side panel on a phone.
  useBlockPanelSwipes?.(true);
  // Bumped when an ask is put off, which reorders the deck.
  const [, setPutOffCount] = useState(0);
  // Answered asks stay hidden until their host's next read moves them out of the queue (or Undo brings them back).
  const [hidden, hide] = useAnswered(asks);
  // The ask you replied to by voice stays up while its agent answers.
  const [held, setHeld] = useState<string | null>(null);
  // Needs you leaves out asks from hosts that can't be read now: a card you can't answer, or one read aloud out of date.
  const queue = askQueue(asks.asks, asks.snoozed, asks.stale).needs_you;
  const deck = withHeld(
    deckOrder(queue, laterKeys(), hidden),
    asks.asks.filter((ask) => !asks.stale(ask)),
    held,
  );
  const unsure = asks.unknown.length > 0;
  const [reading, setReading] = useState(readingAloud);
  useReadAloud(reading ? deck[0] : undefined, () => {
    readingAloud = false;
    setReading(false);
  });

  if (asks.pending) return <Message styles={styles} text="Loading asks…" />;
  if (asks.error) return <Message styles={styles} text={`Could not load asks: ${asks.error}`} danger />;

  const [top, next] = deck;
  return (
    <View style={[styles.screen, deckStyles.screen]}>
      <View style={deckStyles.header}>
        <Text style={deckStyles.count}>
          {deck.length > 0 ? `${deck.length} waiting on you` : unsure ? "Not all hosts answered" : "Nothing waiting"}
        </Text>
        <Pressable
          accessibilityRole="switch"
          accessibilityLabel="Read cards aloud"
          accessibilityState={{ checked: reading }}
          onPress={() => {
            readingAloud = !reading;
            setReading(!reading);
          }}
          style={[deckStyles.headerButton, deckStyles.readToggle]}
        >
          <Icon name={reading ? "Volume2" : "VolumeX"} size={16} color={reading ? theme.colors.accent : theme.colors.foregroundMuted} />
          <Text style={reading ? { color: theme.colors.accent } : styles.muted}>Read aloud</Text>
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel="Show as list" onPress={onShowList} style={deckStyles.headerButton}>
          <Icon name="List" size={16} color={theme.colors.foregroundMuted} />
          <Text style={styles.muted}>List</Text>
        </Pressable>
      </View>
      {asks.notices.length > 0 && (
        <View style={deckStyles.notices}>
          <HostNotices notices={asks.notices} theme={theme} />
        </View>
      )}
      {top ? (
        <View style={deckStyles.stack}>
          {next && <View style={[deckStyles.card, deckStyles.behind]} />}
          <DeckCard
            key={askKey(top)}
            ask={top}
            workspaceName={asks.workspaceName(top)}
            single={deck.length === 1}
            waiting={askKey(top) === held && top.status !== "open"}
            styles={styles}
            deckStyles={deckStyles}
            theme={theme}
            openAgent={openAgent}
            onPutOff={() => {
              if (askKey(top) === held) setHeld(null);
              putOff(top);
              setPutOffCount((count) => count + 1);
            }}
            onAnswered={() => {
              if (askKey(top) === held) setHeld(null);
              hide(top);
            }}
            onSpokenReply={() => setHeld(askKey(top))}
          />
        </View>
      ) : (
        <View style={deckStyles.empty}>
          {!unsure && <Icon name="Check" size={28} color={theme.colors.statusSuccess} />}
          <Text style={[deckStyles.emptyText, unsure && deckStyles.emptyUnsure]}>
            {emptyText("Nothing waiting on you.", "No asks for you from the hosts that answered.", asks.unknown)}
          </Text>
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
  /** You replied by voice and the agent hasn't answered yet. */
  waiting: boolean;
  styles: Styles;
  deckStyles: DeckStyles;
  theme: PluginTheme;
  openAgent?: OpenAgent;
  onPutOff(): void;
  onAnswered(): void;
  onSpokenReply(): void;
}) {
  const { ask, workspaceName, single, waiting, styles, deckStyles, theme, openAgent } = props;
  // What dictation is hearing, shown in the footer while you speak.
  const [heard, setHeard] = useState<string | null>(null);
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
    if (!action || current.mutation.isPending || current.locked) return springBack();
    flyOut(1, () => current.mutation.mutate({ verb: "action", actionId: action.id }, { onError: springBack }));
  };
  // The last card comes straight back as the top card, so it slides back in.
  const later = () =>
    flyOut(-1, () => {
      latest.current.onPutOff();
      pan.setValue(0);
    });

  // Horizontal drags only, so the card's body still scrolls vertically and its text can be selected. Claimed before
  // the card's contents see them, so a table or code block that scrolls sideways doesn't swallow the swipe.
  const horizontal = (gesture: { dx: number; dy: number }) =>
    !latest.current.answer.mutation.isPending && Math.abs(gesture.dx) > 12 && Math.abs(gesture.dx) > Math.abs(gesture.dy) * 1.5;
  const responder = useRef(
    PanResponder.create({
      onMoveShouldSetPanResponderCapture: (_, gesture) => horizontal(gesture),
      onMoveShouldSetPanResponder: (_, gesture) => horizontal(gesture),
      onPanResponderTerminationRequest: () => false,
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
            <AskIdText ask={ask} style={styles.id} />
            <Text style={styles.age}>{age(ask.updatedAt)}</Text>
            {ask.pr && <PrBadge pr={ask.pr} styles={styles} />}
          </View>
          <Text accessibilityLabel={`${ask.title}${hostSuffix(ask)}`} style={deckStyles.title}>
            {ask.title}
          </Text>
        </View>
        <ScrollView style={deckStyles.body} contentContainerStyle={deckStyles.bodyContent}>
          {/* A wide table or code block keeps sideways drags for its own scrolling; a swipe elsewhere moves the card. */}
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
        <Text style={[deckStyles.hint, heard !== null && deckStyles.heard]} numberOfLines={2}>
          {heard ??
            (waiting
              ? "Waiting for the agent…"
              : swipe
                ? `Swipe right: ${swipe.label}`
                : single
                  ? "Last one"
                  : "Swipe left for later")}
        </Text>
        {useDictation && !ask.orphaned && (
          <MicButton
            ask={ask}
            theme={theme}
            styles={styles}
            deckStyles={deckStyles}
            onHeard={setHeard}
            onSent={props.onSpokenReply}
            locked={answer.locked}
            answer={answer}
          />
        )}
      </View>
    </View>
  );
}

/**
 * Reads the top card aloud when it comes up, and again when the agent changes its words or buttons. Reads run one
 * after another; a read whose card is no longer on top is skipped.
 */
function useReadAloud(ask: Ask | undefined, onUnavailable: () => void) {
  const paseo = usePaseo();
  const toast = useToast();
  const key = ask ? readKey(ask) : null;
  const current = useRef(key);
  current.current = key;
  const last = useRef<string | null>(null);
  const queue = useRef(Promise.resolve());
  useEffect(() => {
    if (!ask || !key) {
      last.current = null;
      return;
    }
    if (last.current === key) return;
    last.current = key;
    const text = spokenText(ask);
    queue.current = queue.current.then(async () => {
      if (current.current !== key) return;
      try {
        await readAloud(paseo, text);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
        onUnavailable();
      }
    });
  }, [key]);
}

/**
 * Dictate a reply: tap to speak, tap again to send. It reaches the ask's agent as a reply that says you are
 * listening, so the agent answers in the ask, which the deck then reads aloud.
 */
function MicButton(props: {
  ask: Ask;
  theme: PluginTheme;
  styles: Styles;
  deckStyles: DeckStyles;
  onHeard(text: string | null): void;
  onSent(): void;
  /** Out of date, or an earlier answer's outcome is unknown. */
  locked: boolean;
  /** The card's reply box: words that weren't sent, or may not have been, are kept there as text. */
  answer: Answer;
}) {
  const { ask, theme, styles, deckStyles, onHeard } = props;
  const dictation = useDictation!();
  const calls = useAskCalls();
  const undoToast = useUndoToast();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [sending, setSending] = useState(false);
  const fail = (error: unknown) => toast.error(error instanceof Error ? error.message : String(error));
  const recording = dictation.status === "starting" || dictation.status === "recording";
  const busy = sending || dictation.status === "transcribing" || (props.locked && !recording);

  useEffect(() => {
    onHeard(recording || dictation.status === "transcribing" ? dictation.partialText || "Listening…" : null);
  }, [recording, dictation.status, dictation.partialText]);
  const latest = useRef(dictation);
  latest.current = dictation;
  useEffect(
    () => () => {
      const { status } = latest.current;
      if (status === "starting" || status === "recording") latest.current.cancel();
    },
    [],
  );

  const press = async () => {
    if (!dictation.available) return void toast.show(dictation.unavailableReason ?? "Dictation is not available on this host.");
    if (!recording) return void dictation.start().catch(fail);
    try {
      const note = (await dictation.stop())?.trim();
      if (!note) return void toast.show("Didn't catch that.");
      setSending(true);
      let result;
      try {
        // The send guard checks the ask now: one locked while you were speaking is refused, nothing sent.
        result = await calls.act(ask, { verb: "reply", note, spoken: true });
      } catch (error) {
        // Asks without a host (older apps) keep today's behavior.
        if (!hostOf(ask)) return void fail(error);
        // Refused, failed, or unknown: what you said goes into the reply box, next to anything already typed there.
        const { setNote } = props.answer;
        setNote(mergeDraft(readDraft(ask.workspaceId, ask.id, hostOf(ask)?.serverId), note));
        const failure = failureOf(ask, error);
        showFailure(toast, { ...failure, message: `${failure.message} What you said is in the reply box.` });
        return;
      }
      undoToast(ask, "reply", { note, notified: result.notified, after: result.ask });
      props.onSent();
      afterAnswer(ask, queryClient);
    } catch (error) {
      fail(error);
    } finally {
      setSending(false);
    }
  };

  const label = busy ? "Sending…" : recording ? "Send" : "Speak";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={recording ? "Send what you said" : "Reply by voice"}
      disabled={busy}
      onPress={() => void press()}
      style={[styles.button, deckStyles.mic, recording && deckStyles.micActive, (busy || !dictation.available) && styles.buttonDisabled]}
    >
      <Icon
        name={recording ? "SendHorizontal" : "Mic"}
        size={14}
        color={recording ? theme.colors.accentForeground : theme.colors.foreground}
      />
      <Text style={recording ? styles.buttonPrimaryText : styles.buttonText}>{label}</Text>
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
    heard: { color: colors.foreground, fontStyle: "italic" as const },
    mic: { flexDirection: "row" as const, alignItems: "center" as const, gap: 6 },
    micActive: { backgroundColor: colors.accent, borderColor: colors.accent },
    readToggle: { marginLeft: "auto" as const },
    empty: { flex: 1, alignItems: "center" as const, justifyContent: "center" as const, gap: 12 },
    emptyText: { color: colors.foreground, fontSize: 16 },
    emptyUnsure: { color: colors.foregroundMuted, fontSize: 14, textAlign: "center" as const, maxWidth: 360 },
    notices: { width: "100%" as const, maxWidth: 560, alignSelf: "center" as const },
  };
}
