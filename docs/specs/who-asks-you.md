# Who asks you

**Status**: Draft, waiting for approval · **Date**: 2026-12-25

## In short

The agent doing the work asks you, in its own workspace. The agent that started it sees the same ask and doesn't repeat it. Then nobody needs to write "no asks".

## What's wrong today

Agent 1 on your Mac hands work to agent 2 on the work box. To avoid asking you twice, agent 1 writes "no asks" in the instructions. If agent 1 then doesn't ask either, nobody does. On 2026-12-25 a merge, a leaked token and a cleanup were left in a chat reply this way, under a "Waiting on you" label with nothing behind it.

## The rule

| Agent | Asks you? |
|---|---|
| Works in its own workspace, whoever started it | Yes, for everything it needs from you |
| Short-lived helper inside another agent's workspace, such as a reviewer | No. It reports to that agent, which asks if needed |

An agent that starts another never writes "no asks" and never repeats the other's ask. "Waiting on you" always comes with an ask.

## What you see

```mermaid
flowchart LR
  A2[Agent 2 needs a merge] --> Ask[One ask]
  Ask --> W2[Agent 2's workspace]
  Ask --> W1[Agent 1's workspace]
  Ask --> S[Asks screen]
```

- **Agent 2's workspace:** the ask with its buttons.
- **Agent 1's workspace:** the same ask, marked with where it comes from. Answer in either place and it closes in both.
- **Asks screen:** the ask once.
- **The other machine is offline:** agent 1's workspace says it can't read that machine's asks. It never shows an old ask as current.

## No duplicates

There is one stored ask, on the machine where agent 2 runs. Other places show it; none keeps a copy. Agent 1 finds it in its own ask list, so it knows you were already asked.

## Several PRs at once

A coordinator can still offer one button for a whole series:

1. Each agent asks for its own PR.
2. The coordinator creates one ask, "Deliver all in order", that names the asks it covers.
3. Covered asks leave "Needs you" and say which ask covers them.
4. When a PR merges, its covered ask closes. If you drop the combined ask, the rest come back.

## What exists and what's missing

| Piece | Today |
|---|---|
| A child's ask also shows in its parent's workspace, same machine | Works |
| Asks screen lists every connected machine | Works |
| The parent sees the child's asks in its own list, same machine | Works |
| All three between machines, inside a workspace | Missing: Asks stops at a parent on another machine |
| One ask that covers others | Missing |
| The rule above in the agents' instructions | Missing |

The link between machines goes one way: your Mac can read the work box, not the reverse. So the Mac fetches the asks. Paseo needs one small addition for that: a plugin may call the same plugin on a connected machine.

## Order of work

1. **The rule**, and asks that cover others. This alone fixes the workspace that started this. Until step 2, an agent started from another machine names its asks in its report, so its parent knows about them.
2. **Between machines:** the Paseo addition, then the shared view in Asks.

Each step is tested with real agents: a child with its own needs, a helper, and a coordinator with three PRs. The first check is that none of them makes you see the same question twice.

## What can go

- "No asks" in the instructions agents write for each other, and in scheduled prompts. For helpers the rule already covers it.
- The special case in Asks for a parent on another machine.

"Sync asks" and the automatic reminder stay, as a safety net for agents that forget.

## Risks

- **More asks in more workspaces.** Children that were silent will ask. Covered asks keep a series down to one.
- **Agents may still write "no asks" out of habit.** Then the child follows the rule, not the brief. In a trial, 7 of 8 did.
