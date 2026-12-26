import type { PluginTheme } from "@getpaseo/plugin";
import { usePaseo } from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/react-native";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Animated, PanResponder, Pressable, Text, View } from "react-native";
import type { Ask } from "../shared/asks";
import { spokenText } from "../shared/spoken";
import { CHECKING_TEXT, emptyText } from "./all-hosts";
import {
  AskDetailBody,
  Button,
  KIND_ICONS,
  Message,
  PrBadge,
  ReplyField,
  age,
  makeStyles,
  showFailure,
  useAnswer,
  type Answer,
  type Styles,
} from "./AsksView";
import {
  askKey,
  deckCards,
  keepCurrent,
  putOffCount,
  readKey,
  releasedSwipe,
  swipeAction,
  withHeld,
} from "./deck";
import { readDraft, mergeDraft } from "./drafts";
import { failureOf, useAskCalls } from "./every-host";
import { hostOf, replyAgent } from "./hosted";
import { AskIdText, HostNotices, hostSuffix } from "./host-label";
import type { OpenAgent } from "./navigation";
import { askQueue } from "./queue";
import { afterAnswer, useAnswered, useScreenAsks } from "./screen-asks";
import { elsewhereText, nothingWaitingText } from "./categories";
import { CategoryPicker } from "./CategoryPicker";
import { takeLastUndo, useLastUndo, useUndoToast } from "./undo";
import { usePutOff } from "./put-off";
import { readAloud, useBlockPanelSwipes, useDictation } from "./voice";

/** Whether the deck reads its cards aloud; kept while the app runs, like the Cards view itself. */
let readingAloud = false;

/** What each kind of ask is called at the top of its card, like a Slack card's "Thread". */
const KIND_LABELS: Record<Ask["kind"], string> = {
  decision: "Decision",
  review: "Review",
  pr: "Pull request",
  followup: "Follow-up",
  action: "Action",
  question: "Question",
};

/** The deck's last move, for the header's Undo: a Later brings the card back, an answer runs the answer's undo. */
type LastMove = { kind: "later" | "answer"; ask: Ask };

/**
 * The asks waiting on you as a deck of cards, one at a time, for a phone, laid out like Slack's catch-up cards:
 * close, "N left" and Undo on top, the card with its reply field pinned at the bottom, and Later and the recommended
 * button under it. Swipe left to put the ask off (off the cards for good; the list still shows it), swipe right to press its
 * recommended button, or answer it on the card. The next card comes up once an answer lands; Undo brings it back.
 */
