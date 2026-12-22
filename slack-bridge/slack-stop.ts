import {
  parsePinetControlCommand,
  type InboxMessage,
  type PinetControlMetadata,
} from "./helpers.js";

/**
 * A press of Slack's Stop button on one agent session (#1102), as the broker
 * delivers it: `SlackAdapter.onAgentSessionStopped` routes a `pinet:control`
 * interrupt to the thread's owner, tagged `slackAgentSessionStopped`.
 */
export interface SlackStopRequest {
  threadTs: string;
  channel: string | null;
}

export interface SlackStopMessage {
  threadId?: string;
  channel?: string;
  metadata?: PinetControlMetadata | null;
}

export function extractSlackStopRequest(message: SlackStopMessage): SlackStopRequest | null {
  const metadata = message.metadata ?? {};
  if (metadata.slackAgentSessionStopped !== true) return null;
  const command =
    metadata.type === "pinet:control"
      ? parsePinetControlCommand(metadata.action)
      : metadata.kind === "pinet_control"
        ? parsePinetControlCommand(metadata.command)
        : null;
  if (command !== "interrupt") return null;
  const threadTs = message.threadId?.trim();
  if (!threadTs || threadTs.startsWith("a2a:")) return null;
  return {
    threadTs,
    channel:
      typeof metadata.channel === "string" && metadata.channel
        ? metadata.channel
        : message.channel || null,
  };
}

export interface SlackStopInboxEntry {
  inboxId: number;
  message: SlackStopMessage;
}

/**
 * Split one inbox batch into Stop requests, the earlier messages on a stopped
 * thread that Stop cancels before they start, and everything else. Messages
 * that arrive after the Stop (for example a new instruction) are kept.
 */
export function partitionSlackStopEntries<T extends SlackStopInboxEntry>(
  entries: readonly T[],
): {
  stops: Array<{ inboxId: number; stop: SlackStopRequest }>;
  cancelled: T[];
  remaining: T[];
} {
  const stops: Array<{ inboxId: number; stop: SlackStopRequest }> = [];
  const lastStopInboxIdByThread = new Map<string, number>();
  for (const entry of entries) {
    const stop = extractSlackStopRequest(entry.message);
    if (!stop) continue;
    stops.push({ inboxId: entry.inboxId, stop });
    const previous = lastStopInboxIdByThread.get(stop.threadTs) ?? -Infinity;
    lastStopInboxIdByThread.set(stop.threadTs, Math.max(previous, entry.inboxId));
  }
  if (stops.length === 0) return { stops, cancelled: [], remaining: [...entries] };

  const stopInboxIds = new Set(stops.map((entry) => entry.inboxId));
  const cancelled: T[] = [];
  const remaining: T[] = [];
  for (const entry of entries) {
    if (stopInboxIds.has(entry.inboxId)) continue;
    const threadTs = entry.message.threadId;
    const stopInboxId = threadTs ? lastStopInboxIdByThread.get(threadTs) : undefined;
    if (stopInboxId !== undefined && entry.inboxId < stopInboxId) cancelled.push(entry);
    else remaining.push(entry);
  }
  return { stops, cancelled, remaining };
}

/** Remove queued, not-yet-started messages for one thread; returns their broker inbox ids. */
export function discardQueuedSlackThreadMessages(
  inbox: InboxMessage[],
  threadTs: string,
): { removed: number; brokerInboxIds: number[] } {
  let removed = 0;
  const brokerInboxIds: number[] = [];
  for (let index = inbox.length - 1; index >= 0; index--) {
    const message = inbox[index];
    if (message?.threadTs !== threadTs) continue;
    inbox.splice(index, 1);
    removed++;
    if (message.brokerInboxId != null && message.brokerInboxOrigin !== "subtree") {
      brokerInboxIds.push(message.brokerInboxId);
    }
  }
  return { removed, brokerInboxIds };
}

export type SlackStopOutcome =
  | "aborted"
  | "held_until_run_starts"
  | "cancelled_queued"
  | "not_running"
  | "still_running";

export interface SlackStopDeps {
  /** True while the current agent run is working on this Slack thread. */
  isRunWorkingOnThread: (threadTs: string) => boolean;
  isIdle: () => boolean;
  abort: () => void;
  /** Drop this thread's queued messages that have not started; returns how many. */
  discardQueuedThreadMessages: (threadTs: string) => number;
  /** Put the session back to working when Stop could not interrupt the run. */
  markThreadWorking: (channel: string, threadTs: string) => Promise<void>;
  /**
   * After an abort, put the run's messages from other threads back in the inbox,
   * so their work runs again instead of being lost; returns how many.
   */
  requeueOtherThreadMessages: (stoppedThreadTs: string) => number;
  /** Hold the Stop when the thread's prompt was delivered but its run has not started. */
  holdUntilRunStarts: (threadTs: string) => boolean;
  notify: (message: string, level: "info" | "warning") => void;
}

/**
 * Act on a Slack Stop for one thread. Stop interrupts the current run only when
 * that run is working on the stopped thread; messages from other threads in that
 * run go back in the inbox, so unrelated work is not lost. It always cancels the
 * stopped thread's queued messages. A Stop that lands after the thread's prompt
 * was delivered but before its run started is held and applied when it starts.
 * If the run cannot be interrupted, the session is set back to working, so Slack
 * does not show the agent as stopped while it carries on.
 */
export function handleSlackStopRequest(
  stop: SlackStopRequest,
  deps: SlackStopDeps,
): SlackStopOutcome {
  const discarded = deps.discardQueuedThreadMessages(stop.threadTs);
  if (!deps.isIdle() && deps.isRunWorkingOnThread(stop.threadTs)) {
    try {
      deps.abort();
      const requeued = deps.requeueOtherThreadMessages(stop.threadTs);
      deps.notify(
        `Slack Stop pressed in ${stop.threadTs}: interrupted the current run` +
          (requeued > 0 ? `; ${requeued} message(s) from other threads will run again.` : "."),
        "warning",
      );
      return "aborted";
    } catch {
      if (stop.channel) {
        void deps.markThreadWorking(stop.channel, stop.threadTs).catch(() => undefined);
      }
      deps.notify(
        `Slack Stop pressed in ${stop.threadTs}, but the current run could not be interrupted.`,
        "warning",
      );
      return "still_running";
    }
  }
  if (deps.holdUntilRunStarts(stop.threadTs)) return "held_until_run_starts";
  if (discarded > 0) {
    deps.notify(
      `Slack Stop pressed in ${stop.threadTs}: cancelled ${discarded} queued message${discarded === 1 ? "" : "s"}.`,
      "info",
    );
    return "cancelled_queued";
  }
  return "not_running";
}
