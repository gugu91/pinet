import { describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  createAgentCompletionRuntime,
  type AgentCompletionRuntimeDeps,
} from "./agent-completion-runtime.js";

function createContext() {
  const notify = vi.fn();
  const ctx = {
    cwd: process.cwd(),
    hasUI: true,
    isIdle: () => true,
    ui: {
      theme: {
        fg: (_color: string, text: string) => text,
      },
      notify,
      setStatus: vi.fn(),
    },
    sessionManager: {
      getEntries: () => [],
      getHeader: () => null,
      getLeafId: () => "leaf-123",
      getSessionFile: () => "/tmp/agent-completion-runtime.json",
    },
  } as unknown as ExtensionContext;

  return { ctx, notify };
}

function createDeps(overrides: Partial<AgentCompletionRuntimeDeps> = {}) {
  const clearFollowUpPending = vi.fn();
  const signalAgentFree = vi.fn(async () => ({ queuedInboxCount: 0, drainedQueuedInbox: false }));

  const deps: AgentCompletionRuntimeDeps = {
    clearFollowUpPending,
    signalAgentFree,
    formatError: (error) => (error instanceof Error ? error.message : String(error)),
    ...overrides,
  };

  return { deps, clearFollowUpPending };
}

describe("createAgentCompletionRuntime", () => {
  it("clears follow-up pending before freeing the agent", async () => {
    const signalAgentFree = vi.fn(async () => ({ queuedInboxCount: 0, drainedQueuedInbox: false }));
    const { deps, clearFollowUpPending } = createDeps({ signalAgentFree });
    const runtime = createAgentCompletionRuntime(deps);
    const { ctx, notify } = createContext();

    await runtime.onAgentEnd({}, ctx);

    expect(clearFollowUpPending).toHaveBeenCalledTimes(1);
    expect(signalAgentFree).toHaveBeenCalledWith(ctx);
    expect(clearFollowUpPending.mock.invocationCallOrder[0]).toBeLessThan(
      signalAgentFree.mock.invocationCallOrder[0] ?? Infinity,
    );
    expect(notify).not.toHaveBeenCalled();
  });

  it("warns when auto-free fails", async () => {
    const signalAgentFree = vi.fn(async () => {
      throw new Error("status sync failed once");
    });
    const { deps, clearFollowUpPending } = createDeps({ signalAgentFree });
    const runtime = createAgentCompletionRuntime(deps);
    const { ctx, notify } = createContext();

    await runtime.onAgentEnd({}, ctx);

    expect(clearFollowUpPending).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(
      "Pinet auto-free failed: status sync failed once",
      "warning",
    );
  });
});