export function AskDeck(props: { theme: PluginTheme; compact: boolean; openAgent?: OpenAgent; onShowList(): void }) {
  const { theme, compact, openAgent, onShowList } = props;
  const styles = useMemo(() => makeStyles(theme, compact), [theme, compact]);
  const deckStyles = useMemo(() => makeDeckStyles(theme, compact), [theme, compact]);
  const asks = useScreenAsks();
  // A card swipe would otherwise open the app's sidebar or side panel on a phone.
  useBlockPanelSwipes?.(true);
  // Bumped when an ask is put off or comes back, which changes the deck.
  const [, setPutOffCount] = useState(0);
  const putOff = usePutOff(useCallback(() => setPutOffCount((count) => count + 1), []));
  // Answered asks stay hidden until their host's next read moves them out of the queue (or Undo brings them back).
  const [hidden, hide] = useAnswered(asks);
  // The ask you replied to by voice stays up while its agent answers.
  const [held, setHeld] = useState<string | null>(null);
  const [lastMove, setLastMove] = useState<LastMove | null>(null);
  const lastUndo = useLastUndo();
  // Asks from hosts that can't be read now stay in the deck: an answer to one waits for its host.
  const queue = askQueue(asks.asks, asks.snoozed, asks.groupOf).needs_you;
  // The card on top stays there while you read it; asks that arrive meanwhile go under it. A card Undo brings back
  // goes on top again once it is back in the deck.
  const current = useRef<string | null>(null);
  const restoring = useRef<string | null>(null);
  const deck = withHeld(
    keepCurrent(keepCurrent(deckCards(queue, hidden), current.current), restoring.current),
    asks.asks.filter((ask) => !asks.stale(ask)),
    held,
  );
  const topKey = deck[0] ? askKey(deck[0]) : null;
  useEffect(() => {
    current.current = topKey;
    if (topKey === restoring.current) restoring.current = null;
  }, [topKey]);
  const putOffNow = putOffCount(queue, hidden);
  const unsure = asks.unknown.length > 0;
  const [reading, setReading] = useState(readingAloud);
  useReadAloud(reading ? deck[0] : undefined, () => {
    readingAloud = false;
    setReading(false);
  });
  const canUndo = lastMove?.kind === "later" || (lastMove?.kind === "answer" && lastUndo !== null);
  const undo = () => {
    if (lastMove) restoring.current = askKey(lastMove.ask);
    if (lastMove?.kind === "later") {
      putOff(lastMove.ask, false);
    } else {
      takeLastUndo()?.run();
    }
    setLastMove(null);
  };

  if (asks.pending) return <Message styles={styles} text="Loading asks…" />;
  if (asks.error) return <Message styles={styles} text={`Could not load asks: ${asks.error}`} danger />;

  const [top, next] = deck;
  return (
    <View style={[styles.screen, deckStyles.screen]}>
      <View style={deckStyles.header}>
        <Pressable accessibilityRole="button" accessibilityLabel="Show as list" onPress={onShowList} style={deckStyles.headerIcon}>
          <Icon name="X" size={22} color={theme.colors.foreground} />
        </Pressable>
        <Text style={deckStyles.count} numberOfLines={1}>
          {deck.length > 0 ? `${deck.length} left` : asks.checking ? "Checking…" : unsure ? "Not all hosts answered" : "All caught up"}
        </Text>
        <View style={deckStyles.headerEnd}>
          <CategoryPicker />
          <Pressable
            accessibilityRole="switch"
            accessibilityLabel="Read cards aloud"
            accessibilityState={{ checked: reading }}
            onPress={() => {
              readingAloud = !reading;
              setReading(!reading);
            }}
            style={deckStyles.headerIcon}
          >
            <Icon name={reading ? "Volume2" : "VolumeX"} size={18} color={reading ? theme.colors.accent : theme.colors.foregroundMuted} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Undo"
            accessibilityState={{ disabled: !canUndo }}
            disabled={!canUndo}
            onPress={undo}
            style={deckStyles.headerIcon}
          >
            <Text style={[deckStyles.undo, !canUndo && deckStyles.undoDisabled]}>Undo</Text>
          </Pressable>
        </View>
      </View>
      {asks.notices.length > 0 && (
        <View style={deckStyles.notices}>
          <HostNotices notices={asks.notices} theme={theme} />
        </View>
      )}
      {top ? (
        <DeckCard
          key={askKey(top)}
          ask={top}
          workspaceName={asks.workspaceName(top)}
          hasNext={Boolean(next)}
          waiting={askKey(top) === held && top.status !== "open"}
          styles={styles}
          deckStyles={deckStyles}
          theme={theme}
          openAgent={openAgent}
          onPutOff={() => {
            if (askKey(top) === held) setHeld(null);
            restoring.current = null;
            setLastMove({ kind: "later", ask: top });
            putOff(top, true);
          }}
          onAnswered={() => {
            if (askKey(top) === held) setHeld(null);
            restoring.current = null;
            setLastMove({ kind: "answer", ask: top });
            hide(top);
          }}
          onSpokenReply={() => {
            setLastMove({ kind: "answer", ask: top });
            setHeld(askKey(top));
          }}
        />
      ) : (
        <View style={deckStyles.empty}>
          {!unsure && <Icon name="Check" size={28} color={theme.colors.statusSuccess} />}
          <Text style={[deckStyles.emptyText, unsure && deckStyles.emptyUnsure]}>
            {asks.checking
              ? CHECKING_TEXT
              : emptyText(putOffNow > 0 ? "No other asks waiting on you." : nothingWaitingText(asks.category), "No asks for you from the hosts that answered.", asks.unknown)}
          </Text>
          {putOffNow > 0 && <Text style={deckStyles.emptyText}>{putOffNote(putOffNow)}</Text>}
          {!unsure && elsewhereText(asks.category) && (
            <Text style={deckStyles.emptyUnsure}>{elsewhereText(asks.category)}</Text>
          )}
          <Button styles={styles} label="Show all asks" onPress={onShowList} />
        </View>
      )}
    </View>
  );
}

