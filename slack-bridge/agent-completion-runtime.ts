import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export interface AgentCompletionRuntimeDeps {
  clearFollowUpPending: () => void;
  signalAgentFree: (ctx: ExtensionContext) => Promise<unknown>;
  formatError: (error: unknown) => string;
}

export interface AgentCompletionRuntime {
  onAgentEnd: (_event: unknown, ctx: ExtensionContext) => Promise<void>;
}

/** Frees the agent after a run. Slack session status ends in the tool policy runtime. */
export function createAgentCompletionRuntime(
  deps: AgentCompletionRuntimeDeps,
): AgentCompletionRuntime {
  async function onAgentEnd(_event: unknown, ctx: ExtensionContext): Promise<void> {
    deps.clearFollowUpPending();

    try {
      await deps.signalAgentFree(ctx);
    } catch (err) {
      ctx.ui.notify(`Pinet auto-free failed: ${deps.formatError(err)}`, "warning");
    }
  }

  return { onAgentEnd };
}
