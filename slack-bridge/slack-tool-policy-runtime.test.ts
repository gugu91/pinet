import { describe, expect, it, vi } from "vitest";
import {
  createSlackToolPolicyRuntime,
  type SlackToolPolicyRuntimeDeps,
} from "./slack-tool-policy-runtime.js";

function createDeps(overrides: Partial<SlackToolPolicyRuntimeDeps> = {}) {
  const deliverFollowUpMessage = vi.fn(() => true);
  const requireToolPolicy = vi.fn();

  const deps: SlackToolPolicyRuntimeDeps = {
    getBrokerRole: () => null,
    getGuardrails: () => ({}),
    requireToolPolicy,
    formatAction: (action) => `<${action}>`,
    formatError: (error) => (error instanceof Error ? error.message : String(error)),
    deliverFollowUpMessage,
    ...overrides,
  };

  return {
    deps,
    deliverFollowUpMessage,
    requireToolPolicy,
  };
}

describe("createSlackToolPolicyRuntime", () => {
  it("tracks a delivered Slack follow-up turn across input and turn lifecycle", async () => {
    const { deps, deliverFollowUpMessage, requireToolPolicy } = createDeps({
      getGuardrails: () => ({ requireConfirmation: ["read"] }),
    });
    const runtime = createSlackToolPolicyRuntime(deps);

    expect(
      runtime.deliverTrackedSlackFollowUpMessage({
        prompt: "guarded slack prompt",
        messages: [{ threadTs: "100.1" }],
      }),
    ).toBe(true);
    expect(deliverFollowUpMessage).toHaveBeenCalledWith("guarded slack prompt");

    await runtime.onInput({ source: "extension", text: "guarded slack prompt" });
    await runtime.onTurnStart();

    await expect(
      runtime.onToolCall({
        toolName: "read",
        input: { path: "plans/440.md" },
      }),
    ).resolves.toBeUndefined();
    expect(requireToolPolicy).toHaveBeenCalledWith(
      "read",
      "100.1",
      "path=plans/440.md | offset= | limit=",
    );

    await runtime.onTurnEnd();
    await expect(
      runtime.onToolCall({
        toolName: "read",
        input: { path: "plans/440.md" },
      }),
    ).resolves.toBeUndefined();
    expect(requireToolPolicy).toHaveBeenCalledTimes(1);
  });

  it("ignores non-extension input and rolls back undelivered turns", async () => {
    const { deps, requireToolPolicy } = createDeps({
      getGuardrails: () => ({ requireConfirmation: ["read"] }),
      deliverFollowUpMessage: vi.fn(() => false),
    });
    const runtime = createSlackToolPolicyRuntime(deps);

    expect(
      runtime.deliverTrackedSlackFollowUpMessage({
        prompt: "guarded slack prompt",
        messages: [{ threadTs: "100.1" }],
      }),
    ).toBe(false);

    await runtime.onInput({ source: "user", text: "guarded slack prompt" });
    await runtime.onInput({ source: "extension", text: "guarded slack prompt" });
    await runtime.onTurnStart();

    await expect(
      runtime.onToolCall({
        toolName: "read",
        input: { path: "plans/440.md" },
      }),
    ).resolves.toBeUndefined();
    expect(requireToolPolicy).not.toHaveBeenCalled();
  });

  it("blocks guarded core tools for batched multi-thread Slack turns without a confirmation thread", async () => {
    const { deps, requireToolPolicy } = createDeps({
      getGuardrails: () => ({ requireConfirmation: ["read"] }),
    });
    const runtime = createSlackToolPolicyRuntime(deps);

    runtime.deliverTrackedSlackFollowUpMessage({
      prompt: "batched prompt",
      messages: [{ threadTs: "100.1" }, { threadTs: "200.2" }, { threadTs: "100.1" }],
    });
    await runtime.onInput({ source: "extension", text: "batched prompt" });
    await runtime.onTurnStart();

    await expect(
      runtime.onToolCall({
        toolName: "read",
        input: { path: "plans/440.md" },
      }),
    ).resolves.toEqual({
      block: true,
      reason:
        'Tool "read" requires Slack confirmation for action <path=plans/440.md | offset= | limit=>, but this Slack-triggered turn currently batches 2 threads. Process one Slack thread at a time before using that tool.',
    });
    expect(requireToolPolicy).not.toHaveBeenCalled();
  });

  it("routes the five-tool repo slice through the same Slack turn policy gate", async () => {
    const { deps, requireToolPolicy } = createDeps({
      getGuardrails: () => ({ requireConfirmation: ["psql"] }),
    });
    const runtime = createSlackToolPolicyRuntime(deps);

    runtime.deliverTrackedSlackFollowUpMessage({
      prompt: "repo-tool prompt",
      messages: [{ threadTs: "100.1" }],
    });
    await runtime.onInput({ source: "extension", text: "repo-tool prompt" });
    await runtime.onTurnStart();

    await expect(
      runtime.onToolCall({
        toolName: "psql",
        input: { query: "select *\nfrom agents", format: "csv" },
      }),
    ).resolves.toBeUndefined();
    expect(requireToolPolicy).toHaveBeenCalledWith(
      "psql",
      "100.1",
      "format=csv | query=select * from agents",
    );
  });

  it("hard-blocks write-capable repo tools under Slack readOnly mode", async () => {
    const { deps, requireToolPolicy } = createDeps({
      getGuardrails: () => ({ readOnly: true }),
    });
    const runtime = createSlackToolPolicyRuntime(deps);

    runtime.deliverTrackedSlackFollowUpMessage({
      prompt: "repo-write prompt",
      messages: [{ threadTs: "100.1" }],
    });
    await runtime.onInput({ source: "extension", text: "repo-write prompt" });
    await runtime.onTurnStart();

    await expect(
      runtime.onToolCall({
        toolName: "comment_add",
        input: { comment: "hello from slack" },
      }),
    ).resolves.toEqual({
      block: true,
      reason: 'Tool "comment_add" is blocked by Slack security guardrails.',
    });
    expect(requireToolPolicy).not.toHaveBeenCalled();
  });

  it("marks every Slack thread in a batch working and ends them all at agent end (#1102)", async () => {
    const beginThreadStatus = vi.fn(async () => undefined);
    const updateThreadStatus = vi.fn(async () => undefined);
    const clearAllThreadStatuses = vi.fn(async () => undefined);
    const { deps } = createDeps({
      beginThreadStatus,
      updateThreadStatus,
      clearAllThreadStatuses,
    });
    const runtime = createSlackToolPolicyRuntime(deps);

    runtime.deliverTrackedSlackFollowUpMessage({
      prompt: "batch prompt",
      messages: [
        { channel: "C100", threadTs: "100.1" },
        { channel: "C200", threadTs: "200.1" },
        { channel: "C100", threadTs: "100.1" },
      ],
    });
    await runtime.onInput({ source: "extension", text: "batch prompt" });
    await runtime.onTurnStart();
    expect(beginThreadStatus.mock.calls).toEqual([
      ["C100", "100.1", "is thinking…"],
      ["C200", "200.1", "is thinking…"],
    ]);

    // Turn boundaries inside one run leave the sessions working, and later
    // turns' progress still refreshes every thread in the run.
    await runtime.onTurnEnd();
    expect(clearAllThreadStatuses).not.toHaveBeenCalled();
    await runtime.onTurnStart();
    await runtime.onToolCall({ toolName: "read", input: { path: "README.md" } });
    expect(updateThreadStatus.mock.calls).toEqual([
      ["C100", "100.1", "Calling tool…"],
      ["C200", "200.1", "Calling tool…"],
    ]);

    // Slack Stop on either batched thread targets this run; other threads do not.
    expect(runtime.isWorkingOnThread("200.1")).toBe(true);
    expect(runtime.isWorkingOnThread("300.1")).toBe(false);

    await runtime.onAgentEnd();
    expect(clearAllThreadStatuses).toHaveBeenCalledTimes(1);
    expect(runtime.isWorkingOnThread("100.1")).toBe(false);
  });

  it("applies a Slack Stop held between prompt delivery and turn start (#1102)", async () => {
    const beginThreadStatus = vi.fn(async () => undefined);
    const onHeldSlackStop = vi.fn();
    const { deps } = createDeps({ beginThreadStatus, onHeldSlackStop });
    const runtime = createSlackToolPolicyRuntime(deps);

    expect(runtime.holdSlackStopUntilRunStarts("100.1")).toBe(false);
    runtime.deliverTrackedSlackFollowUpMessage({
      prompt: "stopped prompt",
      messages: [{ channel: "C100", threadTs: "100.1" }],
    });
    expect(runtime.holdSlackStopUntilRunStarts("100.1")).toBe(true);
    expect(runtime.holdSlackStopUntilRunStarts("200.1")).toBe(false);
    // An older delivered prompt that never started does not hold Stops for its thread.
    runtime.deliverTrackedSlackFollowUpMessage({
      prompt: "newer prompt",
      messages: [{ channel: "C300", threadTs: "300.1" }],
    });
    expect(runtime.holdSlackStopUntilRunStarts("300.1")).toBe(true);

    await runtime.onInput({ source: "extension", text: "stopped prompt" });
    await runtime.onTurnStart();

    expect(onHeldSlackStop).toHaveBeenCalledWith("100.1");
    expect(runtime.holdSlackStopUntilRunStarts("100.1")).toBe(false);
    // The stopped run never shows "working" again.
    expect(beginThreadStatus).not.toHaveBeenCalled();
    expect(runtime.isWorkingOnThread("100.1")).toBe(true);
  });

  it("reports progress on a single Slack thread", async () => {
    const updateThreadStatus = vi.fn(async () => undefined);
    const { deps } = createDeps({ updateThreadStatus });
    const runtime = createSlackToolPolicyRuntime(deps);

    runtime.deliverTrackedSlackFollowUpMessage({
      prompt: "status prompt",
      messages: [{ channel: "C100", threadTs: "100.1" }],
    });
    await runtime.onInput({ source: "extension", text: "status prompt" });
    await runtime.onTurnStart();
    await runtime.onToolCall({ toolName: "read", input: { path: "README.md" } });
    expect(updateThreadStatus).toHaveBeenCalledWith("C100", "100.1", "Calling tool…");
  });

  it("clears the active Slack tool-policy turn on agent_end", async () => {
    const { deps, requireToolPolicy } = createDeps({
      getGuardrails: () => ({ requireConfirmation: ["read"] }),
    });
    const runtime = createSlackToolPolicyRuntime(deps);

    runtime.deliverTrackedSlackFollowUpMessage({
      prompt: "guarded slack prompt",
      messages: [{ threadTs: "100.1" }],
    });
    await runtime.onInput({ source: "extension", text: "guarded slack prompt" });
    await runtime.onTurnStart();
    await runtime.onAgentEnd();

    await expect(
      runtime.onToolCall({
        toolName: "read",
        input: { path: "plans/440.md" },
      }),
    ).resolves.toBeUndefined();
    expect(requireToolPolicy).not.toHaveBeenCalled();
  });

  it("hard-blocks forbidden broker tools before Slack-origin policy checks", async () => {
    const { deps, requireToolPolicy } = createDeps({
      getBrokerRole: () => "broker",
      getGuardrails: () => ({ requireConfirmation: ["edit"] }),
    });
    const runtime = createSlackToolPolicyRuntime(deps);

    await expect(
      runtime.onToolCall({
        toolName: "edit",
        input: { path: "slack-bridge/index.ts", edits: [] },
      }),
    ).resolves.toEqual({
      block: true,
      reason:
        'Tool "edit" is forbidden for the broker role. The broker coordinates — it does not code. Use pinet action=send to delegate to a connected worker instead.',
    });
    expect(requireToolPolicy).not.toHaveBeenCalled();
  });
});
