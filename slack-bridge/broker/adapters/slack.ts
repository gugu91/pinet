import os from "node:os";

import {
  addSlackReaction,
  buildSlackAgentIdentity,
  buildSlackThreadRuntimeScope,
  classifyMessage,
  extractAppContext,
  extractAppHomeOpened,
  extractThreadContextChanged,
  extractThreadStarted,
  fetchSlackMessageByTs,
  isSlackUserAllowed,
  removeSlackReaction,
  resolveSlackUserName,
  setSlackSuggestedPrompts,
  SlackSocketModeClient,
  type SlackSocketErrorSource,
  type SlackAppContextDto,
  type ParsedAppHomeOpened,
  type ParsedSlashCommand,
  type ParsedThreadContextChanged,
  type ParsedThreadStarted,
} from "../../slack-access.js";
import {
  createAbortableOperationTracker,
  callSlackAPI,
  isAbortError,
  buildAllowlist,
  buildPinetControlMessage,
  buildPinetControlMetadata,
  type SlackIngressGuardSettings,
} from "../../helpers.js";
import {
  buildReactionTriggerMessage,
  normalizeReactionName,
  resolveReactionCommands,
  type ReactionCommandSettings,
} from "../../reaction-triggers.js";
import { TtlCache, TtlSet } from "../../ttl-cache.js";
import {
  SLACK_SOCKET_DELIVERY_DEDUP_MAX_SIZE,
  SLACK_SOCKET_DELIVERY_DEDUP_TTL_MS,
} from "../../slack-access.js";
import {
  DEFAULT_SLACK_THREAD_STATUS,
  SlackThreadStatusManager,
} from "../../slack-thread-status.js";
import { renderMarkdownForSlackMrkdwn } from "../../slack-markdown.js";
import {
  agentSessionStoppedThreadKey,
  isCodeChannelThreadKey,
  resolveCodeChannelAdoption,
  resolveSlackReplyThreadTs,
  type AgentSessionStoppedEvent,
  type SlackConversationInfoDto,
} from "../../slack-code-channels.js";
import { performSlackUploads, prepareSlackUpload } from "../../slack-upload.js";
import { isStaleSlackMessage } from "../../stale-slack-messages.js";
import type {
  AdapterCapabilityRequest,
  AdapterCapabilityResult,
  InboundMessage,
  OutboundMessage,
  MessageAdapter,
} from "./types.js";

export {
  classifyMessage,
  extractAppHomeOpened,
  extractThreadStarted,
  parseMemberJoinedChannel,
  parseSocketFrame,
  RECONNECT_DELAY_MS,
} from "../../slack-access.js";
import { reportDiagnostic } from "@pinet/transport-core/diagnostics";

export interface SlackAdapterConfig {
  botToken: string;
  appToken: string;
  allowedUsers?: string[];
  allowAllWorkspaceUsers?: boolean;
  ingressGuard?: SlackIngressGuardSettings;
  suggestedPrompts?: { title: string; message: string }[];
  /** Post under each agent's emoji and name (needs chat:write.customize) (#1102). */
  agentDisplayIdentity?: boolean;
  /** The agent that owns a thread, so its session shows that agent from the start (#1102). */
  getThreadOwnerIdentity?: (threadTs: string) => { name: string; emoji: string } | null;
  reactionCommands?: ReactionCommandSettings;
  /** Check whether a thread_ts belongs to a known thread in the broker DB. */
  isKnownThread?: (threadTs: string) => boolean;
  /** Load durable thread metadata from the broker DB after cache eviction. */
  getKnownThread?: (threadTs: string) => {
    channelId: string;
    context?: ParsedThreadStarted["context"] | null;
  } | null;
  /** Persist thread metadata in the broker DB without claiming ownership. */
  rememberKnownThread?: (
    threadTs: string,
    channelId: string,
    context?: ParsedThreadStarted["context"] | null,
  ) => void;
  /**
   * Gate reaction-trigger handling after the reacted message thread is known.
   * Use this to require an already authorized/Pinet-owned thread before an
   * opt-in reaction command can enqueue work or mutate durable thread state.
   *
   * Reaction triggers are denied by default: when this callback is not
   * configured, opt-in reaction commands never route, even for threads the
   * adapter has merely seen/cached. Authorization must be explicit so that
   * reactions pass the same invoked/owned-thread admission bar as normal
   * Slack messages (#812).
   */
  isReactionThreadAuthorized?: (threadTs: string, channelId: string) => boolean;
  /**
   * Whether Pinet has received work in this Slack thread, owned or not. Slack
   * only sends `agent_session_stopped` for sessions this app set, so a Stop
   * from an allowed user on a thread Pinet knows is a real Stop for Pinet's
   * work, even before any agent claimed the thread (#1102).
   */
  isKnownAgentSessionThread?: (threadTs: string, channelId: string) => boolean;
  /** Whether an agent may still be working on this thread, to restore its status after a rejected Stop. */
  isThreadRunPossiblyActive?: (threadTs: string, channelId: string) => boolean;
  /** Check whether a known Slack thread is Pinet-owned for mixed-participant mention gating. */
  isPinetOwnedThread?: (threadTs: string, channelId: string) => boolean;
  /** Best-effort callback for Home tab opens. */
  onAppHomeOpened?: (event: ParsedAppHomeOpened) => Promise<void> | void;
  /** Best-effort callback for Slack slash commands handled by the broker process. */
  onSlashCommand?: (event: ParsedSlashCommand) => Promise<string | null> | string | null;
  onSocketOpen?: () => void;
  onSocketReconnectScheduled?: () => void;
  onSocketError?: (message: string, source: SlackSocketErrorSource) => void;
}

