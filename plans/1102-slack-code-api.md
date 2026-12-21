# #1102 — Slack Code API in Pinet

Status: implemented as opt-in Code channel support (option C below). Verified live in the
cyberM workspace on 2026-12-21.

## Sources (re-checked 2026-12-21)

- https://docs.slack.dev/ai/slack-code/ and `/lifecycle`, `/code-channel-properties/`,
  `/agent-slash-commands/`
- https://docs.slack.dev/reference/methods/agents.conversations.create/ (and setProperties,
  setView, removeView, archive)
- https://docs.slack.dev/ai/agent-sessions and https://docs.slack.dev/ai/migrating-to-agent-messaging
- https://docs.slack.dev/reference/events/agent_session_stopped/

Changes since the October investigation: `setView` gained `list` and `pull_request` view
types (PR tabs need the Slack Code GitHub App), `setProperties` takes
`code_channel.pr_status` (`open|draft|merged|closed|blocked`), `removeView` takes `view_key`
or `view_id`, and `assistant_view` is slated for deprecation in February 2027.

## What Slack offers

- **Code channels** (`agents.conversations.*`, scope `code_channels:manage`, manifest
  `features.code_channels.enabled`). A channel is one agent session with a status, a
  context bar (≤5 items) and view tabs. Created from an origin message, Slack matches its
  privacy, invites its author and posts a session card in the origin conversation.
  `session_id` makes creation idempotent. Convention: reply top-level and without needing
  an @-mention.
- **Agent sessions** (`agents.sessions.setStatus|rename`, scope `chat:write`):
  `processing|active|suspended|closed`, thread sessions (with `thread_ts`) or whole code
  channels (without). Subscribing to `agent_session_stopped` shows a native stop button
  while `processing`.

## Slack app setup (done)

The live Pinet app (A0AS75ZJZNW) manifest was edited in app settings and reinstalled to
cyberM:

- `features.code_channels.enabled: true` (no `slash_command_url`; Socket Mode delivers agent
  slash commands)
- bot scope `code_channels:manage`
- bot event `agent_session_stopped`

The `assistant_view` → `agent_view` switch was **not** needed and was not made (it is
irreversible). The reinstall kept the same bot token. `slack-bridge/manifest.yaml` carries
the same three additions so `pnpm deploy:slack` and fresh installs match.

## Design

One idea carries the integration: **a code channel is a Pinet thread whose thread key is
the channel ID.** Everything thread-keyed then works unchanged:

- **Ownership and routing.** `code_channel op=create` calls `noteThreadReply(channelId,
channelId)`, which tracks and claims the key for the creating agent (broker DB claim in
  broker mode, local map in single-player).
- **Inbound.** `classifyMessage` treats any message in a channel whose ID is a known thread
  key as belonging to that key, with or without a mention, top-level or threaded.
- **Outbound.** `slack_send thread_ts=<channelId>` posts top-level: the Slack adapter and the
  direct path drop `thread_ts` when it equals the channel (`resolveSlackReplyThreadTs`).
- **Status.** `setSlackThreadStatus` maps a code channel key to
  `agents.sessions.setStatus` without `thread_ts` (non-empty → `processing`, empty →
  `active`). The existing begin-on-inbound / clear-on-reply / 90 s heartbeat applies.
- **Stop button.** `agent_session_stopped` becomes the same `pinet:control interrupt` the
  interrupt reaction already sends (broker) or aborts the turn (single-player), after
  clearing the status so the heartbeat stops re-asserting `processing`. It is accepted only
  for allowlisted users on owned/authorised threads. Because the event subscription turns
  on the stop button everywhere Pinet sets `processing`, ordinary Pinet threads get the same
  handling (unit-tested; only the code channel path was exercised live).
