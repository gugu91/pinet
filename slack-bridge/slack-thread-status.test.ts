import { setDiagnosticSink } from "@pinet/transport-core/diagnostics";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SLACK_THREAD_STATUS,
  setSlackThreadStatus,
  SlackThreadStatusManager,
} from "./slack-thread-status.js";
import type { SlackCall } from "./slack-access.js";

describe("setSlackThreadStatus", () => {
  it("marks the thread's agent session as processing", async () => {
    const slack = vi.fn(async () => ({}));

    await setSlackThreadStatus({
      slack,
      token: "xoxb-test",
      channelId: "C123",
      threadTs: "123.456",
      status: DEFAULT_SLACK_THREAD_STATUS,
    });

    expect(slack).toHaveBeenCalledWith("agents.sessions.setStatus", "xoxb-test", {
      channel_id: "C123",
      thread_ts: "123.456",
      status: "processing",
    });
  });

  it("marks the session active when cleared", async () => {
    const slack = vi.fn(async () => ({}));

    await setSlackThreadStatus({
      slack,
      token: "xoxb-test",
      channelId: "C123",
      threadTs: "123.456",
      status: "",
    });

    expect(slack).toHaveBeenCalledWith("agents.sessions.setStatus", "xoxb-test", {
      channel_id: "C123",
      thread_ts: "123.456",
      status: "active",
    });
  });
});

describe("setSlackThreadStatus for code channels (#1102)", () => {
  it("maps the channel session to processing and active without thread_ts", async () => {
    const slack = vi.fn(async () => ({}));

    for (const status of [DEFAULT_SLACK_THREAD_STATUS, ""]) {
      await setSlackThreadStatus({
        slack,
        token: "xoxb-test",
        channelId: "C_CODE",
        threadTs: "C_CODE",
        status,
      });
    }

    expect(slack.mock.calls).toEqual([
      ["agents.sessions.setStatus", "xoxb-test", { channel_id: "C_CODE", status: "processing" }],
      ["agents.sessions.setStatus", "xoxb-test", { channel_id: "C_CODE", status: "active" }],
    ]);
  });
});

describe("SlackThreadStatusManager", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("heartbeats latest status without overlapping refreshes", async () => {
    let resolveSecondCall: (() => void) | undefined;
    const slack: SlackCall = vi
      .fn()
      .mockResolvedValueOnce({})
      .mockImplementationOnce(
        () =>
          new Promise<Record<string, unknown>>((resolve) => {
            resolveSecondCall = () => resolve({});
          }),
      )
      .mockResolvedValue({});
    const manager = new SlackThreadStatusManager({
      slack,
      getBotToken: () => "xoxb-test",
      formatError: (error) => (error instanceof Error ? error.message : String(error)),
      heartbeatMs: 90_000,
    });

    await manager.begin("C123", "123.456", "Reading context…");
    await vi.advanceTimersByTimeAsync(90_000);
    await vi.advanceTimersByTimeAsync(90_000);

    expect(slack).toHaveBeenCalledTimes(2);
    expect(slack).toHaveBeenLastCalledWith("agents.sessions.setStatus", "xoxb-test", {
      channel_id: "C123",
      thread_ts: "123.456",
      status: "processing",
    });

    resolveSecondCall?.();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(slack).toHaveBeenCalledTimes(3);
  });

  it("does not resend processing when only the label changes", async () => {
    const slack = vi.fn<SlackCall>(async () => ({}));
    const manager = new SlackThreadStatusManager({
      slack,
      getBotToken: () => "xoxb-test",
      formatError: String,
    });

    await manager.begin("C123", "123.456");
    await manager.update("C123", "123.456", "Calling tool…");
    await manager.clear("C123", "123.456");

    expect(slack.mock.calls.map(([, , body]) => body?.status)).toEqual(["processing", "active"]);
  });

  it("logs status failures instead of throwing", async () => {
    const sink = vi.fn();
    setDiagnosticSink(sink);
    const manager = new SlackThreadStatusManager({
      slack: vi.fn(async () => {
        throw new Error("rate_limited");
      }),
      getBotToken: () => "xoxb-test",
      formatError: (error) => (error instanceof Error ? error.message : String(error)),
    });

    try {
      await expect(manager.begin("C123", "123.456")).resolves.toBeUndefined();
    } finally {
      setDiagnosticSink(null);
    }
    expect(sink).toHaveBeenCalledWith(
      "error",
      "[slack-bridge] Slack thread status update failed: rate_limited",
    );
  });
});