interface SlackThreadInfo {
  channelId: string;
  threadTs: string;
  userId: string;
  context?: ParsedThreadStarted["context"];
}

export const SLACK_THREAD_CACHE_MAX_SIZE = 5000;
export const SLACK_THREAD_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const SLACK_PENDING_ATTENTION_MAX_THREADS = 1000;
export const SLACK_PENDING_ATTENTION_TTL_MS = 2 * 60 * 60 * 1000;
export const SLACK_PENDING_ATTENTION_MAX_MESSAGES_PER_THREAD = 50;
export const SLACK_INGRESS_GUARD_THREAD_PARTICIPANT_LIMIT = 200;

export class SlackAdapter implements MessageAdapter {
  readonly name = "slack";

  private readonly config: SlackAdapterConfig;
  private readonly allowlist: Set<string> | null;
  private slackRequests = createAbortableOperationTracker();
  private botUserId: string | null = null;
  private socketMode: SlackSocketModeClient | null = null;
  private shuttingDown = false;
  private inboundHandler: ((msg: InboundMessage) => void) | null = null;
  private readonly reactionCommands: Map<string, { action: string; prompt: string }>;

  private readonly threads: TtlCache<string, SlackThreadInfo>;
  private readonly codeChannelAdoption = new TtlCache<string, boolean>({
    maxSize: 1000,
    ttlMs: 10 * 60 * 1000, // agent-default (not a user rule): 2026-12-21
  });
  private readonly userNames = new TtlCache<string, string>({
    maxSize: 2000,
    ttlMs: 60 * 60 * 1000,
  });
  private readonly processedSocketDeliveries = new TtlSet<string>({
    maxSize: SLACK_SOCKET_DELIVERY_DEDUP_MAX_SIZE,
    ttlMs: SLACK_SOCKET_DELIVERY_DEDUP_TTL_MS,
  });
  private readonly pendingEyes: TtlCache<string, { channel: string; messageTs: string }[]>;
  private readonly threadStatuses: SlackThreadStatusManager;

  constructor(config: SlackAdapterConfig) {
    this.config = config;
    this.threads = new TtlCache<string, SlackThreadInfo>({
      maxSize: SLACK_THREAD_CACHE_MAX_SIZE,
      ttlMs: SLACK_THREAD_CACHE_TTL_MS,
    });
    this.pendingEyes = new TtlCache<string, { channel: string; messageTs: string }[]>({
      maxSize: SLACK_PENDING_ATTENTION_MAX_THREADS,
      ttlMs: SLACK_PENDING_ATTENTION_TTL_MS,
    });
    this.threadStatuses = new SlackThreadStatusManager({
      slack: this.callSlack.bind(this),
      getBotToken: () => this.config.botToken,
      formatError: errorMsg,
    });
    this.allowlist = buildAllowlist(
      {
        allowedUsers: config.allowedUsers,
        allowAllWorkspaceUsers: config.allowAllWorkspaceUsers,
      },
      undefined,
      undefined,
    );
    this.reactionCommands = resolveReactionCommands(config.reactionCommands);
  }

  private async callSlack(method: string, token: string, body?: Record<string, unknown>) {
    return this.slackRequests.run((signal) => callSlackAPI(method, token, body, { signal }));
  }

  async connect(): Promise<void> {
    this.shuttingDown = false;
    this.slackRequests = createAbortableOperationTracker();
    this.socketMode = new SlackSocketModeClient({
      slack: this.callSlack.bind(this),
      botToken: this.config.botToken,
      appToken: this.config.appToken,
      dedup: this.processedSocketDeliveries,
      abortAndWait: () => this.slackRequests.abortAndWait(),
      onOpen: () => this.config.onSocketOpen?.(),
      onReconnectScheduled: () => this.config.onSocketReconnectScheduled?.(),
      onThreadStarted: (event) => this.onThreadStarted(event),
      onThreadContextChanged: (event) => this.onContextChanged(event),
      onMessage: (event) => this.onMessage(event),
      onReactionAdded: (event) => this.onReactionAdded(event),
      onAgentSessionStopped: (event) => this.onAgentSessionStopped(event),
      onMemberJoinedChannel: (event) => this.onMemberJoined(event),
      onAppHomeOpened: (event) => this.onAppHomeOpened(event),
      onInteractive: (event) => this.emitInteractiveInbound(event),
      onSlashCommand: (event) => this.onSlashCommand(event),
      onError: (error, source) => {
        if (!isAbortError(error)) {
          this.config.onSocketError?.(errorMsg(error), source);
        }
      },
    });
    await this.socketMode.connect();
    this.botUserId = this.socketMode.getBotUserId();
  }

  async disconnect(): Promise<void> {
    this.shuttingDown = true;
    try {
      await this.threadStatuses.clearAll();
    } finally {
      const socketMode = this.socketMode;
      this.socketMode = null;
      if (socketMode) {
        await socketMode.disconnect();
      } else {
        await this.slackRequests.abortAndWait();
      }
    }
  }

