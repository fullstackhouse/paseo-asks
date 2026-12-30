Asks lifts what your agents need from you out of their chats and into one list. When an agent needs a PR reviewed, a decision made, a follow-up approved or a manual step done, it records an ask instead of burying the question in its transcript. Each ask has the buttons that answer it, such as the options of a decision or "merge" for a PR.

## How it works

Every agent created after the plugin is installed gets an `asks` MCP server with four tools: `ask_create`, `ask_update`, `ask_resolve` and `ask_list`. The server's instructions tell the agent when to use them. If an agent ends a turn waiting on the human without recording an ask, it gets one reminder. Pressing a button sends the agent a message that starts with `[asks]`. If the agent is in the middle of a turn, the message joins that turn when its provider allows it, and otherwise waits until the turn ends, so it never interrupts. Messages are written to disk before they are sent, so a plugin restart does not lose them.

When an ask starts waiting on you, you get a notification: on the device you are using, or on your phone when you are away. Asks an agent raises together come as one, about 15 seconds after the last. Tapping it opens the agent's chat, where the ask has its buttons. You get none while you are looking at that chat, or for a snoozed workspace. Once you have answered every ask in a notification, on any device, it disappears from your phone (needs an FSH Paseo host and app that support it; iOS may take a while). To turn them off on a device, mute Asks in Settings → Notifications.

A scheduled run whose agent leaves asks waiting on you is marked **Needs you** on Paseo's Schedules screen. Paseo keeps that run's workspace instead of archiving it, so the asks and their buttons stay live. Needs a Paseo host with fullstackhouse/paseo#106.

## Where you see asks

- **Asks** panel in each workspace.
- **Asks** screen in the sidebar, with every workspace's asks and a count of what is waiting. Snoozed workspaces stay out of the count. On FSH Paseo apps it lists the asks of every connected host, each answer going back to its own host, and names the hosts it can't reach. On desktop it shows the queue next to the selected ask, with keys to move through it and answer; on a phone it goes through asks one card at a time.
- Inline in the agent's chat: each ask appears where the agent created, updated or resolved it. The latest of those is kept up to date, with open asks expanded and their buttons ready; earlier ones show the ask as it was then. Agents create the ask at the end of their reply, so the buttons sit right below the explanation, with the ask's full text under them.
- **Asks** pill in an agent's composer, showing a question-bubble icon and its open count, hidden when there are none. Pressing it lists that agent's asks and offers **Refresh asks**, which tells the agent to bring them up to date.

From an ask you can pick one of its actions, reply with a note, mark it done or drop it, or open a side chat to talk it through. In the Asks panel, the Asks screen, the composer pill's list and the workspace Overview, answering an ask opens the next one waiting on you and scrolls to it. An ask an agent has taken on shows what it waits on, such as CI on a PR or the next release; you can take it over or remind the agent when nothing moves it. On FSH Paseo desktop these sit in the workspace Overview's In progress. The side chat starts read-only and already has the ask in context. When you settle it there, the main agent gets the outcome as one message. PR asks show live status, including preview deployment links, which Paseo pushes as it changes (FSH build). An agent can subscribe to be told when its PR merges, closes, its checks change or its review decision changes. A setting holds requested changes back as an ask with an Address button, so the agent starts on a review only when you say so.

## Limits

- Agents created before the plugin was installed do not have the tools.
- Asks are stored as JSON under `~/.paseo/plugin-data/asks/` on the daemon machine. Nothing leaves it.
- Lists refresh every few seconds rather than instantly.
