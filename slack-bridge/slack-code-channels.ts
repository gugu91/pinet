// Slack Code channels (#1102): https://docs.slack.dev/ai/slack-code/
//
// A code channel is one agent session. Pinet keys it like a thread whose
// thread id is the channel id, so ownership, routing, inbox delivery and status
// reuse the thread machinery. Slack wants replies top-level in code channels,
// so outbound posts drop `thread_ts` when it equals the channel id.

export const CODE_CHANNEL_OPS = [
  "create",
  "info",
  "status",
  "rename",
  "context",
  "view",
  "remove_view",
  "canvas_read",
  "canvas_write",
  "archive",
] as const;
export type CodeChannelOp = (typeof CODE_CHANNEL_OPS)[number];

export const CODE_CHANNEL_SESSION_STATUSES = [
  "processing",
  "active",
  "suspended",
  "closed",
] as const;
export type CodeChannelSessionStatus = (typeof CODE_CHANNEL_SESSION_STATUSES)[number];

export const CODE_CHANNEL_VIEW_TYPES = [
  "diff",
  "html",
  "block_kit",
  "canvas",
  "list",
  "pull_request",
] as const;

export const CODE_CHANNEL_PR_STATUSES = ["draft", "open", "merged", "closed", "blocked"] as const;

// Slack limits from the agents.conversations.* reference pages.
const CODE_CHANNEL_NAME_MAX = 200;
const CODE_CHANNEL_SESSION_ID_MAX = 64;
const CODE_CHANNEL_CONTEXT_BAR_MAX = 5;

/** True when a Pinet thread key addresses a whole code channel rather than a thread. */
export function isCodeChannelThreadKey(channelId: string, threadTs: string | undefined): boolean {
  return !!threadTs && threadTs === channelId;
}

/** The `thread_ts` to send to Slack for a Pinet reply: none for code channel keys. */
export function resolveSlackReplyThreadTs(
  channelId: string,
  threadTs: string | undefined,
): string | undefined {
  return isCodeChannelThreadKey(channelId, threadTs) ? undefined : threadTs;
}

export interface CodeChannelContextBarItem {
  key: string;
  label: string;
  icon?: string;
  url?: string;
}

export interface CodeChannelActionArgs {
  op: CodeChannelOp;
  channel?: string;
  name?: string;
  session_id?: string;
  is_private?: boolean;
  origin_channel?: string;
  origin_ts?: string;
  status?: CodeChannelSessionStatus;
  title?: string;
  items?: CodeChannelContextBarItem[];
  pr_status?: (typeof CODE_CHANNEL_PR_STATUSES)[number];
  view?: Record<string, string | boolean>;
  view_key?: string;
  view_id?: string;
  canvas_id?: string;
  content?: string;
  include_resolved?: boolean;
  summary_ts?: string;
}

type CodeChannelRequestBody = Record<
  string,
  | string
  | boolean
  | {
      context_bar_items?: CodeChannelContextBarItem[];
      pr_status?: string;
    }
>;

export interface SlackMethodRequest {
  method: string;
  body: CodeChannelRequestBody;
}

function requireChannel(args: CodeChannelActionArgs): string {
  const channel = args.channel?.trim();
  if (!channel) {
    throw new Error(`code_channel op=${args.op} requires channel (the code channel ID).`);
  }
  return channel;
}

/**
 * Build the Slack Web API request for a code channel operation. The `create`
 * op expects origin_channel to already be resolved to a channel ID.
 */
