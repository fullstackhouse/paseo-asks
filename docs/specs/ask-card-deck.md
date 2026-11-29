# Ask cards: one ask at a time, then by voice

Status: stages 1 and 2 built; stage 3 not built yet.

## Context

**Persona:** the owner (the one person running the agents), away from the desk with only a phone, sometimes driving. They want to clear what blocks their agents in a few minutes, without reading a list.

**Top scenarios, ranked**

1. Go through everything waiting on you, one ask at a time, and press the agent's suggested move on most of them.
2. Put an ask off ("not now") and keep going.
3. Answer in your own words, typed or spoken.
4. Talk an ask through before answering, out loud when you can't look at the screen.

## Stage 1: the deck (this PR)

The global **Asks** screen gets a **Cards** view next to its filters, shown on **Needs you**. It is also in ⌘K as "Go through asks one card at a time". The screen remembers the view you last used.

```
6 waiting on you                         ☰ List
┌──────────────────────────────────────────┐
│ ◇ shop-api · checkout   A3  2h           │
│ Keep carts in Redis or Postgres?         │
│                                          │
│ (body, links, PR line, previews)         │
│ [ Postgres ] [ Redis ] [ Keep cookie ] ⋯ │
│ [ Reply to the agent…                ➤ ] │
└──────────────────────────────────────────┘
[ ← Later ]                Swipe right: Postgres
```

- **The deck is the Needs you queue**: the same asks and order (oldest first) as the list and the sidebar count, so snoozed workspaces stay out.
- **Swipe left puts the ask off.** It moves to the back of the deck, behind asks you put off earlier. Nothing changes on the server, and the ask still waits on you. Put-off asks stay at the back until the plugin reloads, like reply drafts. When every card has been put off, the deck cycles like flashcards. **← Later** does the same with a tap.
- **Swipe right presses the recommended button**, the one the list draws as primary, along with any text in the reply field. The owner chose this over limiting it to decisions, because they rely on the 6-second **Undo** toast. While you drag, the button's label shows on the card, and the footer always names it ("Swipe right: Merge (squash)"). With no recommended button, or when it only opens a link, a right swipe springs back.
- **The card is the same detail the list shows**: body, links, PR state and previews, every button, ⋯ (Mark done, Discuss, Show in chat, Drop ask), and the reply field. Answering any way brings up the next card. Undo brings the ask back into the deck.
- Only horizontal drags count as a swipe, so the body still scrolls. On a touch screen a swipe works anywhere on the card. With a mouse, dragging over text selects it as usual, so on desktop you use **← Later** and the buttons.

No server, protocol or host change.

## Stage 2: talk about one ask (built)

**Talk** on the card holds a voice conversation about the ask with its explainer, the agent **Discuss** opens. The explainer reads out the short version, you answer out loud, and it settles the ask with its asks tools. The card follows the ask live, and once the ask is settled the next card comes up and voice stops.

```mermaid
sequenceDiagram
  participant Card
  participant Asks as Asks server
  participant App as App voice mode
  participant Explainer
  Card->>Asks: asks.voice.prepare
  Asks->>Explainer: create, no first message (or wait until idle)
  Card->>App: useVoiceMode(explainer).start()
  App->>Explainer: session reloads with voice instructions
  Card->>Asks: asks.voice.open
  Asks->>Explainer: brief + "answer by voice, short"
  Explainer-->>App: speak (heard on the phone)
```

- **Voice mode can't start mid-turn.** Switching it on reloads the agent's session, which cancels a running turn. So `prepare` creates a new explainer with no first message, or waits up to two minutes for a busy one to finish. The brief goes out only after voice is on, so the first reply is spoken.
- **Every voice message says "answer with the speak tool only".** The voice-mode system prompt alone didn't make Haiku speak.
- **An explainer made for voice but never briefed** (you stopped before it opened) gets its brief with the next text Discuss. The server keeps that list in memory, so a restart loses it.
- **Host:** `useVoiceMode(agentId)` from the FSH app (fullstackhouse/paseo#316) wraps the composer's voice mode. Older apps show no mic. If voice mode is off in **Settings → Voice**, pressing Talk shows the host's reason. Voice mode also needs agents to get Paseo's tools (`daemon.mcp.injectIntoAgents`), because the agent answers through `speak`.

## Stage 3: driving mode

The deck runs hands-free. Each card is read out as a short spoken summary: title, one line of context and the options. Diagrams, code and tables are not read out; the voice agent writes the summary from the body. You say an option, "later", "reply …" or "explain", and the next card is read after the answer.

- **Irreversible moves** (merge, deploy, publish) are not taken on a single word: the agent repeats the move and waits for "yes", or holds it until you are parked.
- The screen stays readable at a glance: the current card's title and options in large type, and the mic state.

## Open questions for later stages

- Whether a put-off ask should persist on the server (snoozed until a time), once there is a reason to come back to it on another device.
