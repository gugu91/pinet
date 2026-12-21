import { setDiagnosticSink } from "@pinet/transport-core/diagnostics";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SLACK_THREAD_STATUS,
  setSlackThreadStatus,
  SlackThreadStatusManager,
  SLACK_THREAD_STATUS_REFRESH_MS,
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
  const statuses = (slack: ReturnType<typeof vi.fn<SlackCall>>) =>
    slack.mock.calls.map(([, , body]) => `${body?.thread_ts}:${body?.status}`);

  it("shows the agent's identity on the session when it begins, not when it ends", async () => {
    const slack = vi.fn(async () => ({}));
    const manager = new SlackThreadStatusManager({
      slack,
      getBotToken: () => "xoxb-test",
      formatError: String,
      getIdentity: () => ({ username: "Ember Ebony Horse", icon_emoji: ":racehorse:" }),
    });

    await manager.begin("C1", "1.1");
    await manager.clear("C1", "1.1");

    expect(slack.mock.calls).toEqual([
      [
        "agents.sessions.setStatus",
        "xoxb-test",
        {
          channel_id: "C1",
          thread_ts: "1.1",
          status: "processing",
          username: "Ember Ebony Horse",
          icon_emoji: ":racehorse:",
        },
      ],
      [
        "agents.sessions.setStatus",
        "xoxb-test",
        { channel_id: "C1", thread_ts: "1.1", status: "active" },
      ],
    ]);
  });

  it("marks every thread it set processing as ready on clearAll, once", async () => {
    const slack = vi.fn<SlackCall>(async () => ({}));
    const manager = new SlackThreadStatusManager({
      slack,
      getBotToken: () => "xoxb-test",
      formatError: String,
    });

    await manager.begin("C1", "1.1");
    await manager.begin("C2", "2.2");
    await manager.clearAll();
    await manager.clearAll();

    expect(statuses(slack)).toEqual([
      "1.1:processing",
      "2.2:processing",
      "1.1:active",
      "2.2:active",
    ]);
  });

  it("refreshes processing on progress only after the refresh interval", async () => {
    let now = 0;
    const slack = vi.fn<SlackCall>(async () => ({}));
    const manager = new SlackThreadStatusManager({
      slack,
      getBotToken: () => "xoxb-test",
      formatError: String,
      now: () => now,
    });

    await manager.begin("C1", "1.1");
    await manager.update("C1", "1.1", "Calling tool…");
    now = SLACK_THREAD_STATUS_REFRESH_MS;
    await manager.update("C1", "1.1", "Calling tool…");
    // An untracked thread (e.g. after a clear) is marked processing again right away.
    await manager.clear("C1", "1.1");
    await manager.update("C1", "1.1", "Calling tool…");

    expect(statuses(slack)).toEqual([
      "1.1:processing",
      "1.1:processing",
      "1.1:active",
      "1.1:processing",
    ]);
  });

  it("does not end sessions it forgot", async () => {
    const slack = vi.fn<SlackCall>(async () => ({}));
    const manager = new SlackThreadStatusManager({
      slack,
      getBotToken: () => "xoxb-test",
      formatError: String,
    });

    await manager.begin("C1", "1.1");
    manager.forget("C1", "1.1");
    await manager.clearAll();

    expect(statuses(slack)).toEqual(["1.1:processing"]);
  });

  it("surfaces Slack errors for explicit set calls", async () => {
    const manager = new SlackThreadStatusManager({
      slack: vi.fn(async () => {
        throw new Error("missing_scope");
      }),
      getBotToken: () => "xoxb-test",
      formatError: String,
    });

    await expect(manager.set("C1", "1.1", true)).rejects.toThrow("missing_scope");
    await expect(manager.set("C1", "1.1", false)).rejects.toThrow("missing_scope");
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
