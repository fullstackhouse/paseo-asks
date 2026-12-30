# Asks for Paseo

Asks is a [Paseo](https://paseo.sh) plugin. It lifts what your agents need from you out of their chats and into one list. When an agent needs a PR reviewed, a decision made, a follow-up approved or a manual step done, it records an **ask**. Each ask carries the buttons that answer it, and pressing one sends the answer back to the agent that raised it.

| Workspace panel, a decision with a markdown brief | Every workspace, on a phone, a PR ask expanded |
|---|---|
| ![Asks panel in a workspace](docs/panel.png) | ![Asks across workspaces on a phone](docs/phone.png) |

![An ask shown inline in the agent chat](docs/chat.png)

![Asks in progress opened in the Overview: nothing moving and just reminded, CI running, agent archived](docs/overview-in-progress.png)

<sub>The screenshots render the plugin's own React Native components with sample data, using react-native-web (`preview/`). Inside Paseo they sit in its panel and screen chrome.</sub>

## What you can do with an ask

- **Pick an option.** A decision's options are buttons below the ask, and the agent's recommendation is the highlighted one. The agent gets `[asks] A3 resolved: b: squash-only`.
- **Hand work back.** A PR or follow-up offers actions such as "Merge (squash)". Pressing one sends the agent that exact instruction and shows the ask as *in progress*, with what you chose, until the agent closes it. An in-progress ask hides its buttons, so it goes back to waiting on you when the agent gives it new actions, when the agent is archived, or after a day with the agent not running. An agent whose turn ends while it holds an in-progress ask gets one reminder to reopen it if the next move is yours. Agents note what an in-progress ask waits on ("CI on #12"); an ask on a PR says it from the PR when they don't (*CI running*, *review requested*, *merged · waiting on the agent*).
- **Reply.** The field under the buttons sends the agent your own answer (Enter on desktop). Text in it also goes along as a note with any button or menu item.
- **More (⋯).** *Mark done*, *Discuss*, *Fork in a new workspace…*, *Show in chat* and *Drop ask*, in the host's menu (a bottom sheet on phones). Hosts without a plugin menu show them as text buttons.
- **Fork in a new workspace…** Hands this one ask to a new agent, for when the ask is something its host can't do (a login or a secret only another machine has) or work you want done elsewhere. It opens Paseo's **Fork in a new workspace** for the agent that asked, with its chat attached and a prompt to take over the ask; you pick the host, project and agent and start it (or leave, and nothing changes). Once it starts, the ask is marked done with a link to the new agent, and the asking agent is told to leave that ask and carry on with everything else in its workspace. To move all of a workspace's work, fork the chat itself from Paseo and archive the original workspace. FSH Paseo with `forkAgentInNewWorkspace`; elsewhere the entry is absent.
- **Undo.** Every answer (a button, a reply, *Mark done*, *Drop ask*, *Take over*, *Remind agent*) shows a toast with **Undo** for 6 seconds. Undo puts the ask back as it was and your reply text back in the field. An answer still waiting for the agent's turn to end is dropped, so it never hears of it; an agent that already got it is told, steered into its running turn where the provider allows, to stop and undo what it started (`[asks] A3 (…): the human undid their last answer (they chose "Merge")…`). Undo can't take back what the agent already finished, such as a merge. Once the agent has changed the ask, Undo says there is nothing to undo. Hosts without toast buttons (before fullstackhouse/paseo#311) show the toast without Undo.
- **Discuss.** Opens a workspace of its own for this one ask, titled *Explain A3: …*: a fresh worktree of the main agent's repo, branched off its default branch, with an agent on the main agent's model that already knows the ask and the main agent's latest reply. It starts by explaining the ask (with the `/explain` skill when installed: the short version with an example, what each option leads to, a recommendation), then takes your questions. It is told to write only in its own worktree (notes, figures) and to only read the main agent's checkout. It runs in the main agent's mode, so that is an instruction, not a sandbox. That workspace's Asks panel and pill list A3 too, with its buttons, so you can answer it right there; anything else the explainer needs from you becomes an ask of its own, numbered after A3. When you settle it in the chat, the explainer closes the ask and the main agent gets the outcome as one message: `[asks] A3 resolved in a side chat: … Summary: …`. A button you press there reaches the main agent as usual, and the explainer is told, so it does not settle the ask again. Meanwhile the ask shows *Being discussed in Explain A3: …*, which jumps there, and Discuss reopens it (pressing it twice while the workspace is being made still gives one). Once you have answered an ask, Discuss only reopens its existing discussion. Archiving the explainer, or the main agent reopening the ask, ends the discussion, and Discuss starts a new one. Where no workspace can be made (the main agent is not in a git repo), Discuss opens a read-only side chat in the ask's own workspace instead; it is not told to raise asks of its own, and is never reminded to.
- **Show in chat.** Opens the chat of the agent that raised the ask, scrolled to where it last created or updated it (FSH hosts with `openAgent({ timelinePosition })`; elsewhere at the chat's end).
- **Links to local files open in Paseo.** A `file:///…/index.html#Q1` link opens in a file tab of the ask's workspace, HTML as a page at its anchor. A link that would open nothing (a missing file, a folder, a scheme Paseo blocks) is refused when the agent creates the ask, with what to use instead.
- **PR links open in the Inbox.** A GitHub PR link on an ask, and its PR status line, open that PR's review screen in [paseo-inbox](https://github.com/fullstackhouse/paseo-inbox); GitHub is a tap away from there. Without the Inbox, or on a host that can't open another plugin's screen (not the FSH build), they open GitHub. Links inside the ask's text still open GitHub.

PR asks show live status from Paseo's PR service (the FSH build with fullstackhouse/paseo#285; older builds show the status last read): open, merged or closed, checks, review decision and conflicts, plus the head commit's preview deployments (GitHub Deployments with an environment URL, e.g. Vercel) as chips that open the preview when ready, or the logs while deploying or failed. An agent that subscribed to a PR ask is told when it merges, closes, its checks pass or fail, a preview becomes ready, or its review decision changes. While checks run, a PR ask can already carry a *Merge … when green* button: the agent merges once they pass, and fixes them first if they fail. To decide yourself when an agent works a review, turn off **Settings → Plugins → Asks → Tell agents about requested changes**: a reviewer requesting changes then raises an *Address review comments on PR #N* ask instead, and the agent starts only when you press its button. Agents are also told to leave requested changes to that ask; agents started or resumed before you change the setting keep the rules they started with.

To tune how often agents ask, set **Settings → Plugins → Asks → How often agents ask**: *Fewer* has agents ask only when blocked or a choice is costly, and mention optional work in their reply instead of raising a follow-up ask; *More* has them ask when unsure, even about small choices. At every setting agents decide reversible choices that have a clear pick themselves and list them in one *Assumptions I made* ask you can overturn, fix gaps their own change creates in the same PR (a new one once it has merged) without asking whether to, give a stack of PRs one ask whose button runs the repo's delivery move on each in order, offer a code follow-up as *Fix and ship* (the fix and its merge in one click, recommended) beside *Fix, stop at ready*, and report a step a permission check blocked instead of asking again. It applies to agents started after you change it.

The reply field suggests what the agent's own chat does, on FSH Paseo apps whose plugin `TextInput` takes `autocompleteAgent`: `/` lists the asking agent's skills, `@` its files and `#` pull requests. Commands such as `/compact` are left out, because a reply reaches the agent inside an `[asks]` message. The list is off while the ask's host can't be read or its agent is archived.

## Where asks show up

- an **Asks** panel in each workspace, in the main area or the explorer (its **+** menu, or ⌘K: "Open asks for this workspace"). A child agent's asks show in its own workspace and in its parent agent's, even when the child runs in a background workspace, so a lead's panel holds what its children need from you;
- an **Asks** screen in the sidebar, covering every workspace, with a count of what's waiting (asks in snoozed workspaces still list but leave the count). On FSH Paseo apps with `getPluginRpc` (fullstackhouse/paseo#347) it covers **every connected host** that runs Asks, and Paseo's host picker leaves its header (see [Several hosts](#several-hosts));
- once you have sidebar project categories, the Asks screen gets a category picker (in the screen header next to ✕ on Paseo apps that draw plugin header controls, fullstackhouse/paseo#413; elsewhere beside the filters and in the cards' header) with the sidebar switcher's choices: **All projects**, each category, **Uncategorized**. It narrows the list, the split view and the cards to asks from that category's workspaces; asks from workspaces this device doesn't list (archived, say) show only under All projects. The sidebar's Asks count counts only that category too. Picking a category in the sidebar sets the Asks filter to it; a different pick on the Asks screen holds until you change the sidebar's category again. With a category picked and nothing in it waiting on you, the screen says so by name and counts the asks waiting in other categories. The pick lasts until the app restarts. FSH Paseo apps from fullstackhouse/paseo#320.
- on a wide window, that screen is a **split view**: the queue (Needs you, In progress, Other) on the left, the selected ask in full on the right with its buttons, ⋯ menu and reply field. Drag the line between them to resize the queue; the width is kept. Answering an ask selects the next one; **Later** sends it to the back of Needs you and takes it off the phone's cards for good, as a swipe left does there. Keys: **J/K** or the arrows move, **1–9** press the ask's buttons, **R** goes to the reply field (Escape leaves it), **L** is Later.

  ![Asks across workspaces on desktop](docs/desktop.png)
- on a phone, **Cards**, what that screen opens on (**List** switches to the filtered list; ⌘K: "Go through asks one card at a time"): the asks waiting on you one card at a time, made for a phone and laid out like Slack's catch-up cards: **✕**, *N left* and **Undo** on top, the card with its reply field pinned at the bottom, and **Later** and the recommended button under it. Swipe left (or **Later**) to put an ask off: it leaves the cards for good, on every device. The list, the split view and the counts still show it (at the back of Needs you), and its agent isn't told. Swipe right (or the big button) to press its recommended button; the card shows that button's name while you drag. **Undo** in the header takes back your last Later or answer (answers within the toast's 6 seconds). Tap the workspace name under the card's kind to open the ask in its chat, as **Show in chat** does. Each card has the ask's other buttons, ⋯ menu and reply field, and the next card comes up once you answer. Turn on **Read aloud** to hear each card, and press the mic in the reply field to answer by voice: your words go to the ask's agent, it answers by updating the ask, and you hear the change (FSH Paseo with dictation and speech). A hands-free driving mode is planned in [docs/specs/ask-card-deck.md](docs/specs/ask-card-deck.md).

  ![Asks as cards on a phone](docs/cards.png)
- **inline in the agent's chat** (this host's agents only), where it called `ask_create`, `ask_update` or `ask_resolve`: the tool row becomes the ask. The agent's latest call on an ask shows it live, open asks expanded with their buttons first, then the body; earlier calls show the ask as that call left it, read-only and folded (an update lists what it changed), so scrolling back reads as history (**Settings → Plugins → Asks** can fold the body behind a **Details** link). Agents are told to create the ask before their final reply, so the turn ends on their answer, which a collapsed turn keeps visible;
- a question-bubble pill in an agent's composer with the workspace's waiting count, shown only while something waits on you. Pressing it lists the workspace's asks, that agent's first (others with **Show in chat**), with a **Refresh asks** button that tells the agent to bring them up to date: create asks it skipped, and update or resolve stale ones.
- on FSH Paseo desktop, a workspace summary item per workspace with asks (count, whether asks wait on you, and each waiting ask for the host's Overview; 0 when none wait). Asks in progress list in the Overview's *In progress*, snoozed workspaces too, each with what it waits on. Opened there, one shows the start of its body, *Waits on … · taken 20m ago · last moved 5m ago* (in the warning tone when the host sees nothing moving it), its links, and **Take over** (open again with its buttons; the agent gets `[asks] A3 (…): the human took it over`), **Remind agent** (the agent gets `[asks] A3 (…) shows nothing moving: update it or hand it back`; the ask reads *Reminded* until the agent changes it; absent once the agent is archived) and **Show in chat**. With the host setting **Entering a workspace opens the Explorer sidebar**, entering a workspace with a new waiting ask opens the Asks panel in Explorer. Hosts without `addWorkspaceSummaryItem` skip it.

## Several hosts

When the app is connected to several Paseo hosts and can call this plugin on each (`getPluginRpc`, FSH apps from fullstackhouse/paseo#347), the Asks screen and its sidebar count cover all of them. Workspace panels, composer pills, chat cards and the Overview keep showing their own host's asks.

- **One list.** Asks from every online host with Asks, in every filter, the split view and the cards. An ask is told apart by host, workspace and id, since workspace and ask ids repeat across hosts. With more than one host configured, each ask names its host (*A3 · work-box*, also in its accessible name); with one host the screen looks as it always did.
- **Answers go to the ask's host.** Buttons, replies, Mark done, Drop, Take over, Remind, Undo, Discuss and Show in chat go to the host the ask was read from, never to the selected one, and nothing is retried. Show in chat and Discuss open the agent on that host.
- **Unknown outcome.** Whenever a failed send doesn't prove nothing was sent (a dropped connection after it went out, no answer within the app's 60 s limit, an error from the host, an answer this version can't read), the card says *This may or may not have reached work-box*, keeps your text (dictated words included) and turns every way of answering off. A read of that host settles it as *It reached work-box* only when the ask shows that exact answer. Otherwise it says *There's no sign it reached work-box. It may still arrive, so check before sending again* and stays locked until you press **I've checked**; it never says it didn't arrive, and never offers a one-tap resend. If the answer arrives later anyway, the card still says it reached and clears the text that went with it.
- **One check before sending.** Every way of answering (buttons, reply, Enter, number keys, swipe, voice, the menu, Take over, Remind) goes through one check against the host's current state: nothing is sent while that host can't be read or an earlier answer's outcome is unknown, and a second tap while the first answer is on its way is refused. After an answer goes through, the ask can't be answered again (only undone) until a read of its host that started after the answer comes back: the card says *Sent to work-box. It can be answered again once work-box confirms it*, and it leaves Needs you meanwhile, so an older read can't bring it back with working buttons. Undo, offered right after an answer, skips the host check and this lock; after an Undo the ask waits for a fresh read the same way.
- **Hosts that can't be read.** An offline host is normal (a laptop asleep), so it gets no notice; an empty view still names it. A dropped connection or a re-read after reopening the app shows nothing for its first 10 seconds, since it usually ends by itself; answers given meanwhile wait the same way. Asks this app session already read from it stay where they were (Needs you and the cards included), shown as of that read: a button, reply, Mark done or Drop waits on this device (Undo or **Take back** cancels it) and goes out on the first fresh read once the host is back, only if that read shows the ask unchanged; otherwise nothing is sent and the text goes back in the reply box. Later stays on this device. Discuss, voice and the agent's chat need the host. Without such a read, only the empty view says what's waiting there isn't known. A host without Asks, with a different Asks version, with a failing handler, or not answering within 10 seconds gets its own notice; the other hosts keep working. While any host isn't known, no empty view says nothing is waiting.
- **The count** adds up waiting asks on hosts whose asks are current, leaving out each host's snoozed workspaces, and shows a warning mark (its accessible label names the hosts) when an online host can't be counted, or an ellipsis while a first read is still running.

Each host is read once for the count and the screen, followed by its change subscription; the poll is the backstop, every 30 seconds while the subscription is live and every 4 seconds without one (older Asks). Polls pause while the app is hidden (web and desktop: the page's visibility; native: the app in the background) and run again as soon as it is back; after more than 30 seconds hidden, a host without a live subscription, and on a phone every host (the OS may have suspended the connection), doesn't count as current (answers wait) until a read that started after the return comes back. Offline hosts are not read. Other hosts' asks are kept in memory only. Apps without `getPluginRpc` keep the one-host screen and Paseo's host picker.

## How it works

```
agent ──stdio MCP──▶ bridge.mjs ──HTTP 127.0.0.1──▶ plugin server ──▶ ~/.paseo/plugin-data/asks/
  ▲                    (inherits PASEO_AGENT_ID,                  │  workspaces/<id>.json, outbox.json
  │                     so every call knows its caller)           │
  └──── "[asks] …" message, steered into the turn or held ────────┘
```

- Every agent created after the plugin is installed gets an `asks` MCP server with `ask_create`, `ask_update`, `ask_resolve` and `ask_list`. Its instructions tell the agent when to use them, so no `CLAUDE.md` edit is needed.
- Agents sometimes ask in chat and skip `ask_create`. When a turn leaves no ask open (no `ask_create` or `ask_update` whose ask is still open) and its reply names none of its workspace's open asks (for an explainer, the ask it explains counts too), a short-lived child agent on the same provider (its cheapest model) judges whether the reply leaves anything for the human; if so, the plugin sends one `[asks]` reminder. If that check fails, a question mark in the last paragraph decides. Resolving or listing asks doesn't count as recording: a turn that closes the last ask often still lists what waits on you. Its answer is never reminded again. The reminder, like the one about asks left in progress, tells the agent to send its last reply again in full: a collapsed turn shows only the last message, so a bare "no ask" or ask id there would hide the answer.
- Answers are written to an on-disk outbox first. On providers that take a steer (Claude, Codex, OpenCode, Pi), they join the agent's running turn right away. On others they wait until the turn ends, because a prompt sent mid-turn would interrupt it. Several answers are batched into one message. A plugin restart loses nothing.
- If the agent that raised an ask is archived, the ask is marked *orphaned*: you can still close it, and nobody is notified.

## Install

Paseo 0.12 or newer, with plugins enabled on the daemon. `gh`, if on the daemon's PATH or installed in `/opt/homebrew/bin`, `/usr/local/bin` or `/usr/bin`, adds live PR status.

```bash
git clone git@github.com:fullstackhouse/paseo-asks.git
cd paseo-asks && npm install
paseo plugin install "$PWD"
paseo plugin ls            # paseo-asks should be "running"
```

Agents that already exist don't get the tools. Start a new agent.

## From a terminal

The plugin writes the port and token of its local listener to `~/.paseo/plugin-data/asks/server.json`, so scripts can do what the UI does:

```bash
S=~/.paseo/plugin-data/asks/server.json
P=$(jq -r .port $S); T=$(jq -r .token $S)
curl -s -H "authorization: Bearer $T" -X POST localhost:$P/act \
  -d '{"workspaceId":"wks_…","id":"A3","verb":"action","actionId":"a2"}'   # or "done", "drop", "reply" (+ "note"), and on an in-progress ask "reopen" or "remind"
curl -s -H "authorization: Bearer $T" -X POST localhost:$P/discuss -d '{"workspaceId":"wks_…","id":"A3"}'
```

## Develop

```bash
npm run typecheck      # client and server tsconfigs
npm test               # vitest: store, outbox, tools, discussions, PR watching
paseo plugin reload paseo-asks && paseo plugin logs paseo-asks
cd preview && npm install && npm run dev   # the UI with sample data, at localhost:5199
```


## Design decisions

- **Agents report asks themselves.** Nothing reads transcripts to find them: only the agent knows what it is waiting on.
- **Four fixed action kinds** (`send`, `resolve`, `open`, plus the built-in Discuss). Agents supply labels and prompts, never arbitrary behaviour.
- **One writer per checkout.** Work goes back to the main agent. A discussion is told never to touch its checkout (the fallback side chat is also read-only by mode) and ends with an outcome on the ask. Only the agent linked on the ask can act on it from another workspace.
- **Push, never interrupting.** Answers reach the agent as prompts from a disk outbox, steered into a running turn or held until it ends.
- **External events only if subscribed,** so polling `gh` never wakes an agent for nothing.

## Limits

- Lists refresh by polling (every 4 s, and every 8 s for pill counts). Paseo has no plugin channel for pushing updates to the app.
- An explainer's workspace stays after the ask is settled; archive it when you are done with it.
- The fallback side chat needs a provider with a read-only mode. Claude has `plan`; with any other provider, Discuss reports an error there.
- It's unverified whether agents created before a daemon restart keep the tools after it.