  onInbound(handler: (msg: InboundMessage) => void): void {
    this.inboundHandler = handler;
  }

  async invokeCapability(request: AdapterCapabilityRequest): Promise<AdapterCapabilityResult> {
    if (request.capability !== "api.call") {
      throw new Error(`Unsupported Slack adapter capability: ${request.capability}`);
    }

    const method = typeof request.params.method === "string" ? request.params.method.trim() : "";
    if (!method) {
      throw new Error("method is required for Slack api.call capability");
    }

    const body =
      request.params.params &&
      typeof request.params.params === "object" &&
      !Array.isArray(request.params.params)
        ? (request.params.params as Record<string, unknown>)
        : {};
    const result = await this.callSlack(method, this.config.botToken, body);
    if (method === "agents.sessions.setStatus" && typeof body.channel_id === "string") {
      const threadTs = typeof body.thread_ts === "string" ? body.thread_ts : body.channel_id;
      // Track the sessions workers set through the broker, so the broker can end
      // them if the worker goes away mid-run, and forget the ones they end (#1102).
      if (body.status === "processing") this.threadStatuses.track(body.channel_id, threadTs);
      else this.threadStatuses.forget(body.channel_id, threadTs);
    }
    return {
      result,
      ...this.buildSlackApiCapabilityEffects(method, body, result),
    };
  }

  async send(msg: OutboundMessage): Promise<void> {
    const contentSlackBlocks = msg.content?.slackBlocks;
    const slackBlocks =
      contentSlackBlocks && contentSlackBlocks.length > 0
        ? contentSlackBlocks
        : msg.blocks && msg.blocks.length > 0
          ? msg.blocks
          : undefined;
    const renderedText = renderMarkdownForSlackMrkdwn(
      msg.content?.markdown ?? msg.content?.text ?? msg.text,
    );
    const replyThreadTs = resolveSlackReplyThreadTs(msg.channel, msg.threadId);
    const body: Record<string, unknown> = {
      channel: msg.channel,
      text: renderedText,
      ...(replyThreadTs ? { thread_ts: replyThreadTs } : {}),
      ...(slackBlocks ? { blocks: slackBlocks } : {}),
      ...(this.config.agentDisplayIdentity && msg.agentName
        ? buildSlackAgentIdentity(msg.agentName, msg.agentEmoji)
        : {}),
    };
    const scope = msg.scope ?? this.resolveScopeForThread(msg.threadId, msg.channel);

    if (msg.agentName ?? msg.agentOwnerToken ?? msg.metadata ?? msg.scope) {
      body.metadata = {
        event_type: "pi_agent_msg",
        event_payload: {
          ...(msg.agentName ? { agent: msg.agentName } : {}),
          ...(msg.agentOwnerToken ? { agent_owner: msg.agentOwnerToken } : {}),
          ...(msg.agentEmoji ? { emoji: msg.agentEmoji } : {}),
          ...(scope ? { scope } : {}),
          ...msg.metadata,
        },
      };
    }

    if (msg.files && msg.files.length > 0) {
      if (slackBlocks && slackBlocks.length > 0) {
        throw new Error(
          "Slack text+file replies use Slack's external upload flow, which does not support Block Kit blocks in the same upload message. Omit blocks or send a separate block-only message.",
        );
      }
      const uploads = await Promise.all(
        msg.files.map((file) =>
          prepareSlackUpload(
            {
              path: file.path,
              ...(file.filename ? { filename: file.filename } : {}),
              ...(file.title ? { title: file.title } : {}),
              ...(file.filetype ? { filetype: file.filetype } : {}),
            },
            process.cwd(),
            os.tmpdir(),
          ),
        ),
      );
      await performSlackUploads({
        uploads,
        channelId: msg.channel,
        ...(replyThreadTs ? { threadTs: replyThreadTs } : {}),
        initialComment: renderedText,
        slack: this.callSlack.bind(this),
        token: this.config.botToken,
      });
    } else {
      await this.callSlack("chat.postMessage", this.config.botToken, body);
    }
    if (this.shuttingDown) return;

    const pending = this.pendingEyes.get(msg.threadId);
    if (pending) {
      for (const entry of pending) {
        void this.removeReaction(entry.channel, entry.messageTs, "eyes");
      }
      this.pendingEyes.delete(msg.threadId);
    }

    // The session stays "working" across interim posts; the agent ends it when
    // its run ends, or the broker does if the agent goes away (#1102).
  }

  /**
   * End the agent sessions still marked working on these threads, for an agent
   * the broker has given up on (exited, crashed or timed out mid-run) (#1102).
   */
  async endAgentSessions(
    threads: ReadonlyArray<{ channel: string; threadTs: string }>,
  ): Promise<void> {
    await Promise.all(
      threads
        .filter((thread) => this.threadStatuses.isTracked(thread.channel, thread.threadTs))
        .map((thread) => this.threadStatuses.clear(thread.channel, thread.threadTs)),
    );
  }