/** Under an empty deck: the asks put off still wait on you, in the list. */
function putOffNote(count: number): string {
  return `${count === 1 ? "1 ask you put off is" : `${count} asks you put off are`} still in the list.`;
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
  /** Another card waits under this one; its edge peeks out below. */
  hasNext: boolean;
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
  const { ask, workspaceName, hasNext, waiting, styles, deckStyles, theme, openAgent } = props;
  // What dictation is hearing, shown above the reply field while you speak.
  const [heard, setHeard] = useState<string | null>(null);
  const answer = useAnswer(ask, props.onAnswered);
  const calls = useAskCalls();
  const swipe = swipeAction(ask);
  const [width, setWidth] = useState(360);
  const pan = useRef(new Animated.Value(0)).current;
  const busy = answer.mutation.isPending || answer.locked;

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
  const status = heard ?? (waiting ? "Waiting for the agent…" : null);

  return (
    <View style={deckStyles.cardSlot}>
      <View style={deckStyles.stack}>
        {hasNext && <View style={deckStyles.behind} />}
        <Animated.View
          {...responder.panHandlers}
          onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
          style={[deckStyles.card, { transform: [{ translateX: pan }, { rotate }] }]}
        >
          <View style={deckStyles.cardHead}>
            <View style={deckStyles.kindRow}>
              <Icon name={KIND_ICONS[ask.kind]} size={15} color={theme.colors.foreground} />
              <Text style={deckStyles.kind}>{KIND_LABELS[ask.kind]}</Text>
            </View>
            {openAgent ? (
              <Pressable
                accessibilityRole="link"
                accessibilityHint="Opens the ask in its chat"
                onPress={() => calls.showInChat(ask, openAgent)}
                style={deckStyles.workspaceLink}
              >
                <Text style={deckStyles.workspace} numberOfLines={1}>
                  {workspaceName}
                </Text>
              </Pressable>
            ) : (
              <Text style={deckStyles.workspace} numberOfLines={1}>
                {workspaceName}
              </Text>
            )}
          </View>
          <ScrollView style={deckStyles.body} contentContainerStyle={deckStyles.bodyContent}>
            <View style={deckStyles.titleBlock}>
              <View style={deckStyles.meta}>
                <AskIdText ask={ask} style={styles.id} />
                <Text style={styles.age}>{age(ask.updatedAt)}</Text>
                {ask.pr && <PrBadge pr={ask.pr} styles={styles} />}
              </View>
              <Text accessibilityLabel={`${ask.title}${hostSuffix(ask)}`} style={deckStyles.title}>
                {ask.title}
              </Text>
            </View>
            {/* A wide table or code block keeps sideways drags for its own scrolling; a swipe elsewhere moves the card. */}
            <AskDetailBody
              ask={ask}
              styles={styles}
              theme={theme}
              openAgent={openAgent}
              answer={answer}
              replyOutside
              omitActionId={swipe?.id}
            />
          </ScrollView>
          <View style={deckStyles.replyBar}>
            {status !== null && (
              <Text style={[deckStyles.status, heard !== null && deckStyles.heard]} numberOfLines={2}>
                {status}
              </Text>
            )}
            {/* ReplyField fills a row; straight in this column its flex basis of 0 collapses it on native. */}
            <View style={styles.replyRow}>
              <ReplyField
              note={answer.note}
              setNote={answer.setNote}
              images={answer.images}
              onAddImages={answer.attach}
              onRemoveImage={answer.removeImage}
              busy={busy}
              onSend={answer.reply}
              autocompleteAgent={replyAgent(ask, answer.host.stale)}
              styles={styles}
              theme={theme}
              placeholder="Reply to the agent"
              inputStyle={deckStyles.replyInput}
              trailing={
                useDictation && !ask.orphaned ? (
                  <MicButton
                    ask={ask}
                    theme={theme}
                    deckStyles={deckStyles}
                    onHeard={setHeard}
                    onSent={props.onSpokenReply}
                    locked={answer.locked || answer.host.stale}
                    answer={answer}
                  />
                ) : undefined
              }
              />
            </View>
          </View>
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
      </View>
      {/* Swipe left is Later, swipe right is the recommended button: the same two moves as buttons. */}
      <View style={deckStyles.footer}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Later"
          disabled={answer.mutation.isPending}
          onPress={later}
          style={[deckStyles.bigButton, deckStyles.laterButton, answer.mutation.isPending && styles.buttonDisabled]}
        >
          <Text style={deckStyles.laterText}>Later</Text>
        </Pressable>
        {swipe && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={swipe.label}
            disabled={busy}
            onPress={pressSwipe}
            style={[deckStyles.bigButton, deckStyles.pressButton, busy && styles.buttonDisabled]}
          >
            <Text style={deckStyles.pressText} numberOfLines={1}>
              {swipe.label}
            </Text>
          </Pressable>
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
  deckStyles: DeckStyles;
  onHeard(text: string | null): void;
  onSent(): void;
  /** Out of date, or an earlier answer's outcome is unknown. */
  locked: boolean;
  /** The card's reply box: words that weren't sent, or may not have been, are kept there as text. */
  answer: Answer;
}) {
  const { ask, theme, deckStyles, onHeard } = props;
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

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={busy ? "Sending…" : recording ? "Send what you said" : "Reply by voice"}
      disabled={busy}
      onPress={() => void press()}
      style={[deckStyles.mic, recording && deckStyles.micActive, (busy || !dictation.available) && deckStyles.micDisabled]}
    >
      <Icon
        name={recording ? "SendHorizontal" : "Mic"}
        size={18}
        color={recording ? theme.colors.accentForeground : theme.colors.foregroundMuted}
      />
    </Pressable>
  );
}

