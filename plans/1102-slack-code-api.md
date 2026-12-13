# #1102 — Slack Code API: findings for Pinet

Status: findings only. Implementation scope is pending a maintainer decision. Slack docs were last
checked on 2026-12-13; live probes ran on 2026-10-28 and have not been repeated.

## Sources

- Announcement: https://slack.com/intl/en-gb/blog/developers/slack-code-api ("generally
  available today on all Slack plans"). The blog's `api.slack.com/partners/code-channels` link
  returns 404.
- Docs:
  - https://docs.slack.dev/ai/slack-code/
  - https://docs.slack.dev/ai/slack-code/lifecycle
  - https://docs.slack.dev/ai/slack-code/code-channel-properties/
  - https://docs.slack.dev/ai/slack-code/agent-slash-commands/
  - https://docs.slack.dev/reference/methods/agents.conversations.create/
  - https://docs.slack.dev/reference/methods/agents.conversations.setview/
  - https://docs.slack.dev/reference/events/message.session/
  - https://docs.slack.dev/ai/agent-sessions
  - https://docs.slack.dev/ai/migrating-to-agent-messaging
  - https://docs.slack.dev/changelog/2026/08/20/agent-updates

## What Slack offers

### Code channels: `agents.conversations.*` (scope `code_channels:manage`)

- `create`: takes `name` or `origin_channel_id` + `origin_message_ts`, an optional `session_id`
  idempotency key and optional `is_private`. Other methods:
  - `archive`, with optional `summary_message_ts`.
  - `setProperties`: context bar of at most 5 items, `pr_status`, and `agent_resource`.
  - `setCommands`: at most 10 commands per channel, across all agents.
  - `setView`, `listViews` and `removeView`.
  - `getCanvas` and `setCanvasContent`.
- View types are `html`, `diff`, `block_kit`, `canvas`, `list` and `pull_request`.
  - A channel holds up to 10 `pull_request` views plus up to 10 views of other types, and at most
    15 non-built-in tabs.
  - Free plans allow one `html` view and one canvas tab.
  - PR tabs support github.com only.
- Requires manifest `features.code_channels.enabled: true` and a reinstall.
  `slash_command_url` is optional: Socket Mode apps have agent slash commands routed
  automatically.
- With an origin link, Slack:
  - matches the origin channel's privacy unless `is_private` is set;
  - lets origin members join;
  - invites the origin message author;
  - unfurls a card in the origin conversation.
- The calling bot becomes the channel's agent. Keyed views can only be updated or removed by the
  bot that created them.
- A code channel cannot start from a Slack Connect conversation
  (`origin_channel_externally_shared`) or from a file/canvas comment
  (`origin_channel_is_file_channel`).
- Slack's conventions for code channels: reply top-level rather than in threads, and respond
  without needing an @-mention.
  - To recognise a code channel, call `conversations.info` and check
    `properties.record_channel.record_type === "agent_channel"`.
- Events:
  - `agent_session_stopped`;
  - `code_channel_action`, sent when someone clicks an `item_type: "action"` context-bar item;
  - `message.session`, which delivers messages from code channels only and has the same payload as
    `message.channels` / `message.groups`.

### Agent sessions: `agents.sessions.setStatus` / `rename` (scope `chat:write`)

- Statuses are `processing`, `active`, `suspended` and `closed`.
  - They work for thread sessions (pass `thread_ts`) and for code channels (omit `thread_ts`).
  - `processing` times out after one hour.
- Slack shows a native stop button only if the app subscribes to `agent_session_stopped`. The app
  must then move the status out of `processing` itself.
- There are no custom `loading_messages`.
- These methods replace `assistant.threads.setStatus` / `setTitle`.
  - The old methods keep working through a compatibility bridge: a non-empty status maps to
    `processing` and an empty one to `active`.
  - `assistant_view` is deprecated in February 2027.
  - Switching the manifest from `assistant_view` to `agent_view` cannot be undone.

## Live probes (Pinet app, read-only, 2026-10-28)

| Call                                                | Result                                                                                 |
| --------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `auth.test` scopes on the installed token           | no `code_channels:manage`; `commands` also absent even though the manifest declares it |
| `agents.conversations.create` (origin channel only) | `feature_disabled`                                                                     |
| `agents.conversations.listViews` (normal channel)   | `not_agent_channel` (method exists)                                                    |
| `agents.sessions.setStatus` (invalid enum)          | `invalid_arguments`: accepted under `chat:write`                                       |

## Pinet today

- `slack-bridge/manifest.yaml`: uses `assistant_view` and Socket Mode, with no `code_channels`
  feature.
- `slack-bridge/slack-thread-status.ts`:
  - calls `assistant.threads.setStatus` with custom `loading_messages` (#754) and a 90-second
    heartbeat;
  - clears the status explicitly with an empty string;
  - therefore already takes part in agent sessions through the compatibility bridge.
- Routing and ownership are keyed by Slack thread. All workers share one bot user.

## Options

- **A. Findings only.** This doc and its PR. No risk.
- **B. Migrate thread status to `agents.sessions.*`.**
  - Small, and can be checked live with the current scopes.
  - Loses the #754 loading copy.
  - The stop button needs a manifest event subscription.
  - Needed before `assistant_view` is deprecated in February 2027, or Pinet keeps relying on the
    bridge.
- **C. Opt-in code channel support.**
  - Typed dispatcher actions (create, status, context, view, archive), plus the manifest feature
    and scope.
  - Can be unit-tested. Checking the real path needs an approved manifest update and reinstall
    (`pnpm deploy:slack`).
- **D. Lane-integrated code channels.**
  - The broker opens one channel per lane or PR, with ownership routed at channel level.
  - The largest option. It needs its own design after C.

Friction for C and D:

- Ownership is keyed by thread, but Slack expects top-level replies in code channels.
- The single shared bot appears as one agent.
- A channel per task adds noise.
- Per-channel limits: 5 context-bar items, 10 commands, 10 + 10 views and 15 tabs.