- **Ownership enforcement (#855).** Top-level posts and code channel session calls carry no
  `thread_ts`, so the broker's pre-send ownership check now falls back to the channel key:
  a follower cannot `chat.postMessage` into, or call `agents.sessions.*` /
  `agents.conversations.*` (other than `create`) on, a code channel another agent owns.
  Ordinary channels without an owned key are unaffected.
- **No channel key leaks to Slack as `thread_ts`.** `upload`, `schedule` and the
  single-player unauthorised-user reply drop it; `react` needs an explicit message
  `timestamp`; `read_channel` reads history; `export` points at `read_channel`. The
  mixed-participant mention guard does not apply inside code channels.
- **Read.** `slack read thread_ts=<channelId>` reads channel history (chronological) instead
  of `conversations.replies`.
- **Tool surface.** One cold dispatcher action, `slack` `code_channel`, with
  `op=create|info|status|rename|context|view|remove_view|archive`. Request building and
  validation live in `slack-code-channels.ts`. Recipe and "when to open a channel"
  guidance live in the lazily loaded `slack-bridge` skill, not the hot prompt. Guardrail
  name: `slack:code_channel` (a write tool).

Opt-in: nothing changes for existing threads until an agent opens a code channel. The only
always-on effect is the stop button on processing sessions, which now interrupts the turn.

## Live verification (cyberM, 2026-12-21)

Using the worktree build against the real Pinet app and Thomas's Slack session:

1. Thomas posted an origin message in #pinet-control.
2. `code_channel op=create thread_ts=<origin>` created `Pinet #1102 E2E`; Slack invited
   Thomas and posted a "Started a session with @Pinet" card in #pinet-control.
3. `op=context` (repo, branch, `pr_status=draft`) and `op=view` (diff) rendered the context
   bar and Code tab.
4. A second Socket Mode connection running the worktree `SlackAdapter` received Thomas's
   un-mentioned top-level message as `threadId=<channelId>` and replied top-level; status
   went `processing` → `active`.
5. A "hold" message left the session processing; Slack showed "Stop agent"; pressing it
   delivered `agent_session_stopped` (channel-wide, no `thread_ts`), which became a Pinet
   interrupt inbound and moved the session to `active`.
6. `slack read thread_ts=<channelId>` returned the channel history; a summary was posted
   with `post_channel` and `op=archive summary_ts=<ts>` archived it (the origin card shows
   "Archived").

The harness filtered all non-test events; none were received during the window, so no live
traffic was diverted from the running broker.

## Limitations

- One shared bot: every Pinet agent appears as the same "Pinet" agent in a code channel.
  Routing inside Pinet is still per agent via the thread key.
- Threaded replies inside a code channel are routed to the channel session and answered
  top-level; Pinet does not keep per-thread sub-sessions there (Slack forbids separate
  sessions in a code channel's threads anyway).
- Code channels the agent did not create (opened from Slack's own UI or another app) are
  not auto-adopted; a mention there routes as an ordinary channel mention.
- `slack_send` through the broker does not return the posted `ts`, so use `post_channel` for
  the summary message whose `ts` goes to `op=archive`.
- Agent slash commands (`setCommands`), canvas content APIs (`getCanvas`,
  `setCanvasContent`) and `code_channel_action` events are not wired up yet.
- PR tabs need the Slack Code GitHub App connected; until then `setView` may warn
  `github_not_connected` and a diff view is the fallback.
- A reply clears the session status to `active`, so `op=status status=suspended` lasts only
  until the agent's next message. Archiving does not release the Pinet claim on the key.
- The stop button is not separately configurable: any allowlisted user can stop an owned
  session (same bar as messages in that session).
- No automatic decision to open a channel: the agent decides, guided by the skill text.
- Thread status still uses `assistant.threads.setStatus` (via Slack's compatibility bridge)
  for normal threads, to keep #754's loading copy; migrating it to `agents.sessions.*` and
  `agent_view` is separate work before the February 2027 `assistant_view` deprecation.

## Follow-ups

- Lane-integrated code channels (broker opens one per lane/PR, maps PR tabs).
- Migrate thread status to `agents.sessions.setStatus` and switch to `agent_view`.
- Adopt existing code channels on mention via `conversations.info`
  (`properties.record_channel.record_type === "agent_channel"`).
