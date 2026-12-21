import { describe, expect, it, vi } from "vitest";
import {
  agentSessionStoppedThreadKey,
  isAdoptableCodeChannel,
  parseCodeChannelCanvas,
  resolveCodeChannelAdoption,
  buildCodeChannelRequest,
  parseAgentSessionStopped,
  parseCodeChannelInfo,
  resolveSlackReplyThreadTs,
} from "./slack-code-channels.js";

describe("resolveSlackReplyThreadTs", () => {
  it("drops thread_ts for a code channel key and keeps real threads", () => {
    expect(resolveSlackReplyThreadTs("C123", "C123")).toBeUndefined();
    expect(resolveSlackReplyThreadTs("C123", "1712345678.000100")).toBe("1712345678.000100");
    expect(resolveSlackReplyThreadTs("C123", undefined)).toBeUndefined();
  });
});

describe("buildCodeChannelRequest", () => {
  it("creates from an origin message with an idempotency key", () => {
    expect(
      buildCodeChannelRequest({
        op: "create",
        origin_channel: "C1",
        origin_ts: "1.2",
        session_id: "ses_1",
      }),
    ).toEqual({
      method: "agents.conversations.create",
      body: { session_id: "ses_1", origin_channel_id: "C1", origin_message_ts: "1.2" },
    });
  });

  it("requires a name without an origin, and both origin fields together", () => {
    expect(() => buildCodeChannelRequest({ op: "create" })).toThrow(/name/);
    expect(() => buildCodeChannelRequest({ op: "create", origin_ts: "1.2" })).toThrow(/together/);
    expect(buildCodeChannelRequest({ op: "create", name: "Fix it", is_private: true })).toEqual({
      method: "agents.conversations.create",
      body: { name: "Fix it", is_private: true },
    });
  });

  it("enforces Slack's name and session_id limits", () => {
    expect(() => buildCodeChannelRequest({ op: "create", name: "x".repeat(201) })).toThrow(/200/);
    expect(() =>
      buildCodeChannelRequest({ op: "create", name: "ok", session_id: "s".repeat(65) }),
    ).toThrow(/64/);
  });

  it("sets session status on the whole channel without thread_ts", () => {
    expect(buildCodeChannelRequest({ op: "status", channel: "C1", status: "suspended" })).toEqual({
      method: "agents.sessions.setStatus",
      body: { channel_id: "C1", status: "suspended" },
    });
    expect(() => buildCodeChannelRequest({ op: "status", channel: "C1" })).toThrow(/status/);
    expect(() => buildCodeChannelRequest({ op: "status", status: "active" })).toThrow(/channel/);
  });

  it("sets context bar items and PR status, capped at five items", () => {
    const items = [{ key: "repo", label: "gugu91/pinet", icon: "folder" }];
    expect(
      buildCodeChannelRequest({ op: "context", channel: "C1", items, pr_status: "draft" }),
    ).toEqual({
      method: "agents.conversations.setProperties",
      body: { channel_id: "C1", code_channel: { context_bar_items: items, pr_status: "draft" } },
    });
    const tooMany = Array.from({ length: 6 }, (_, index) => ({ key: `k${index}`, label: "l" }));
    expect(() => buildCodeChannelRequest({ op: "context", channel: "C1", items: tooMany })).toThrow(
      /at most 5/,
    );
    expect(() => buildCodeChannelRequest({ op: "context", channel: "C1" })).toThrow(/items/);
  });

  it("passes view fields through and validates the view type", () => {
    expect(
      buildCodeChannelRequest({
        op: "view",
        channel: "C1",
        view: { type: "pull_request", view_key: "o/r#1", pr_url: "https://github.com/o/r/pull/1" },
      }),
    ).toEqual({
      method: "agents.conversations.setView",
      body: {
        type: "pull_request",
        view_key: "o/r#1",
        pr_url: "https://github.com/o/r/pull/1",
        channel_id: "C1",
      },
    });
    expect(() =>
      buildCodeChannelRequest({ op: "view", channel: "C1", view: { type: "video" } }),
    ).toThrow(/view.type/);
  });

  it("removes a view by exactly one of view_key or view_id", () => {
    expect(buildCodeChannelRequest({ op: "remove_view", channel: "C1", view_id: "code" })).toEqual({
      method: "agents.conversations.removeView",
      body: { channel_id: "C1", view_id: "code" },
    });
    expect(() => buildCodeChannelRequest({ op: "remove_view", channel: "C1" })).toThrow(
      /exactly one/,
    );
    expect(() =>
      buildCodeChannelRequest({ op: "remove_view", channel: "C1", view_id: "a", view_key: "b" }),
    ).toThrow(/exactly one/);
  });

  it("archives with an optional summary message", () => {
    expect(buildCodeChannelRequest({ op: "archive", channel: "C1", summary_ts: "9.9" })).toEqual({
      method: "agents.conversations.archive",
      body: { channel_id: "C1", summary_message_ts: "9.9" },
    });
  });
});

describe("parseCodeChannelInfo", () => {
  it("reads the code channel marker, session and views from conversations.info", () => {
    expect(
      parseCodeChannelInfo({
        channel: {
          id: "C1",
          name: "fix-it",
          properties: {
            record_channel: { record_type: "agent_channel" },
            code_channel: {
              context_bar_items: [{ key: "repo", label: "o/r", icon: "folder" }],
              agent_session_views: [{ view_id: "code", type: "diff" }],
              pr_status: "draft",
            },
            agent_session: {
              status: "active",
              title: "Fix it",
              encoded_agent_bot_user_ids: ["U_BOT"],
            },
          },
        },
      }),
    ).toEqual({
      channelId: "C1",
      name: "fix-it",
      isCodeChannel: true,
      isArchived: false,
      sessionStatus: "active",
      title: "Fix it",
      contextBarItems: [{ key: "repo", label: "o/r", icon: "folder" }],
      views: [{ viewId: "code", type: "diff" }],
      prStatus: "draft",
      agentBotUserIds: ["U_BOT"],
    });
  });

  it("reports ordinary channels as not code channels", () => {
    expect(parseCodeChannelInfo({ channel: { id: "C2", name: "general" } }).isCodeChannel).toBe(
      false,
    );
  });
});

