# Start an agent on another host from an ask

Status: spec only; not built.

## Context

**Persona:** the owner, running agents on several hosts. A locked-down work box has no saved hosts and no way to
reach the owner's MacBook, which is deliberate. Some work still has to move to the Mac: a hands-on browser session, a
trial sign-up, anything that needs the owner's own machine.

**Today:** the agent writes an ask with a shell command to paste on the Mac (`paseo run ... "$(ssh dev@work-box cat ...)"`).
The owner walks to the Mac, or gives up from the phone. The other way to do it, saving the Mac as a host on the work
box, gives the work box daemon-wide authority on the Mac (`workspace.write` is arbitrary code execution there; see
Paseo `docs/permissions.md`). That is what the isolation exists to prevent.

**Top scenarios, ranked**

1. From the phone, start the handed-off agent on the Mac with one tap and a confirm.
2. Read what the agent will be told before it starts, and change it.
3. Pick a different host or project than the one the agent suggested.
4. Know afterwards that it started, and open it.

## The rule that makes it safe

The app starts the agent, over its own connection to the destination host, after the owner confirms. The daemon that
created the ask never learns a route to the destination, never holds a credential for it, and can't trigger the start
itself. Every start comes from a click, the same authority as the owner typing `paseo run` on the Mac.

```mermaid
sequenceDiagram
  participant WB as work-box (ask owner)
  participant App as Paseo app (phone)
  participant Mac as MacBook daemon
  WB->>App: ask with a Start action (prompt, hints)
  App->>App: owner picks host + project, reads prompt, confirms
  App->>Mac: getPaseoClient(mac).workspaces.create({ agent: { prompt } })
  Mac-->>App: agent id
  App->>WB: asks.act action, note "Started on MacBook: <agent>"
```

## Action kind `start`

A fourth action kind next to `send`, `resolve` and `open`:

```ts
{
  kind: "start",
  label: "Start on MacBook",      // verb + object, like every label
  prompt: "<the full briefing>",   // required: what the new agent is told
  host: "MacBook",                 // optional hint: a host label to preselect
  project: "casteo",               // optional hint: a project name to preselect
  provider: "claude/opus",         // optional hint: provider/model to preselect
}
```

- The hints are suggestions. The owner's choice in the sheet wins, and an unknown hint only leaves the field unselected.
- `prompt` is capped (20,000 characters) and must carry the briefing itself. A prompt that only says "ssh to work-box
  and read the file" gets reviewed as one line while the real instructions arrive unreviewed. The agent instructions
  say so, and `ask_create` refuses a `start` action whose prompt is under 200 characters and names an `ssh`/`curl`
  fetch. Files the agent reads later (evidence the work box is still writing) are fine: they are data, not the task.
- Mode, permissions and tool policy never come from the ask. The new agent gets the destination's defaults for the
  chosen provider, the same as a `paseo run` without flags.
- One `start` action per ask. It is the ask's recommended move when the agent marks it so; a `resolve` "Started it by
  hand" stays useful for owners on older apps.

## Start sheet

Pressing the action, or swiping right when it is the recommended one on the deck, opens a sheet. Nothing starts from a
swipe or a single tap.

```
┌ Start on another host ───────────────────┐
│ Host      [ MacBook ▾ ]   ● online        │
│ Project   [ casteo ▾ ]                    │
│ Where     (•) New worktree  ( ) Main      │
│ Agent     [ Claude · Opus ▾ ]             │
│ Instructions from work-box                │
│ ┌───────────────────────────────────────┐ │
│ │ (prompt, full, editable, scrolls)     │ │
│ └───────────────────────────────────────┘ │
│              [ Cancel ]  [ Start agent ]  │
└──────────────────────────────────────────┘
```

- **Host:** every host from `useHosts()`, the ask's own host included (a start there is just a new agent). Offline hosts
  are listed but disabled with "offline".
- **Project:** that host's projects. A host with no projects shows "Add a project on <host> first" and disables Start.
- **Where:** a new worktree workspace by default (like Discuss), or the project's main checkout.
- **Agent:** the host's providers and models; preselected from the hint, else the host's default.
- **Instructions:** the prompt, headed with the ask's host name so the owner knows whose words these are. Editable. The
  agent gets exactly what the box shows.

## What happens on Start

1. The app calls `getPaseoClient(serverId).workspaces.create({ ..., agent: { config, prompt } })` (or `agents.create`
   in the main checkout), with `requestId`/`idempotencyKey` = `asks:<ask host>:<workspace>:<ask id>:<action id>`, so a
   retry after an unknown outcome can't start a second agent.
2. On success it calls `asks.act` on the ask's host: verb `action`, the action id, note
   `Started on <host label>: agent <agent id> in <project>`. The owner gets the usual "the human chose X" message, and the
   ask goes in progress. A toast offers **Open**, which uses `navigation.openAgent({ serverId })`.
3. A definite failure (`host_disconnected`, a create error) keeps the sheet open with the error and reports nothing.
   An unknown outcome keeps the sheet locked with **Check again**, which repeats the create with the same key; the
   host either returns the existing agent or creates it once.
4. If the start succeeds but `asks.act` fails, the agent runs and the ask is unchanged. The card shows "Started on
   MacBook; the agent wasn't told" with **Tell agent**, which retries the act. The existing unknown-outcome rules for
   answers (`guardSend`, `settle`) cover the act.

Undo after a start undoes the act (the owner's message), not the agent: the toast says "Agent keeps running on MacBook".

## Where it shows

Every surface that shows the card: chat card, workspace panel, Asks screen, deck, Overview. On the every-host screen
the act goes to the ask's host (`routeFor`), as every answer does today.

## Agent instructions

One line, kept inside the 4096-character MCP limit (`test/phase2.test.ts`):

> Work that must run on another machine: a `start` action with the whole briefing as prompt; the human picks the host.

## Compatibility

- `ACTION_KINDS` gains `start`. A client older than this parses an ask with a `start` action as invalid, and the
  every-host screen reads asks with whichever plugin client the app loaded. So `asks.list` takes an optional
  `actionKinds` input; a client that doesn't send `start` gets the ask without that action
  (`COMPAT(start-action): remove after 2027-06-01`). The body still explains the handoff and the `resolve` fallback is
  still there.
- `start` needs `getPaseoClient` (FSH apps from fullstackhouse/paseo#347). Without it the action button is disabled
  with "Update Paseo to start agents on other hosts".
- No Paseo daemon change.

## Out of scope

- Starting without the owner's confirmation, from schedules or from another agent.
- Moving files between hosts. The new agent fetches what it needs with the owner's own access, as today.
- Scoped daemon grants (per-workspace `workspace.write`). That is the daemon-side way to allow pushes and belongs in
  Paseo, not here.

## Open questions

1. Should the sheet remember the last host and project per ask host, so the second handoff from work-box preselects
   the Mac without a hint? Recommendation: yes, in memory only, like the deck's put-off order.
2. Should a start from a phone be allowed into the destination's main checkout at all, or only a new worktree?
   Recommendation: allow both, default new worktree.

## Verification

- Unit: action schema (prompt cap, ssh-only refusal), `actionKinds` filtering, idempotency key, sheet defaults from
  hints, the act note.
- e2e: two sandbox daemons; an ask on A with a `start` action; the test drives the app's start path against B and
  checks one agent on B with the exact prompt, A's ask in progress with the note, and a retry with the same key
  creating nothing new.
- Manual: phone app connected to a work box and a Mac, start from the deck, open the agent on the Mac.