export function buildCodeChannelRequest(args: CodeChannelActionArgs): SlackMethodRequest {
  switch (args.op) {
    case "create": {
      const name = args.name?.trim();
      const hasOrigin = !!args.origin_channel || !!args.origin_ts;
      if (hasOrigin && !(args.origin_channel && args.origin_ts)) {
        throw new Error("code_channel create needs origin_channel and origin_ts together.");
      }
      if (!name && !hasOrigin) {
        throw new Error(
          "code_channel create needs a name unless it starts from an origin message.",
        );
      }
      if (name && name.length > CODE_CHANNEL_NAME_MAX) {
        throw new Error(`code_channel name must be at most ${CODE_CHANNEL_NAME_MAX} characters.`);
      }
      if (args.session_id && args.session_id.length > CODE_CHANNEL_SESSION_ID_MAX) {
        throw new Error(
          `code_channel session_id must be at most ${CODE_CHANNEL_SESSION_ID_MAX} characters.`,
        );
      }
      return {
        method: "agents.conversations.create",
        body: {
          ...(name ? { name } : {}),
          ...(args.session_id ? { session_id: args.session_id } : {}),
          ...(args.is_private !== undefined ? { is_private: args.is_private } : {}),
          ...(hasOrigin
            ? { origin_channel_id: args.origin_channel, origin_message_ts: args.origin_ts }
            : {}),
        },
      };
    }
    case "info":
      return { method: "conversations.info", body: { channel: requireChannel(args) } };
    case "status": {
      if (!args.status || !CODE_CHANNEL_SESSION_STATUSES.includes(args.status)) {
        throw new Error(
          `code_channel status must be one of: ${CODE_CHANNEL_SESSION_STATUSES.join(", ")}.`,
        );
      }
      return {
        method: "agents.sessions.setStatus",
        body: { channel_id: requireChannel(args), status: args.status },
      };
    }
    case "rename": {
      const title = args.title?.trim();
      if (!title) throw new Error("code_channel rename requires title.");
      return {
        method: "agents.sessions.rename",
        body: { channel_id: requireChannel(args), title },
      };
    }
    case "context": {
      const items = args.items;
      if (!items && !args.pr_status) {
        throw new Error("code_channel context requires items and/or pr_status.");
      }
      if (items && items.length > CODE_CHANNEL_CONTEXT_BAR_MAX) {
        throw new Error(
          `Slack allows at most ${CODE_CHANNEL_CONTEXT_BAR_MAX} context bar items per code channel.`,
        );
      }
      return {
        method: "agents.conversations.setProperties",
        body: {
          channel_id: requireChannel(args),
          code_channel: {
            ...(items ? { context_bar_items: items } : {}),
            ...(args.pr_status ? { pr_status: args.pr_status } : {}),
          },
        },
      };
    }
    case "view": {
      const view = args.view;
      const type = view?.type;
      if (
        typeof type !== "string" ||
        !(CODE_CHANNEL_VIEW_TYPES as readonly string[]).includes(type)
      ) {
        throw new Error(
          `code_channel view.type must be one of: ${CODE_CHANNEL_VIEW_TYPES.join(", ")}.`,
        );
      }
      return {
        method: "agents.conversations.setView",
        body: { ...view, channel_id: requireChannel(args) },
      };
    }
    case "remove_view": {
      const viewKey = args.view_key?.trim();
      const viewId = args.view_id?.trim();
      if (!viewKey === !viewId) {
        throw new Error(
          "code_channel remove_view requires exactly one of view_key or view_id (the Code tab diff is view_id=code).",
        );
      }
      return {
        method: "agents.conversations.removeView",
        body: {
          channel_id: requireChannel(args),
          ...(viewKey ? { view_key: viewKey } : {}),
          ...(viewId ? { view_id: viewId } : {}),
        },
      };
    }
    case "canvas_read":
    case "canvas_write": {
      const canvasId = args.canvas_id?.trim();
      if (!canvasId) throw new Error(`code_channel ${args.op} requires canvas_id.`);
      if (args.op === "canvas_read") {
        return {
          method: "agents.conversations.getCanvas",
          body: {
            channel: requireChannel(args),
            canvas_id: canvasId,
            ...(args.include_resolved ? { include_resolved: true } : {}),
          },
        };
      }
      if (!args.content) throw new Error("code_channel canvas_write requires content (markdown).");
      // Slack diffs the full document and keeps comment anchors on unchanged sections.
      return {
        method: "agents.conversations.setCanvasContent",
        body: { channel: requireChannel(args), canvas_id: canvasId, content: args.content },
      };
    }
    case "archive":
      return {
        method: "agents.conversations.archive",
        body: {
          channel_id: requireChannel(args),
          ...(args.summary_ts ? { summary_message_ts: args.summary_ts } : {}),
        },
      };
  }
}

export interface CodeChannelInfo {
  channelId: string;
  name: string | null;
  isCodeChannel: boolean;
  isArchived: boolean;
  sessionStatus: string | null;
  title: string | null;
  contextBarItems: CodeChannelContextBarItem[];
  views: Array<{ viewId: string; type: string }>;
  prStatus: string | null;
  agentBotUserIds: string[];
}

export interface SlackConversationInfoDto {
  channel?: {
    id?: string;
    name?: string;
    is_archived?: boolean;
    properties?: {
      record_channel?: { record_type?: string };
      code_channel?: {
        context_bar_items?: CodeChannelContextBarItem[];
        agent_session_views?: Array<{ view_id?: string; type?: string }>;
        pr_status?: string;
      };
      agent_session?: {
        status?: string;
        title?: string;
        encoded_agent_bot_user_ids?: string[];
      };
    };
  };
}