  private buildSlackApiCapabilityEffects(
    method: string,
    body: Record<string, unknown>,
    result: Record<string, unknown>,
  ): Pick<AdapterCapabilityResult, "effects"> {
    if (method !== "chat.postMessage") {
      return {};
    }

    const threadTs = typeof body.thread_ts === "string" ? body.thread_ts : "";
    const messageTs = typeof result.ts === "string" ? result.ts : "";
    const channel =
      typeof body.channel === "string"
        ? body.channel
        : typeof result.channel === "string"
          ? result.channel
          : undefined;
    const threadId = threadTs || messageTs;
    if (!threadId) {
      return {};
    }

    return {
      effects: {
        claimThread: {
          threadId,
          ...(channel ? { channel } : {}),
        },
      },
    };
  }

  getBotUserId(): string | null {
    return this.socketMode?.getBotUserId() ?? this.botUserId;
  }

  getTrackedThreadIds(): Set<string> {
    this.threads.sweep();
    return new Set([...this.threads.entries()].map(([threadTs]) => threadTs));
  }

  isConnected(): boolean {
    return this.socketMode?.isConnected() ?? false;
  }

  private resolveScopeForThread(threadTs: string, channelId: string) {
    return buildSlackThreadRuntimeScope({
      channelId,
      context: this.getThread(threadTs)?.context ?? null,
    });
  }

  private async onThreadStarted(
    event: ParsedThreadStarted | Record<string, unknown>,
  ): Promise<void> {
    if (this.shuttingDown) return;

    const parsed = isParsedThreadStarted(event) ? event : extractThreadStarted(event);
    if (!parsed) return;

    const info: SlackThreadInfo = {
      channelId: parsed.channelId,
      threadTs: parsed.threadTs,
      userId: parsed.userId,
    };

    if (parsed.context) {
      info.context = parsed.context;
    }

    this.threads.set(info.threadTs, info);
    try {
      this.config.rememberKnownThread?.(info.threadTs, info.channelId, info.context ?? null);
    } catch {
      /* best effort — DB cache sync must not break Slack event handling */
    }
    await this.setSuggestedPrompts(info.channelId, info.threadTs);
  }

  private onContextChanged(event: ParsedThreadContextChanged | Record<string, unknown>): void {
    if (this.shuttingDown) return;

    const parsed = isParsedThreadContextChanged(event) ? event : extractThreadContextChanged(event);
    if (!parsed) return;

    const existing = this.getThread(parsed.threadTs);
    if (!existing || !parsed.context) return;

    existing.context = parsed.context;
    this.threads.set(parsed.threadTs, existing);
    try {
      this.config.rememberKnownThread?.(parsed.threadTs, existing.channelId, existing.context);
    } catch {
      /* best effort — DB cache sync must not break Slack event handling */
    }
  }

  private async sendSlashCommandResponse(
    event: ParsedSlashCommand,
    text: string,
    options: { useResponseUrl?: boolean } = {},
  ): Promise<void> {
    if (options.useResponseUrl !== false && event.responseUrl) {
      try {
        const response = await this.slackRequests.run((signal) =>
          fetch(event.responseUrl!, {
            method: "POST",
            headers: { "Content-Type": "application/json; charset=utf-8" },
            body: JSON.stringify({ response_type: "ephemeral", text }),
            signal,
          }),
        );
        if (response.ok) {
          return;
        }
        reportDiagnostic(
          "error",
          `[slack-adapter] Slash command response_url failed: HTTP ${response.status}`,
        );
      } catch (error) {
        reportDiagnostic(
          "error",
          `[slack-adapter] Slash command response_url failed: ${errorMsg(error)}`,
        );
      }
    }

    await this.callSlack("chat.postEphemeral", this.config.botToken, {
      channel: event.channelId,
      user: event.userId,
      text,
    });
  }

  private async onSlashCommand(event: ParsedSlashCommand): Promise<void> {
    if (this.shuttingDown || !this.config.onSlashCommand) return;

    if (!isSlackUserAllowed(this.allowlist, event.userId)) {
      await this.sendSlashCommandResponse(
        event,
        "Sorry, I can only respond to authorized users. Please contact an admin if you need access.",
      );
      return;
    }

    try {
      const responseText = await this.config.onSlashCommand(event);
      if (responseText && !this.shuttingDown) {
        await this.sendSlashCommandResponse(event, responseText);
      }
    } catch (error) {
      reportDiagnostic("error", `[slack-adapter] Slash command failed: ${errorMsg(error)}`);
      await this.sendSlashCommandResponse(event, `Slack command failed: ${errorMsg(error)}`, {
        useResponseUrl: false,
      });
    }
  }

  private async onAppHomeOpened(
    event: ParsedAppHomeOpened | Record<string, unknown>,
  ): Promise<void> {
    if (this.shuttingDown) return;

    const parsed = isParsedAppHomeOpened(event) ? event : extractAppHomeOpened(event);
    if (!parsed) return;
    if (parsed.tab === "messages" && parsed.channelId) {
      // agent_view: suggested prompts live at the top of the app DM (#1102).
      await this.setSuggestedPrompts(parsed.channelId);
      return;
    }
    if (parsed.tab !== "home") return;

    try {
      await this.config.onAppHomeOpened?.(parsed);
    } catch (error) {
      reportDiagnostic("error", `[slack-adapter] Home tab callback failed: ${errorMsg(error)}`);
    }
  }

  private async fetchMessageByTs(
    channel: string,
    messageTs: string,
  ): Promise<Record<string, unknown> | null> {
    return fetchSlackMessageByTs({
      slack: this.callSlack.bind(this),
      token: this.config.botToken,
      channel,
      messageTs,
    });
  }

