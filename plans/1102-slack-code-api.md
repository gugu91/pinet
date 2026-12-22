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

The `assistant_view` → `agent_view` switch was not needed for code channels and was made
later, after Stage A (#1142) and a sandbox E2E on both views. The live app was switched via
`apps.manifest.update` with `app_context_changed` added. The switch cannot be undone; no
reinstall was needed and the bot token was unchanged. `slack-bridge/manifest.yaml` matches
the live app so `pnpm deploy:slack` and fresh installs agree.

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
  `op=create|info|status|rename|context|view|remove_view|canvas_read|canvas_write|archive`.
  Request building and
  validation live in `slack-code-channels.ts`. Recipe and "when to open a channel"
  guidance live in the lazily loaded `slack-bridge` skill, not the hot prompt. Guardrail
  name: `slack:code_channel` (a write tool).
- **Adoption.** A mention in a channel Pinet does not track triggers one cached
  `conversations.info`. If it is an open code channel whose session agents include Pinet's
  bot (`record_type === "agent_channel"`, `agent_session.encoded_agent_bot_user_ids`), the
  message is keyed by the channel ID, so the broker assigns it like any new mention and the
  assignee owns the session. This covers channels users start from Slack's own code channel
  UI. A failed lookup falls back to ordinary mention routing.
- **Plan canvases.** `canvas_read` (`agents.conversations.getCanvas`) returns the markdown
  plus comment threads; `canvas_write` (`setCanvasContent`) sends the whole document and
  Slack applies section diffs, so comments on unchanged sections survive. The canvas is
  created with the existing `canvas_create` and attached with `op=view type=canvas
access_level=comment`.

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
- `canvas_write` must start from the `canvas_read` markdown, which begins with the canvas
  title as an H1. A document without it was diffed into a scrambled section order in the
  live test. Free workspaces cannot create standalone canvases; use a channel canvas.
- Canvas comments are read on demand (`canvas_read`); Pinet does not yet wake an agent when
  a comment is posted.
- Adoption needs a mention: un-mentioned messages in a code channel Pinet has not yet
  adopted are ignored, as before.
- `slack_send` through the broker does not return the posted `ts`, so use `post_channel` for
  the summary message whose `ts` goes to `op=archive`.
- Agent slash commands (`setCommands`) and context-bar action events are not wired up:
  Pinet agents take plain-language requests, so commands would mostly be shortcuts.
- `op=view` passes string/boolean fields only, so `block_kit` views (which need a `blocks`
  array) are not supported yet.
- PR tabs need the Slack Code GitHub App connected; until then `setView` may warn
  `github_not_connected` and a diff view is the fallback.
- A reply clears the session status to `active`, so `op=status status=suspended` lasts only
  until the agent's next message. Archiving does not release the Pinet claim on the key.
- The stop button is not separately configurable: any allowlisted user can stop an owned
  session (same bar as messages in that session).
- No automatic decision to open a channel: the agent decides, guided by the skill text.
- Normal thread status moved to `agents.sessions.setStatus` in the follow-up below, which
  drops #754's rotating loading copy (agent sessions show a fixed "Working…").

## Follow-ups

- Lane-integrated code channels (broker opens one per lane/PR, maps PR tabs).
- **Done (Stage A):** all thread status uses `agents.sessions.setStatus`
  (`processing`/`active`). Sessions no longer clear when the agent posts, so each process
  tracks the threads it marked processing: a turn marks every Slack thread in its batch,
  and the end of the agent run (or shutdown) marks them all ready. There is no heartbeat;
  progress updates re-send `processing` at most once a minute, on every turn of the run, and Slack's one-hour
  timeout bounds anything a crash leaves behind. DM context comes from `app_context` on
  `message.im` when present (agent_view). Suggested prompts are set without `thread_ts`
  when the app DM's Messages tab opens. The #1100 guard only suppresses replies under
  `assistant_app_thread` roots, which agent_view no longer creates.
- ~~Switch the app to `agent_view` (irreversible) after a sandbox test.~~ Done (#1143).
- **Done (Stop fix, after the production demo):** two bugs found on the live app with a
  real worker.
  - Stop never reached a worker's run. `extractPinetControlCommand` only accepts control
    from A2A threads or reaction interrupts, so the Stop interrupt (a Slack thread message)
    fell through as ordinary mail. Slack Stop now has its own path (`slack-stop.ts`) in the
    follower poll, the broker's inbox sync and the broker's own inbound routing. It aborts
    the run only if that run is working on the stopped thread, cancels that thread's
    queued messages, is acked at once (never replayed), and sets the session back to
    working if the run cannot be interrupted.
  - Status vanished after the first interim reply: the broker adapter cleared the session
    on every post. It no longer does. The adapter tracks sessions workers set through it
    and ends them when broker maintenance reaps a worker that went away mid-run, so a
    crashed worker does not leave "working" up for the hour.
  - A session begun on arrival shows the thread owner's identity, not "Pinet".
- Per-agent display identity via `chat:write.customize` (`username`/`icon_emoji` on posts
  and session status).
