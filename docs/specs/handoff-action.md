# Hand off an ask's work to another host

Status: spec only; not built. Depends on Paseo's "Continue on another host" sheet
(fullstackhouse/paseo#358, stage 2: `openContinueOnHost` in `@getpaseo/plugin/client`).

## Context

**Persona:** anyone with two or more Paseo hosts in their app.

**Problem:** an agent on one host finds work that must run on another (a browser on the laptop, a login only that
machine has). It can't start an agent there, by design when the host is sandboxed. Today it writes an ask with a
shell command for you to paste on the other machine.

**Scenario:** the ask shows **Continue on another host**. You tap it, check the host, project and briefing in Paseo's
sheet, and start. The agent hears that it started and where.

## Action kind `handoff`

A fourth action kind next to `send`, `resolve` and `open`:

```ts
{
  kind: "handoff",
  label: "Continue on MacBook",   // verb + object
  prompt: "<the full briefing>",   // required: what the new agent gets
  host: "MacBook",                 // optional hints: preselect only
  project: "casteo",
  provider: "claude/opus",
}
```

- `prompt` carries the briefing itself (cap 20,000 characters). `ask_create` refuses a handoff whose prompt is under
  200 characters and only names an `ssh`/`curl` fetch: you'd confirm one line while the real task arrives unread.
- At most one `handoff` action per ask.
- Hints never decide anything. Mode and permissions always come from the destination's defaults (Paseo's sheet
  enforces this).

## Pressing it

Pressing the action, or swiping right on the deck when it's the recommended one, calls
`openContinueOnHost({ sourceServerId: <ask's host>, prompt, hints, requestId: "asks:<host>:<workspace>:<ask>:<action>" })`.

- `{ started: true, serverId, agentId }` → `asks.act` on the ask's host: verb `action`, the action id, note
  `Started on <host label>: agent <agentId>`. The ask goes in progress, as for any action. A toast offers **Open**.
- `{ started: false }` (cancelled) → nothing.
- The act failing after a start → the card shows "Started on <host>; the agent wasn't told" with **Tell agent**,
  which retries the act. The existing answer rules (`guardSend`, `settle`) cover it.
- Undo undoes the message to the agent, not the started agent: the toast says "Agent keeps running on <host>".

On the every-host screen the act goes to the ask's host (`routeFor`), like every answer.

## Agent instructions

One line, within the 4096-character MCP limit (`test/phase2.test.ts`):

> Work that must run on another machine: a `handoff` action with the whole briefing as prompt; the human picks the host.

## Compatibility

- `ACTION_KINDS` gains `handoff`. Older clients would reject the ask, so `asks.list` takes an optional
  `actionKinds` input and leaves `handoff` actions out for clients that don't send it
  (`COMPAT(handoff-action): remove after 2027-06-01`).
- Without `openContinueOnHost` (older app) the button is disabled with "Update Paseo to continue on another host".

## Verification

- Unit: schema (cap, fetch-only refusal), `actionKinds` filtering, request id, act note per result.
- e2e: a fake `openContinueOnHost` returning started / cancelled; check the act and the agent's message.
- Manual: two hosts in one app; press the action from the deck, confirm, open the agent on the destination.