  private async onReactionAdded(evt: Record<string, unknown>): Promise<void> {
    if (this.shuttingDown) return;

    const item = evt.item as { type?: string; channel?: string; ts?: string } | undefined;
    const userId = evt.user as string | undefined;
    const rawReaction = evt.reaction as string | undefined;
    if (!item || item.type !== "message" || !item.channel || !item.ts || !userId || !rawReaction) {
      return;
    }

    if (userId === this.botUserId) return;

    let reactionName: string;
    try {
      reactionName = normalizeReactionName(rawReaction);
    } catch {
      return;
    }

    const command = this.reactionCommands.get(reactionName);
    if (!command || !isSlackUserAllowed(this.allowlist, userId)) {
      return;
    }

    try {
      const isInterruptReaction = command.action === "interrupt";
      const reactedMessage = await this.fetchMessageByTs(item.channel, item.ts);
      const reactedMessageFetchStatus = reactedMessage ? "found" : "unavailable";

      const threadTs =
        (reactedMessage?.thread_ts as string | undefined) ??
        (reactedMessage?.ts as string | undefined) ??
        item.ts;

      const cachedThread = this.getCachedThread(threadTs);
      if (!this.isReactionThreadAuthorized(threadTs, item.channel, cachedThread)) {
        return;
      }

      const existingThread = cachedThread ?? this.getThread(threadTs);
      if (!existingThread || existingThread.channelId !== item.channel) {
        return;
      }

      const reactorName = isInterruptReaction
        ? await this.resolveUser(userId).catch(() => userId)
        : await this.resolveUser(userId);
      if (this.shuttingDown) return;
      const reactedMessageAuthorId =
        (reactedMessage?.user as string | undefined) ?? (evt.item_user as string | undefined);
      const reactedMessageAuthor = isInterruptReaction
        ? (reactedMessageAuthorId ??
          ((reactedMessage?.bot_id as string | undefined) ? "bot" : "unknown"))
        : reactedMessageAuthorId
          ? await this.resolveUser(reactedMessageAuthorId)
          : (reactedMessage?.bot_id as string | undefined)
            ? "bot"
            : "unknown";
      if (this.shuttingDown) return;

      const reactedMessageText = isInterruptReaction
        ? "(interrupt control; reacted message text omitted)"
        : typeof reactedMessage?.text === "string" && reactedMessage.text.trim().length > 0
          ? reactedMessage.text
          : reactedMessage
            ? "(no text)"
            : "(message text unavailable; Slack did not return the reacted message, so use the channel/thread/message ids for context)";

      const reactionEventTs = (evt.event_ts as string | undefined) ?? item.ts;
      this.inboundHandler?.({
        source: "slack",
        threadId: threadTs,
        channel: item.channel,
        userId,
        userName: reactorName,
        text: isInterruptReaction
          ? buildPinetControlMessage("interrupt")
          : buildReactionTriggerMessage({
              reactionName,
              command,
              reactorName,
              channel: item.channel,
              threadTs,
              messageTs: item.ts,
              reactedMessageText,
              reactedMessageAuthor,
            }),
        timestamp: reactionEventTs,
        metadata: {
          reactionTrigger: true,
          reactionName,
          reactionAction: command.action,
          ...(isInterruptReaction
            ? {
                ...buildPinetControlMetadata("interrupt"),
                kind: "pinet_control",
                command: "interrupt",
                slackReactionControl: true,
              }
            : {}),
          reactorUserId: userId,
          reactorName,
          reactionEventTs,
          referencedSource: "slack",
          referencedChannel: item.channel,
          referencedThreadTs: threadTs,
          referencedMessageTs: item.ts,
          referencedExternalId: `${item.channel}:${item.ts}`,
          reactedMessageFetchStatus,
          reactedMessageAuthor,
          ...(reactedMessageAuthorId ? { reactedMessageAuthorId } : {}),
        },
        scope: buildSlackThreadRuntimeScope({
          channelId: item.channel,
          context: existingThread.context,
        }),
      });

      await this.addReaction(item.channel, item.ts, "white_check_mark");
    } catch (error) {
      reportDiagnostic("error", `[slack-adapter] reaction trigger failed: ${errorMsg(error)}`);
      await this.addReaction(item.channel, item.ts, "x");
    }
  }

