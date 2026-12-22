import type { InboxMessage } from "./helpers.js";

type SlackToolPolicyMessageRef = Pick<InboxMessage, "threadTs"> &
  Partial<Pick<InboxMessage, "channel">>;
import { evaluateSlackOriginCoreToolPolicy } from "./core-tool-guardrails.js";
import { evaluateSlackOriginRepoToolPolicy } from "./repo-tool-guardrails.js";
import { isBrokerForbiddenTool, type SecurityGuardrails } from "./guardrails.js";
import {
  consumePendingSlackToolPolicyTurn,
  deliverTrackedSlackFollowUpMessage as trackAndDeliverSlackFollowUpMessage,
  type PendingSlackToolPolicyTurn,
} from "./slack-turn-guardrails.js";

export interface SlackToolPolicyRuntimeDeps {
  getBrokerRole: () => "broker" | "follower" | null;
  getGuardrails: () => SecurityGuardrails;
  requireToolPolicy: (toolName: string, threadTs: string | undefined, action: string) => void;
  formatAction: (action: string) => string;
  formatError: (error: unknown) => string;
  deliverFollowUpMessage: (prompt: string) => boolean;
  beginThreadStatus?: (channel: string, threadTs: string, status: string) => Promise<void>;
  updateThreadStatus?: (channel: string, threadTs: string, status: string) => Promise<void>;
  /** Mark every thread this agent set processing as ready (#1102). */
  clearAllThreadStatuses?: () => Promise<void>;
  /** A Slack Stop held until its run starts has now started: act on it (#1102). */
  onHeldSlackStop?: (threadTs: string) => void;
  now?: () => number;
}

export interface SlackToolPolicyRuntime {
  deliverTrackedSlackFollowUpMessage: (options: {
    prompt: string;
    messages: SlackToolPolicyMessageRef[];
  }) => boolean;
  onInput: (event: { source?: string; text: string }) => Promise<void>;
  onTurnStart: () => Promise<void>;
  onTurnEnd: () => Promise<void>;
  onAgentEnd: () => Promise<void>;
  onToolCall: (event: {
    toolName: string;
    input: Record<string, unknown>;
  }) => Promise<{ block: true; reason: string } | undefined>;
  /** True when the current run, or the prompt starting it, covers this Slack thread. */
  isWorkingOnThread: (threadTs: string) => boolean;
  /**
   * Hold a Slack Stop for a thread whose prompt was delivered but whose run has
   * not started; returns false when no delivered prompt covers the thread.
   */
  holdSlackStopUntilRunStarts: (threadTs: string) => boolean;
}

// agent-default (not a user rule): 2026-12-22 — a held Stop only applies to a
// run that starts soon after it; a delivered prompt starts within milliseconds.
const HELD_SLACK_STOP_TTL_MS = 30_000;

