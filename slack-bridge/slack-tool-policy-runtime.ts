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
}

export function createSlackToolPolicyRuntime(
  deps: SlackToolPolicyRuntimeDeps,
): SlackToolPolicyRuntime {
  const pendingSlackToolPolicyTurns: PendingSlackToolPolicyTurn[] = [];
  let nextSlackToolPolicyTurn: PendingSlackToolPolicyTurn | null = null;
  let activeSlackToolPolicyTurn: PendingSlackToolPolicyTurn | null = null;
  // Slack threads this run is working on, kept until agent_end so progress
  // refreshes their sessions on every turn of a long run (#1102).
  let runThreads: PendingSlackToolPolicyTurn["threads"] = [];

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

  return {
    deliverTrackedSlackFollowUpMessage,
    onInput,
    onTurnStart,
    onTurnEnd,
    onAgentEnd,
    onToolCall,
  };
}