  /**
   * Slack's native stop button (#1102): interrupt the owning agent's turn and
   * take the session out of `processing`, including stopping the status
   * heartbeat that would otherwise re-assert it.
   */
  private async onAgentSessionStopped(event: AgentSessionStoppedEvent): Promise<void> {
    if (this.shuttingDown) return;
    const threadKey = agentSessionStoppedThreadKey(event);
    const rejectStop = async (reason: string): Promise<void> => {
      // Slack shows "Stopping…" until the app sets the session again, so a
      // rejected Stop must answer it: back to working if a run may still be
      // going, otherwise ended (#1102).
      reportDiagnostic(
        "warning",
        `[slack-bridge] Slack Stop ignored in ${event.channel}/${threadKey}: ${reason}`,
      );
      // Only a session this adapter still tracks as processing on this thread
      // counts as a run that may still be going; its run end clears it.
      let stillWorking = this.threadStatuses.isTracked(event.channel, threadKey);
      if (stillWorking) {
        try {
          stillWorking = this.config.isThreadRunPossiblyActive?.(threadKey, event.channel) ?? true;
        } catch (error) {
          reportDiagnostic(
            "warning",
            `[slack-bridge] Slack Stop: run check failed for ${threadKey}: ${String(error)}`,
          );
        }
      }
      await (stillWorking
        ? this.threadStatuses.begin(event.channel, threadKey, DEFAULT_SLACK_THREAD_STATUS)
        : this.threadStatuses.clear(event.channel, threadKey));
    };

    if (!isSlackUserAllowed(this.allowlist, event.userId)) {
      await rejectStop(`user ${event.userId} may not use Pinet`);
      return;
    }

    const cachedThread = this.getCachedThread(threadKey);
    // Known: a thread Pinet admitted in this channel, from the DB, from this
    // adapter's cache (set only after admission), or a session it is running.
    // The cache and session cover a new thread before the broker records it.
    let knownThread = false;
    if (!cachedThread || cachedThread.channelId === event.channel) {
      knownThread =
        cachedThread?.channelId === event.channel ||
        this.threadStatuses.isTracked(event.channel, threadKey);
      if (!knownThread) {
        try {
          knownThread = this.config.isKnownAgentSessionThread?.(threadKey, event.channel) ?? false;
        } catch (error) {
          reportDiagnostic(
            "warning",
            `[slack-bridge] Slack Stop: thread check failed for ${threadKey}: ${String(error)}`,
          );
        }
      }
    }
    if (!knownThread && !this.isReactionThreadAuthorized(threadKey, event.channel, cachedThread)) {
      await rejectStop("Pinet has no work in this thread");
      return;
    }

    await this.threadStatuses.clear(event.channel, threadKey);
    const userName = await this.resolveUser(event.userId);
    if (this.shuttingDown) return;

    const existingThread = this.getThread(threadKey);
    this.inboundHandler?.({
      source: "slack",
      threadId: threadKey,
      channel: event.channel,
      userId: event.userId,
      userName,
      text: buildPinetControlMessage("interrupt"),
      timestamp: event.eventTs,
      metadata: {
        ...buildPinetControlMetadata("interrupt"),
        kind: "pinet_control",
        command: "interrupt",
        slackAgentSessionStopped: true,
      },
      scope: buildSlackThreadRuntimeScope({
        channelId: event.channel,
        context: existingThread?.context,
      }),
    });
  }

  private getCachedThread(threadTs: string): SlackThreadInfo | undefined {
    const cached = this.threads.get(threadTs);
    if (cached) {
      this.threads.set(threadTs, cached);
    }
    return cached;
  }

  private isReactionThreadAuthorized(
    threadTs: string,
    channelId: string,
    cachedThread?: SlackThreadInfo,
  ): boolean {
    if (cachedThread && cachedThread.channelId !== channelId) return false;

    // Deny by default (#812): without an explicit authorization gate, a
    // merely cached/known thread must never authorize reaction routing.
    const authorize = this.config.isReactionThreadAuthorized;
    if (!authorize) return false;

    try {
      return authorize(threadTs, channelId);
    } catch (error) {
      // Authorization failures must fail closed without posting visible
      // error reactions into threads Pinet does not own.
      reportDiagnostic(
        "error",
        `[slack-adapter] reaction thread authorization failed: ${errorMsg(error)}`,
      );
      return false;
    }
  }

  private messageMentionsBot(evt: Record<string, unknown>): boolean {
    if (!this.botUserId) return false;
    const text = typeof evt.text === "string" ? evt.text : "";
    return text.includes(`<@${this.botUserId}>`) || text.includes(`<@${this.botUserId}|`);
  }

  private requiresMentionInChannel(channelId: string): boolean {
    const channels = this.config.ingressGuard?.requireMention?.channels ?? [];
    return channels.some((channel) => channel.trim() === channelId);
  }

  private async shouldRequireMentionForMixedParticipantThread(input: {
    evt: Record<string, unknown>;
    channel: string;
    threadTs: string;
    userId: string;
    isDM: boolean;
  }): Promise<boolean> {
    const config = this.config.ingressGuard?.requireMention?.mixedParticipantThreads;
    if (!config?.enabled || input.isDM || typeof input.evt.thread_ts !== "string") {
      return false;
    }
    // Code channels are agent sessions where Slack expects replies without mentions.
    if (isCodeChannelThreadKey(input.channel, input.threadTs)) return false;

    if (!this.isPinetOwnedThreadForIngressGuard(input.threadTs, input.channel)) {
      return false;
    }

    const participants = await this.fetchThreadParticipantUserIds(
      input.channel,
      input.threadTs,
      input.userId,
    );
    if (!participants) {
      // Fail closed for this guard: if we cannot inspect the thread makeup,
      // require an explicit mention before Pinet acts in a configured mixed-thread posture.
      return true;
    }

    const trustedUsers = new Set(
      (config.trustedUsers ?? []).map((user) => user.trim()).filter(Boolean),
    );
    for (const participant of participants) {
      if (this.botUserId && participant === this.botUserId) continue;
      if (trustedUsers.has(participant)) continue;
      return true;
    }
    return false;
  }

