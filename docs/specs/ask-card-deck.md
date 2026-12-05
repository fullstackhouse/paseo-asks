# Ask cards: one ask at a time, then by voice

Status: stages 1 and 2 built; stage 3 not built yet.

## Context

**Persona:** the owner (the one person running the agents), away from the desk with only a phone, sometimes driving. They want to clear what blocks their agents in a few minutes, without reading a list.

**Top scenarios, ranked**

1. Go through everything waiting on you, one ask at a time, and press the agent's suggested move on most of them.
2. Put an ask off ("not now") and keep going.
3. Answer in your own words, typed or spoken.
4. Ask the agent something before answering, out loud when you can't look at the screen.

## Stage 1: the deck (this PR)

The global **Asks** screen opens on a **Cards** view; **List** switches to the filtered list and **Cards** back. It is also in ⌘K as "Go through asks one card at a time". The screen remembers the view you last used while the app runs.

```
 ✕                 6 left            🔇 Undo
┌──────────────────────────────────────────┐
│               ◇ Decision                 │
│           shop-api · checkout            │
├──────────────────────────────────────────┤
│ A3  2h                                   │
│ Keep carts in Redis or Postgres?         │
│ (body, links, PR line, previews)         │
│ [ Redis ] [ Keep cookie ]              ⋯ │
├──────────────────────────────────────────┤
│ ( Reply to the agent               🎙 )  │
└──────────────────────────────────────────┘
  └──────────── next card ─────────────┘
[      Later      ] [      Postgres       ]
```

Laid out like Slack's catch-up cards for unread threads: ✕ goes to the list, the header counts what's left, and **Undo** takes back the last Later or answer. The two big buttons are the two swipes.

- **The deck is the Needs you queue**: the same asks and order as the list (`attentionOrder`: each agent's current ask first, then oldest first, follow-ups last) and the sidebar count, so snoozed workspaces stay out. The card on top stays there while you read it: an ask that arrives meanwhile, even an older one, goes under it.
- **Swipe left puts the ask off for good.** The deck leaves it out from then on. Everywhere else it still shows: the list and split view keep it at the back of Needs you, and the counts keep counting it. The host stores when it was put off on the ask (`putOffAt`, set by `asks.put_off`), because phones have no plugin storage and it holds on every device. The agent isn't told, and the ask still waits on you. When every card is put off, the deck is empty and says how many are still in the list. **Later** does the same with a tap, and the header's **Undo** takes it back.
- **Swipe right presses the recommended button**, the one the list draws as primary, along with any text in the reply field. The owner chose this over limiting it to decisions, because they rely on the 6-second **Undo** toast. While you drag, the button's label shows on the card, and the big button right of **Later** is that button, so it isn't repeated in the card's row. The header's **Undo** takes it back while the toast's Undo still would (6 seconds). With no recommended button, or when it only opens a link, a right swipe springs back and **Later** fills the bar.
- **The card is the same detail the list shows**, full body included: links, PR state and previews, every button, ⋯ (Mark done, Discuss, Show in chat, Drop ask), and the reply field. Answering any way brings up the next card. Undo brings the ask back into the deck. The owner rejected a folded body behind Details, which kept wide content from taking swipes.
- Only horizontal drags count as a swipe, so the body still scrolls. On a touch screen a swipe works anywhere on the card except on a wide table or code block: Paseo's Markdown keeps sideways drags there for its own scrolling (see the FSH app's `docs/markdown-renderer.md`). While the deck is up it blocks the phone gestures that open the sidebar or side panel (`useBlockPanelSwipes`, fullstackhouse/paseo#318). With a mouse, dragging over text selects it as usual, so on desktop you use **Later** and the buttons.

No server, protocol or host change.

## Stage 2: answer by voice, hear the ask read aloud (built)

You speak to the agent that raised the ask, it answers by updating the ask, and Paseo reads the ask aloud. No agent talks back on its own, so this works with any agent and provider, never reloads an agent or cancels its turn, and what you hear is what the card shows.

```mermaid
sequenceDiagram
  participant You
  participant Card
  participant Agent as Agent that raised the ask
  You->>Card: Speak, talk, Send
  Card->>Agent: reply (dictated): put your answer at the top of the ask
  Agent->>Card: ask_update (new body) or ask_resolve
  Card->>You: Paseo reads the changed ask aloud
```

- **Read aloud** in the deck's header reads the top card when it comes up, and again whenever the agent changes its words or buttons. What's read is the title, the body's first paragraph as plain words (no code, tables, diagrams or links) and the options, capped at about 600 characters (`shared/spoken.ts`). Agents are told to open every body with a summary that reads well aloud.
- **The mic** in the card's reply field dictates a reply; tap again to send. The reply says it was dictated, so the agent answers in the ask's first sentences instead of the chat.
- **A replied ask stays up.** A reply moves the ask to in progress, which would take it out of *Needs you*. The deck holds it as the top card ("Waiting for the agent…") until it closes, you put it off, or you answer it with a button, so you hear the agent's answer.
- **Host:** dictation and reading aloud come from the FSH app and daemon (fullstackhouse/paseo#317: `useDictation`, `paseo.speech.synthesize`, `server_info.features.speechSynthesis`). Older apps show no mic. Older hosts turn Read aloud back off with "Update Paseo". Reading aloud uses the host's voice-mode TTS models.

## Stage 3: driving mode

The deck runs hands-free. Each card is read out as a short spoken summary: title, one line of context and the options. Diagrams, code and tables are not read out; the voice agent writes the summary from the body. You say an option, "later", "reply …" or "explain", and the next card is read after the answer.

- **Irreversible moves** (merge, deploy, publish) are not taken on a single word: the agent repeats the move and waits for "yes", or holds it until you are parked.
- The screen stays readable at a glance: the current card's title and options in large type, and the mic state.

## Open questions for later stages

- Whether a put-off ask should persist on the server (snoozed until a time), once there is a reason to come back to it on another device.