/** Parse conversations.info into the code channel fields Pinet reports. */
export function parseCodeChannelInfo(response: SlackConversationInfoDto): CodeChannelInfo {
  const channel = response.channel ?? {};
  const properties = channel.properties ?? {};
  const codeChannel = properties.code_channel ?? {};
  return {
    channelId: channel.id ?? "",
    name: channel.name ?? null,
    isCodeChannel: properties.record_channel?.record_type === "agent_channel",
    isArchived: channel.is_archived === true,
    sessionStatus: properties.agent_session?.status ?? null,
    title: properties.agent_session?.title ?? null,
    contextBarItems: (codeChannel.context_bar_items ?? []).map((item) => ({
      key: item.key,
      label: item.label,
      ...(item.icon ? { icon: item.icon } : {}),
      ...(item.url ? { url: item.url } : {}),
    })),
    views: (codeChannel.agent_session_views ?? []).map((view) => ({
      viewId: view.view_id ?? "",
      type: view.type ?? "",
    })),
    prStatus: codeChannel.pr_status ?? null,
    agentBotUserIds: properties.agent_session?.encoded_agent_bot_user_ids ?? [],
  };
}

/**
 * Whether Pinet should adopt a code channel it did not create (#1102): an open
 * code channel where this bot is one of the session's agents, e.g. one a user
 * started from Slack's own code channel UI with @Pinet.
 */
export function isAdoptableCodeChannel(info: CodeChannelInfo, botUserId: string | null): boolean {
  return (
    !!botUserId &&
    info.isCodeChannel &&
    !info.isArchived &&
    info.agentBotUserIds.includes(botUserId)
  );
}

export interface CodeChannelCanvas {
  canvasId: string;
  title: string | null;
  content: string;
  comments: Array<{
    id: string;
    userId: string | null;
    text: string;
    quotedText: string | null;
    isResolved: boolean;
    replyCount: number;
  }>;
}

export interface SlackCodeChannelCanvasDto {
  canvas_id?: string;
  title?: string;
  content?: string;
  comments?: Array<{
    id?: string;
    user_id?: string;
    text?: string;
    quoted_text?: string;
    is_resolved?: boolean;
    replies?: Array<{ ts?: string }>;
  }>;
}

/** Parse agents.conversations.getCanvas into content plus its comment threads. */
export function parseCodeChannelCanvas(response: SlackCodeChannelCanvasDto): CodeChannelCanvas {
  return {
    canvasId: response.canvas_id ?? "",
    title: response.title ?? null,
    content: response.content ?? "",
    comments: (response.comments ?? []).map((comment) => ({
      id: comment.id ?? "",
      userId: comment.user_id ?? null,
      text: comment.text ?? "",
      quotedText: comment.quoted_text ?? null,
      isResolved: comment.is_resolved === true,
      replyCount: comment.replies?.length ?? 0,
    })),
  };
}

export interface AgentSessionStoppedEvent {
  channel: string;
  /** Present when the stop applies to one thread; absent for a whole code channel. */
  threadTs?: string;
  userId: string;
  eventTs: string;
}

/** Raw `agent_session_stopped` event fields as Slack delivers them. */
export interface AgentSessionStoppedEventDto {
  channel?: string;
  thread_ts?: string;
  user?: string;
  event_ts?: string;
}

/** Parse an `agent_session_stopped` event. Returns null when required fields are missing. */
export function parseAgentSessionStopped(
  evt: AgentSessionStoppedEventDto,
): AgentSessionStoppedEvent | null {
  if (typeof evt.channel !== "string" || !evt.channel) return null;
  if (typeof evt.user !== "string" || !evt.user) return null;
  if (typeof evt.event_ts !== "string" || !evt.event_ts) return null;
  return {
    channel: evt.channel,
    userId: evt.user,
    eventTs: evt.event_ts,
    ...(typeof evt.thread_ts === "string" && evt.thread_ts ? { threadTs: evt.thread_ts } : {}),
  };
}

/** The Pinet thread key an `agent_session_stopped` event targets. */
export function agentSessionStoppedThreadKey(event: AgentSessionStoppedEvent): string {
  return event.threadTs ?? event.channel;
}

export interface CodeChannelAdoptionInput {
  channel: string;
  botUserId: string | null;
  cache: { get: (key: string) => boolean | undefined; set: (key: string, value: boolean) => void };
  lookup: (channel: string) => Promise<SlackConversationInfoDto>;
}

/**
 * Resolve whether a channel mention lands in a code channel Pinet should adopt.
 * A failed lookup is not cached and falls back to ordinary mention routing.
 */
export async function resolveCodeChannelAdoption(
  input: CodeChannelAdoptionInput,
): Promise<boolean> {
  const cached = input.cache.get(input.channel);
  if (cached !== undefined) return cached;
  let info: CodeChannelInfo;
  try {
    info = parseCodeChannelInfo(await input.lookup(input.channel));
  } catch {
    return false;
  }
  const adoptable = isAdoptableCodeChannel(info, input.botUserId);
  // Re-check code channels that are not adoptable yet: Pinet may be added as a
  // session agent after the first mention. Ordinary channels never become one.
  if (adoptable || !info.isCodeChannel) input.cache.set(input.channel, adoptable);
  return adoptable;
}