function makeDeckStyles(theme: PluginTheme, compact: boolean) {
  const { colors } = theme;
  const column = { width: "100%" as const, maxWidth: 560, alignSelf: "center" as const };
  const bigButton = {
    flex: 1,
    minHeight: 52,
    borderRadius: 14,
    alignItems: "center" as const,
    justifyContent: "center" as const,
    paddingHorizontal: 16,
  };
  return {
    screen: { padding: compact ? 12 : 24, paddingTop: compact ? 4 : 16, gap: 10 },
    header: {
      ...column,
      flexDirection: "row" as const,
      alignItems: "center" as const,
      justifyContent: "space-between" as const,
      minHeight: 48,
    },
    headerIcon: {
      minWidth: 44,
      minHeight: 44,
      alignItems: "center" as const,
      justifyContent: "center" as const,
      paddingHorizontal: 6,
    },
    headerEnd: { flexDirection: "row" as const, alignItems: "center" as const },
    // Centered on the screen, not between the side buttons, which differ in width.
    count: {
      position: "absolute" as const,
      left: 96,
      right: 96,
      textAlign: "center" as const,
      color: colors.foreground,
      fontSize: 17,
      fontWeight: "700" as const,
      pointerEvents: "none" as const,
    },
    undo: { color: colors.accent, fontSize: 16, fontWeight: "600" as const },
    undoDisabled: { color: colors.foregroundMuted, opacity: 0.6 },
    cardSlot: { ...column, flex: 1, gap: 14 },
    // Room under the card for the next one's edge.
    stack: { flex: 1, paddingBottom: 8 },
    card: {
      flex: 1,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 18,
      backgroundColor: colors.surface1,
      overflow: "hidden" as const,
    },
    // The next card's edge, peeking out under the top one.
    behind: {
      position: "absolute" as const,
      left: 14,
      right: 14,
      bottom: 0,
      height: 40,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 18,
      backgroundColor: colors.surface2,
    },
    cardHead: {
      alignItems: "center" as const,
      gap: 2,
      paddingVertical: 12,
      paddingHorizontal: 16,
      borderBottomWidth: 1,
      borderBottomColor: colors.border,
    },
    kindRow: { flexDirection: "row" as const, alignItems: "center" as const, gap: 6 },
    kind: { color: colors.foreground, fontSize: 16, fontWeight: "700" as const },
    workspace: { color: colors.accent, fontSize: 13, maxWidth: "100%" as const },
    workspaceLink: { maxWidth: "100%" as const },
    body: { flex: 1 },
    bodyContent: { paddingBottom: 16 },
    // The detail pads its own sides; the title block matches it.
    titleBlock: { paddingHorizontal: compact ? 12 : 10, paddingTop: 14, paddingBottom: 10, gap: 6 },
    meta: { flexDirection: "row" as const, alignItems: "center" as const, gap: 8, flexWrap: "wrap" as const },
    title: { color: colors.foreground, fontSize: 19, lineHeight: 26, fontWeight: "600" as const },
    replyBar: {
      paddingHorizontal: 12,
      paddingVertical: 10,
      gap: 6,
      borderTopWidth: 1,
      borderTopColor: colors.border,
      backgroundColor: colors.surface1,
    },
    // Filled and at body size, so the field reads as a field against the card.
    replyInput: {
      borderRadius: 20,
      paddingHorizontal: 14,
      paddingVertical: 10,
      minHeight: 44,
      paddingRight: 48,
      fontSize: 16,
      lineHeight: 22,
      backgroundColor: colors.surface2,
    },
    status: { color: colors.foregroundMuted, fontSize: 13, paddingHorizontal: 4 },
    heard: { color: colors.foreground, fontStyle: "italic" as const },
    mic: { width: 38, height: 38, borderRadius: 19, alignItems: "center" as const, justifyContent: "center" as const },
    micActive: { backgroundColor: colors.accent },
    micDisabled: { opacity: 0.5 },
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
    footer: { flexDirection: "row" as const, gap: 12 },
    bigButton,
    laterButton: { backgroundColor: colors.surface2, borderWidth: 1, borderColor: colors.border },
    laterText: { color: colors.foreground, fontSize: 16, fontWeight: "600" as const },
    pressButton: { backgroundColor: colors.accent },
    pressText: { color: colors.accentForeground, fontSize: 16, fontWeight: "600" as const },
    empty: { flex: 1, alignItems: "center" as const, justifyContent: "center" as const, gap: 12 },
    emptyText: { color: colors.foreground, fontSize: 16 },
    emptyUnsure: { color: colors.foregroundMuted, fontSize: 14, textAlign: "center" as const, maxWidth: 360 },
    notices: column,
  };
}