export function createSlackToolPolicyRuntime(
  deps: SlackToolPolicyRuntimeDeps,
): SlackToolPolicyRuntime {
  const pendingSlackToolPolicyTurns: PendingSlackToolPolicyTurn[] = [];
  let nextSlackToolPolicyTurn: PendingSlackToolPolicyTurn | null = null;
  let activeSlackToolPolicyTurn: PendingSlackToolPolicyTurn | null = null;
  // Slack threads this run is working on, kept until agent_end so progress
  // refreshes their sessions on every turn of a long run (#1102).
  let runThreads: PendingSlackToolPolicyTurn["threads"] = [];
  const heldSlackStops = new Map<string, number>();

  function deliverTrackedSlackFollowUpMessage(options: {
    prompt: string;
    messages: SlackToolPolicyMessageRef[];
  }): boolean {
    return trackAndDeliverSlackFollowUpMessage({
      queue: pendingSlackToolPolicyTurns,
      prompt: options.prompt,
      messages: options.messages,
      deliver: deps.deliverFollowUpMessage,
    });
  }

  async function onInput(event: { source?: string; text: string }): Promise<void> {
    if (event.source !== "extension") {
      return;
    }

    nextSlackToolPolicyTurn = consumePendingSlackToolPolicyTurn(
      pendingSlackToolPolicyTurns,
      event.text,
    );
  }

  async function onTurnStart(): Promise<void> {
    activeSlackToolPolicyTurn = nextSlackToolPolicyTurn;
    nextSlackToolPolicyTurn = null;
    const threads = activeSlackToolPolicyTurn?.threads ?? [];
    runThreads = [...runThreads, ...threads];
    const now = (deps.now ?? Date.now)();
    for (const [threadTs, heldAt] of heldSlackStops) {
      if (now - heldAt > HELD_SLACK_STOP_TTL_MS) heldSlackStops.delete(threadTs);
    }
    const held = threads.find((thread) => heldSlackStops.has(thread.threadTs));
    if (held) {
      heldSlackStops.clear();
      deps.onHeldSlackStop?.(held.threadTs);
      return;
    }
    // Every Slack thread in the batch is being worked on, not just a single-thread turn's.
    await Promise.all(
      threads.map((thread) =>
        deps.beginThreadStatus?.(thread.channel, thread.threadTs, "is thinking…"),
      ),
    ).catch(() => {
      /* best effort */
    });
  }

  async function onTurnEnd(): Promise<void> {
    // The agent may run more turns; its session status ends with the run, in onAgentEnd.
    activeSlackToolPolicyTurn = null;
  }

  async function onAgentEnd(): Promise<void> {
    activeSlackToolPolicyTurn = null;
    runThreads = [];
    // Agent sessions do not clear when the agent posts, so the end of the run ends
    // every session this agent marked processing, including batched threads it
    // did not reply in (#1102).
    await deps.clearAllThreadStatuses?.().catch(() => {
      /* best effort */
    });
  }

  async function onToolCall(event: {
    toolName: string;
    input: Record<string, unknown>;
  }): Promise<{ block: true; reason: string } | undefined> {
    await Promise.all(
      runThreads.map((thread) =>
        deps.updateThreadStatus?.(thread.channel, thread.threadTs, "Calling tool…"),
      ),
    ).catch(() => {
      /* best effort */
    });

    if (deps.getBrokerRole() === "broker" && isBrokerForbiddenTool(event.toolName)) {
      return {
        block: true,
        reason: `Tool "${event.toolName}" is forbidden for the broker role. The broker coordinates — it does not code. Use pinet action=send to delegate to a connected worker instead.`,
      };
    }

    const corePolicy = evaluateSlackOriginCoreToolPolicy({
      turn: activeSlackToolPolicyTurn,
      toolName: event.toolName,
      input: event.input,
      guardrails: deps.getGuardrails(),
      requireToolPolicy: deps.requireToolPolicy,
      formatAction: deps.formatAction,
      formatError: deps.formatError,
    });
    if (corePolicy) {
      return corePolicy;
    }

    return evaluateSlackOriginRepoToolPolicy({
      turn: activeSlackToolPolicyTurn,
      toolName: event.toolName,
      input: event.input,
      guardrails: deps.getGuardrails(),
      requireToolPolicy: deps.requireToolPolicy,
      formatAction: deps.formatAction,
      formatError: deps.formatError,
    });
  }

  function holdSlackStopUntilRunStarts(threadTs: string): boolean {
    const covers = (turn: PendingSlackToolPolicyTurn | null) =>
      turn?.threads.some((thread) => thread.threadTs === threadTs) ?? false;
    // Only the prompt about to start: an older unmatched entry would otherwise
    // hold a Stop for a later, unrelated run on the thread.
    if (!covers(nextSlackToolPolicyTurn) && !covers(pendingSlackToolPolicyTurns.at(-1) ?? null)) {
      return false;
    }
    heldSlackStops.set(threadTs, (deps.now ?? Date.now)());
    return true;
  }

  function isWorkingOnThread(threadTs: string): boolean {
    const covers = (turn: PendingSlackToolPolicyTurn | null) =>
      turn?.threads.some((thread) => thread.threadTs === threadTs) ?? false;
    return (
      runThreads.some((thread) => thread.threadTs === threadTs) ||
      covers(activeSlackToolPolicyTurn) ||
      covers(nextSlackToolPolicyTurn)
    );
  }

  return {
    isWorkingOnThread,
    holdSlackStopUntilRunStarts,
    deliverTrackedSlackFollowUpMessage,
    onInput,
    onTurnStart,
    onTurnEnd,
    onAgentEnd,
    onToolCall,
  };
}