describe("parseAgentSessionStopped", () => {
  it("targets the thread when thread_ts is present and the channel otherwise", () => {
    const threaded = parseAgentSessionStopped({
      channel: "C1",
      thread_ts: "1.2",
      user: "U1",
      event_ts: "3.4",
    });
    expect(threaded).toEqual({ channel: "C1", threadTs: "1.2", userId: "U1", eventTs: "3.4" });
    expect(agentSessionStoppedThreadKey(threaded!)).toBe("1.2");

    const channelWide = parseAgentSessionStopped({ channel: "C1", user: "U1", event_ts: "3.4" });
    expect(agentSessionStoppedThreadKey(channelWide!)).toBe("C1");
  });

  it("rejects events missing channel, user or event_ts", () => {
    expect(parseAgentSessionStopped({ user: "U1", event_ts: "1" })).toBeNull();
    expect(parseAgentSessionStopped({ channel: "C1", event_ts: "1" })).toBeNull();
    expect(parseAgentSessionStopped({ channel: "C1", user: "U1" })).toBeNull();
  });
});

describe("code channel adoption", () => {
  const codeChannel = (agents: string[], archived = false) => ({
    channel: {
      id: "C1",
      is_archived: archived,
      properties: {
        record_channel: { record_type: "agent_channel" },
        agent_session: { encoded_agent_bot_user_ids: agents },
      },
    },
  });

  it("adopts open code channels where this bot is a session agent", () => {
    expect(isAdoptableCodeChannel(parseCodeChannelInfo(codeChannel(["U_BOT"])), "U_BOT")).toBe(
      true,
    );
    expect(isAdoptableCodeChannel(parseCodeChannelInfo(codeChannel(["U_OTHER"])), "U_BOT")).toBe(
      false,
    );
    expect(
      isAdoptableCodeChannel(parseCodeChannelInfo(codeChannel(["U_BOT"], true)), "U_BOT"),
    ).toBe(false);
    expect(isAdoptableCodeChannel(parseCodeChannelInfo({ channel: { id: "C2" } }), "U_BOT")).toBe(
      false,
    );
  });

  it("caches lookups and does not cache failures", async () => {
    const cache = new Map<string, boolean>();
    const lookup = vi.fn(async () => codeChannel(["U_BOT"]));
    const input = { channel: "C1", botUserId: "U_BOT", cache, lookup };
    expect(await resolveCodeChannelAdoption(input)).toBe(true);
    expect(await resolveCodeChannelAdoption(input)).toBe(true);
    expect(lookup).toHaveBeenCalledTimes(1);

    const failing = vi.fn(async () => {
      throw new Error("Slack conversations.info: channel_not_found");
    });
    expect(await resolveCodeChannelAdoption({ ...input, channel: "C9", lookup: failing })).toBe(
      false,
    );
    expect(cache.has("C9")).toBe(false);

    // A code channel Pinet is not a session agent of yet is re-checked, not cached.
    const notYet = vi.fn(async () => codeChannel(["U_OTHER"]));
    expect(await resolveCodeChannelAdoption({ ...input, channel: "C8", lookup: notYet })).toBe(
      false,
    );
    expect(cache.has("C8")).toBe(false);
    const plain = vi.fn(async () => ({ channel: { id: "C7" } }));
    expect(await resolveCodeChannelAdoption({ ...input, channel: "C7", lookup: plain })).toBe(
      false,
    );
    expect(cache.get("C7")).toBe(false);
  });
});

describe("code channel canvases", () => {
  it("reads and writes the attached canvas by channel and canvas_id", () => {
    expect(buildCodeChannelRequest({ op: "canvas_read", channel: "C1", canvas_id: "F1" })).toEqual({
      method: "agents.conversations.getCanvas",
      body: { channel: "C1", canvas_id: "F1" },
    });
    expect(
      buildCodeChannelRequest({
        op: "canvas_write",
        channel: "C1",
        canvas_id: "F1",
        content: "# P",
      }),
    ).toEqual({
      method: "agents.conversations.setCanvasContent",
      body: { channel: "C1", canvas_id: "F1", content: "# P" },
    });
    expect(() => buildCodeChannelRequest({ op: "canvas_read", channel: "C1" })).toThrow(
      /canvas_id/,
    );
    expect(() =>
      buildCodeChannelRequest({ op: "canvas_write", channel: "C1", canvas_id: "F1" }),
    ).toThrow(/content/);
  });

  it("parses canvas content and comment threads", () => {
    expect(
      parseCodeChannelCanvas({
        canvas_id: "F1",
        title: "Plan",
        content: "# Plan",
        comments: [
          { id: "An1", user_id: "U1", text: "Later?", quoted_text: "1. Step", replies: [{}] },
        ],
      }),
    ).toEqual({
      canvasId: "F1",
      title: "Plan",
      content: "# Plan",
      comments: [
        {
          id: "An1",
          userId: "U1",
          text: "Later?",
          quotedText: "1. Step",
          isResolved: false,
          replyCount: 1,
        },
      ],
    });
  });
});