  private isPinetOwnedThreadForIngressGuard(threadTs: string, channelId: string): boolean {
    const isOwned = this.config.isPinetOwnedThread;
    if (isOwned) {
      try {
        return isOwned(threadTs, channelId);
      } catch (error) {
        reportDiagnostic(
          "error",
          `[slack-adapter] Pinet-owned thread check failed: ${errorMsg(error)}`,
        );
        return false;
      }
    }

    const thread = this.getThread(threadTs);
    return !!thread && thread.channelId === channelId;
  }

  private async fetchThreadParticipantUserIds(
    channelId: string,
    threadTs: string,
    currentUserId: string,
  ): Promise<Set<string> | null> {
    const participants = new Set<string>();
    if (currentUserId) participants.add(currentUserId);

    try {
      const response = await this.callSlack("conversations.replies", this.config.botToken, {
        channel: channelId,
        ts: threadTs,
        limit: SLACK_INGRESS_GUARD_THREAD_PARTICIPANT_LIMIT,
      });
      const messages = Array.isArray(response.messages) ? response.messages : [];
      for (const message of messages) {
        if (!message || typeof message !== "object" || Array.isArray(message)) continue;
        const userId = (message as Record<string, unknown>).user;
        if (typeof userId === "string" && userId.length > 0) {
          participants.add(userId);
        }
      }
      return participants;
    } catch (error) {
      reportDiagnostic(
        "error",
        `[slack-adapter] failed to inspect Slack thread participants: ${errorMsg(error)}`,
      );
      return null;
    }
  }

  private async shouldRequireExplicitMention(input: {
    evt: Record<string, unknown>;
    channel: string;
    threadTs: string;
    userId: string;
    isDM: boolean;
  }): Promise<boolean> {
    if (!this.config.ingressGuard?.requireMention) return false;
    if (this.requiresMentionInChannel(input.channel)) return true;
    return this.shouldRequireMentionForMixedParticipantThread(input);
  }

  private async onMessage(evt: Record<string, unknown>): Promise<void> {
    if (this.shuttingDown) return;

    const classified = classifyMessage(
      evt,
      this.botUserId,
      this.getTrackedThreadIds(),
      this.config.isKnownThread,
    );
    if (!classified.relevant) return;

    const { channel, userId, text, isDM, isChannelMention, messageTs, metadata } = classified;

    // Check the allowlist before recording any thread state so unauthorized
    // traffic can never mint known-thread/affinity side effects (#812).
    if (!isSlackUserAllowed(this.allowlist, userId)) return;

    // A mention inside a code channel Pinet did not create starts a channel session (#1102).
    const threadTs =
      isChannelMention &&
      (await resolveCodeChannelAdoption({
        channel,
        botUserId: this.botUserId,
        cache: this.codeChannelAdoption,
        lookup: async (channelId) =>
          (await this.callSlack("conversations.info", this.config.botToken, {
            channel: channelId,
          })) as SlackConversationInfoDto,
      }))
        ? channel
        : classified.threadTs;
    if (this.shuttingDown) return;

    if (
      isDM &&
      typeof evt.thread_ts === "string" &&
      (await this.shouldSuppressLegacyThreadedDm(threadTs))
    ) {
      return;
    }

    if (
      !this.messageMentionsBot(evt) &&
      (await this.shouldRequireExplicitMention({ evt, channel, threadTs, userId, isDM }))
    ) {
      return;
    }

    if (!this.getThread(threadTs)) {
      this.threads.set(threadTs, {
        channelId: channel,
        threadTs,
        userId,
      });
    }
    const appContext = isDM ? extractAppContext(evt.app_context as SlackAppContextDto) : null;
    if (appContext) {
      // agent_view sends what the user is viewing on each DM message (#1102).
      const thread = this.getThread(threadTs)!;
      thread.context = appContext;
      try {
        this.config.rememberKnownThread?.(threadTs, channel, appContext);
      } catch {
        /* best effort — DB cache sync must not break Slack event handling */
      }
    }

    // The broker drops stale replays before any agent sees them, so nothing
    // would end a session begun for one (#1102).
    if (!isStaleSlackMessage({ source: "slack", timestamp: messageTs })) {
      const owner = this.config.agentDisplayIdentity
        ? this.config.getThreadOwnerIdentity?.(threadTs)
        : null;
      void this.threadStatuses.begin(
        channel,
        threadTs,
        DEFAULT_SLACK_THREAD_STATUS,
        owner ? buildSlackAgentIdentity(owner.name, owner.emoji) : undefined,
      );
    }
    void this.addReaction(channel, messageTs, "eyes");
    const pending = this.pendingEyes.get(threadTs) ?? [];
    pending.push({ channel, messageTs });
    if (pending.length > SLACK_PENDING_ATTENTION_MAX_MESSAGES_PER_THREAD) {
      pending.splice(0, pending.length - SLACK_PENDING_ATTENTION_MAX_MESSAGES_PER_THREAD);
    }
    this.pendingEyes.set(threadTs, pending);

    const userName = await this.resolveUser(userId);
    if (this.shuttingDown) return;

    const threadInfo = this.getThread(threadTs);
    this.inboundHandler?.({
      source: "slack",
      threadId: threadTs,
      channel,
      userId,
      userName,
      text,
      timestamp: messageTs,
      scope: buildSlackThreadRuntimeScope({
        channelId: channel,
        context: threadInfo?.context,
      }),
      ...(isChannelMention ? { isChannelMention: true } : {}),
      ...(metadata ? { metadata } : {}),
    });
  }

