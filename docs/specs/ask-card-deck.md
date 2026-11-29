# Ask cards: one ask at a time, then by voice

Status: stage 1 built in this PR; stages 2 and 3 are not built yet.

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

## Stage 2: talk about one ask

A mic on the card starts a voice conversation about that ask with the explainer agent that **Discuss** already creates. It reads the ask aloud, you talk, and it answers the ask with the asks tools it already has. The card follows the ask live: it updates in place, or the next card comes up once the ask is settled.

Needs a host change: Paseo has dictation, a realtime voice agent and spoken replies, but the plugin SDK exposes none of them. Add to the FSH fork's `@getpaseo/plugin/client`: dictation into a text field, and a voice session attached to an agent (start, stop, state), behind a `server_info.features` flag. Older hosts hide the mic.

## Stage 3: driving mode

The deck runs hands-free. Each card is read out as a short spoken summary: title, one line of context and the options. Diagrams, code and tables are not read out; the voice agent writes the summary from the body. You say an option, "later", "reply …" or "explain", and the next card is read after the answer.

- **Irreversible moves** (merge, deploy, publish) are not taken on a single word: the agent repeats the move and waits for "yes", or holds it until you are parked.
- The screen stays readable at a glance: the current card's title and options in large type, and the mic state.

## Open questions for later stages

- Which voice provider the host's voice agent uses for the explainer, and whether it can be the same agent as Discuss or must be a separate realtime session that calls the asks tools.
- Whether a put-off ask should persist on the server (snoozed until a time), once there is a reason to come back to it on another device.
