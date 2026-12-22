import { reportDiagnostic } from "@pinet/transport-core/diagnostics";
import type { SlackAgentIdentity, SlackCall } from "./slack-access.js";
import { isCodeChannelThreadKey } from "./slack-code-channels.js";

// Slack ends a `processing` agent session after one hour; progress updates
// re-send it at most this often. That also restores "Working…" soon after the
// broker marks a session active on an interim reply.
export const SLACK_THREAD_STATUS_REFRESH_MS = 60_000; // agent-default (not a user rule): 2026-12-21

export const DEFAULT_SLACK_THREAD_STATUS = "is thinking…";

export interface SlackThreadStatusInput {
  slack: SlackCall;
  token: string;
  channelId: string;
  threadTs: string;
  status: string;
  /** Session name and icon; Slack keeps them across later status changes. */
  identity?: SlackAgentIdentity;
}

/**
 * Set the Slack agent session for a thread: a non-empty status shows Slack's
 * "Working…" state with its stop button, an empty one marks the session ready
 * (#1102). Agent sessions take no custom status text, and unlike the legacy
 * assistant.threads.setStatus they do not clear when the agent posts, so every
 * turn must end with an empty status.
 */
export async function setSlackThreadStatus(input: SlackThreadStatusInput): Promise<void> {
  await input.slack("agents.sessions.setStatus", input.token, {
    channel_id: input.channelId,
    // A code channel is one session, addressed without thread_ts.
    ...(isCodeChannelThreadKey(input.channelId, input.threadTs)
      ? {}
      : { thread_ts: input.threadTs }),
    status: input.status.length > 0 ? "processing" : "active",
    ...input.identity,
  });
}

export interface SlackThreadStatusManagerDeps {
  slack: SlackCall;
  getBotToken: () => string;
  formatError: (error: unknown) => string;
  /** Per-agent session name and icon, when per-agent identity is on (#1102). */
  getIdentity?: () => SlackAgentIdentity | undefined;
  now?: () => number;
  maxActiveThreads?: number;
}

interface ProcessingThread {
  channelId: string;
  threadTs: string;
  sentAt: number;
}

function statusKey(channelId: string, threadTs: string): string {
  return `${channelId}:${threadTs}`;
}

/**
 * Tracks the Slack threads this process marked as processing, so the end of
 * the agent's run can mark every one of them ready. There is no heartbeat:
 * Slack's one-hour processing timeout bounds anything a crash leaves behind,
 * and a timer here would keep re-setting sessions another process ended.
 */
export class SlackThreadStatusManager {
  private readonly processing = new Map<string, ProcessingThread>();

  constructor(private readonly deps: SlackThreadStatusManagerDeps) {}

  /**
   * Mark a thread processing. The label is accepted for callers; Slack shows a
   * fixed "Working…". `identity` overrides the manager's own for this session.
   */
  async begin(
    channelId: string,
    threadTs: string,
    _status?: string,
    identity?: SlackAgentIdentity,
  ): Promise<void> {
    await this.markProcessing(channelId, threadTs, identity ? { identity } : {});
  }

  /** Record a session another caller marked processing, without calling Slack. */
  track(channelId: string, threadTs: string): void {
    const key = statusKey(channelId, threadTs);
    this.processing.delete(key);
    this.processing.set(key, { channelId, threadTs, sentAt: this.now() });
  }

  isTracked(channelId: string, threadTs: string): boolean {
    return this.processing.has(statusKey(channelId, threadTs));
  }

  /** begin/clear for an explicit agent request: Slack errors reach the caller. */
  async set(channelId: string, threadTs: string, working: boolean): Promise<void> {
    if (working) await this.markProcessing(channelId, threadTs, { throwOnError: true });
    else {
      this.processing.delete(statusKey(channelId, threadTs));
      await this.send(channelId, threadTs, "", { throwOnError: true });
    }
  }

  /** A progress update: refresh the session only when it was not sent recently. */
  async update(channelId: string, threadTs: string, _status?: string): Promise<void> {
    const entry = this.processing.get(statusKey(channelId, threadTs));
    if (entry && this.now() - entry.sentAt < SLACK_THREAD_STATUS_REFRESH_MS) return;
    await this.markProcessing(channelId, threadTs);
  }

  async clear(channelId: string, threadTs: string): Promise<void> {
    this.processing.delete(statusKey(channelId, threadTs));
    await this.send(channelId, threadTs, "");
  }

  /** True while this process has the thread's session marked processing. */
  isWorking(threadTs: string): boolean {
    for (const entry of this.processing.values()) {
      if (entry.threadTs === threadTs) return true;
    }
    return false;
  }

  /** Stop tracking a thread whose session another caller already ended. */
  forget(channelId: string, threadTs: string): void {
    this.processing.delete(statusKey(channelId, threadTs));
  }

  async clearAll(): Promise<void> {
    const entries = [...this.processing.values()];
    this.processing.clear();
    await Promise.all(entries.map((entry) => this.send(entry.channelId, entry.threadTs, "")));
  }

  private async markProcessing(
    channelId: string,
    threadTs: string,
    options: { throwOnError?: boolean; identity?: SlackAgentIdentity } = {},
  ): Promise<void> {
    const key = statusKey(channelId, threadTs);
    this.processing.delete(key);
    // agent-default (not a user rule): 2026-12-21 — bounds memory; an evicted
    // session falls back to Slack's one-hour timeout.
    if (this.processing.size >= (this.deps.maxActiveThreads ?? 100)) {
      const oldest = this.processing.keys().next().value;
      if (oldest !== undefined) this.processing.delete(oldest);
    }
    this.processing.set(key, { channelId, threadTs, sentAt: this.now() });
    await this.send(channelId, threadTs, DEFAULT_SLACK_THREAD_STATUS, options);
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private async send(
    channelId: string,
    threadTs: string,
    status: string,
    options: { throwOnError?: boolean; identity?: SlackAgentIdentity } = {},
  ): Promise<void> {
    // Slack keeps the override across status changes, so only begin sends it.
    const identity = status ? (options.identity ?? this.deps.getIdentity?.()) : undefined;
    try {
      await setSlackThreadStatus({
        slack: this.deps.slack,
        token: this.deps.getBotToken(),
        channelId,
        threadTs,
        status,
        ...(identity ? { identity } : {}),
      });
    } catch (error) {
      if (options.throwOnError) throw error;
      reportDiagnostic(
        "error",
        `[slack-bridge] Slack thread status update failed: ${this.deps.formatError(error)}`,
      );
    }
  }
}
