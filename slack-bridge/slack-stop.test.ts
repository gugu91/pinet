import { describe, expect, it, vi } from "vitest";
import {
  buildPinetControlMetadata,
  extractPinetControlCommand,
  type InboxMessage,
} from "./helpers.js";
import {
  discardQueuedSlackThreadMessages,
  extractSlackStopRequest,
  handleSlackStopRequest,
  partitionSlackStopEntries,
  type SlackStopDeps,
} from "./slack-stop.js";

// Exactly what SlackAdapter.onAgentSessionStopped sends and the broker stores.
const stopMetadata = {
  ...buildPinetControlMetadata("interrupt"),
  kind: "pinet_control",
  command: "interrupt",
  slackAgentSessionStopped: true,
  channel: "D1",
};
const stopEntry = (inboxId: number, threadId = "100.1") => ({
  inboxId,
  message: {
    threadId,
    body: '{"type":"pinet:control","action":"interrupt"}',
    metadata: stopMetadata,
  },
});
const textEntry = (inboxId: number, threadId: string) => ({
  inboxId,
  message: { threadId, body: "hello", metadata: { channel: "D1" } },
});

describe("extractSlackStopRequest", () => {
  it("recognises the broker's Slack Stop interrupt", () => {
    expect(extractSlackStopRequest(stopEntry(1).message)).toEqual({
      threadTs: "100.1",
      channel: "D1",
    });
  });

  it("ignores interrupts users could type and non-Stop control messages", () => {
    expect(
      extractSlackStopRequest({
        threadId: "100.1",
        metadata: buildPinetControlMetadata("interrupt"),
      }),
    ).toBeNull();
    expect(
      extractSlackStopRequest({
        threadId: "100.1",
        metadata: { ...stopMetadata, ...buildPinetControlMetadata("exit"), command: "exit" },
      }),
    ).toBeNull();
    expect(extractSlackStopRequest({ threadId: "a2a:x:y", metadata: stopMetadata })).toBeNull();
    // The generic control path still refuses Slack-thread control text.
    expect(
      extractPinetControlCommand({ threadId: "100.1", body: "/interrupt", metadata: {} }),
    ).toBeNull();
  });
});

describe("partitionSlackStopEntries", () => {
  it("cancels earlier messages on the stopped thread and keeps later or unrelated ones", () => {
    const entries = [
      textEntry(1, "100.1"),
      textEntry(2, "200.1"),
      stopEntry(3),
      textEntry(4, "100.1"),
    ];
    const result = partitionSlackStopEntries(entries);
    expect(result.stops.map((entry) => entry.inboxId)).toEqual([3]);
    expect(result.cancelled.map((entry) => entry.inboxId)).toEqual([1]);
    expect(result.remaining.map((entry) => entry.inboxId)).toEqual([2, 4]);
  });
});

describe("discardQueuedSlackThreadMessages", () => {
  it("removes only the stopped thread's queued messages", () => {
    const inbox = [
      { threadTs: "100.1", brokerInboxId: 7 },
      { threadTs: "200.1", brokerInboxId: 8 },
      { threadTs: "100.1" },
    ] as InboxMessage[];
    expect(discardQueuedSlackThreadMessages(inbox, "100.1")).toEqual({
      removed: 2,
      brokerInboxIds: [7],
    });
    expect(inbox.map((message) => message.threadTs)).toEqual(["200.1"]);
  });
});

describe("handleSlackStopRequest", () => {
  const deps = (overrides: Partial<SlackStopDeps> = {}): SlackStopDeps => ({
    isRunWorkingOnThread: () => true,
    isIdle: () => false,
    abort: vi.fn(),
    discardQueuedThreadMessages: () => 0,
    markThreadWorking: vi.fn(async () => undefined),
    requeueOtherThreadMessages: vi.fn(() => 0),
    holdUntilRunStarts: vi.fn(() => false),
    notify: vi.fn(),
    ...overrides,
  });

  it("aborts a run working on the stopped thread", () => {
    const d = deps();
    expect(handleSlackStopRequest({ threadTs: "100.1", channel: "D1" }, d)).toBe("aborted");
    expect(d.abort).toHaveBeenCalledTimes(1);
  });

  it("puts other threads' messages from the aborted run back in the inbox", () => {
    const d = deps({ requeueOtherThreadMessages: vi.fn(() => 1) });
    expect(handleSlackStopRequest({ threadTs: "100.1", channel: "D1" }, d)).toBe("aborted");
    expect(d.requeueOtherThreadMessages).toHaveBeenCalledWith("100.1");
    expect(d.notify).toHaveBeenCalledWith(expect.stringContaining("will run again"), "warning");
  });

  it("holds a Stop that lands after the thread's prompt was delivered but before its run starts", () => {
    const d = deps({ isIdle: () => true, holdUntilRunStarts: vi.fn(() => true) });
    expect(handleSlackStopRequest({ threadTs: "100.1", channel: "D1" }, d)).toBe(
      "held_until_run_starts",
    );
    expect(d.abort).not.toHaveBeenCalled();
  });

  it("leaves a run on another thread alone and cancels the stopped thread's queue", () => {
    const d = deps({ isRunWorkingOnThread: () => false, discardQueuedThreadMessages: () => 2 });
    expect(handleSlackStopRequest({ threadTs: "100.1", channel: "D1" }, d)).toBe(
      "cancelled_queued",
    );
    expect(d.abort).not.toHaveBeenCalled();
  });

  it("does nothing when the agent is idle", () => {
    const d = deps({ isIdle: () => true });
    expect(handleSlackStopRequest({ threadTs: "100.1", channel: "D1" }, d)).toBe("not_running");
    expect(d.abort).not.toHaveBeenCalled();
  });

  it("puts the session back to working when the run cannot be interrupted", () => {
    const d = deps({
      abort: () => {
        throw new Error("no abort");
      },
    });
    expect(handleSlackStopRequest({ threadTs: "100.1", channel: "D1" }, d)).toBe("still_running");
    expect(d.markThreadWorking).toHaveBeenCalledWith("D1", "100.1");
  });
});