  private async emitInteractiveInbound(normalized: {
    channel: string;
    threadTs: string;
    userId: string;
    text: string;
    timestamp: string;
    metadata: Record<string, unknown>;
  }): Promise<void> {
    // Check the allowlist before recording in-memory or durable thread state
    // so unauthorized interactive events cannot mint known-thread/affinity
    // side effects (#812).
    if (!isSlackUserAllowed(this.allowlist, normalized.userId)) return;

    if (!this.getThread(normalized.threadTs)) {
      this.threads.set(normalized.threadTs, {
        channelId: normalized.channel,
        threadTs: normalized.threadTs,
        userId: normalized.userId,
      });
    }

    try {
      this.config.rememberKnownThread?.(normalized.threadTs, normalized.channel, null);
    } catch {
      /* best effort — DB cache sync must not break Slack event handling */
    }

    const userName = await this.resolveUser(normalized.userId);
    if (this.shuttingDown) return;

    const threadInfo = this.getThread(normalized.threadTs);
    this.inboundHandler?.({
      source: "slack",
      threadId: normalized.threadTs,
      channel: normalized.channel,
      userId: normalized.userId,
      userName,
      text: normalized.text,
      timestamp: normalized.timestamp,
      metadata: normalized.metadata,
      scope: buildSlackThreadRuntimeScope({
        channelId: normalized.channel,
        context: threadInfo?.context,
      }),
    });
  }

  private onMemberJoined(event: { channel: string; isSelf: boolean }): void {
    if (!event.isSelf) return;

    this.inboundHandler?.({
      source: "slack",
      threadId: "",
      channel: event.channel,
      userId: "system",
      text: `Bot was added to channel ${event.channel}`,
      timestamp: String(Date.now() / 1000),
      scope: buildSlackThreadRuntimeScope({ channelId: event.channel }),
    });
  }

  private async shouldSuppressLegacyThreadedDm(threadTs: string): Promise<boolean> {
    if (this.threads.get(threadTs)) return false;

    const known = this.config.getKnownThread?.(threadTs);
    if (!known || !known.channelId.startsWith("D") || known.context) return false;

    // Only Slack assistant threads can lose the context this guard protects.
    // A DM thread an agent started with its own post never had assistant
    // context, so replies to it route normally. Stay suppressed when the root
    // cannot be read.
    const response = await this.callSlack("conversations.replies", this.config.botToken, {
      channel: known.channelId,
      ts: threadTs,
      limit: 1,
    });
    const root = Array.isArray(response.messages) ? response.messages[0] : undefined;
    return !root || root.subtype === "assistant_app_thread";
  }

  private getThread(threadTs: string): SlackThreadInfo | undefined {
    const cached = this.threads.get(threadTs);
    if (cached) {
      this.threads.set(threadTs, cached);
      return cached;
    }

    const known = this.config.getKnownThread?.(threadTs);
    if (!known?.channelId) return undefined;

    const restored: SlackThreadInfo = {
      channelId: known.channelId,
      threadTs,
      userId: "",
      ...(known.context ? { context: known.context } : {}),
    };
    this.threads.set(threadTs, restored);
    return restored;
  }

  private async addReaction(channel: string, ts: string, emoji: string): Promise<void> {
    await addSlackReaction({
      slack: this.callSlack.bind(this),
      token: this.config.botToken,
      channel,
      timestamp: ts,
      emoji,
    });
  }

  private async removeReaction(channel: string, ts: string, emoji: string): Promise<void> {
    await removeSlackReaction({
      slack: this.callSlack.bind(this),
      token: this.config.botToken,
      channel,
      timestamp: ts,
      emoji,
    });
  }

  private async resolveUser(userId: string): Promise<string> {
    return resolveSlackUserName({
      slack: this.callSlack.bind(this),
      token: this.config.botToken,
      userId,
      cache: this.userNames,
      shouldUseResult: () => !this.shuttingDown,
    });
  }

  private async setSuggestedPrompts(channelId: string, threadTs?: string): Promise<void> {
    const prompts = this.config.suggestedPrompts ?? [
      { title: "Status", message: "What are you working on right now?" },
      { title: "Help", message: "I need help with something in the codebase" },
      { title: "Review", message: "Summarise the recent changes" },
    ];
    await setSlackSuggestedPrompts({
      slack: this.callSlack.bind(this),
      token: this.config.botToken,
      channelId,
      threadTs,
      prompts,
    });
  }
}

function isParsedThreadStarted(
  value: ParsedThreadStarted | Record<string, unknown>,
): value is ParsedThreadStarted {
  return (
    typeof value.channelId === "string" &&
    typeof value.threadTs === "string" &&
    typeof value.userId === "string"
  );
}

function isParsedThreadContextChanged(
  value: ParsedThreadContextChanged | Record<string, unknown>,
): value is ParsedThreadContextChanged {
  return typeof value.threadTs === "string";
}

function isParsedAppHomeOpened(
  value: ParsedAppHomeOpened | Record<string, unknown>,
): value is ParsedAppHomeOpened {
  return typeof value.userId === "string" && typeof value.tab === "string";
}

function errorMsg(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
