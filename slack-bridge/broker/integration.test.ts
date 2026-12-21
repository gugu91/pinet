import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BrokerDB } from "./schema.js";
import { BrokerSocketServer } from "./socket-server.js";
import { BrokerClient } from "./client.js";
import { runBrokerMaintenancePass } from "./maintenance.js";
import { MessageRouter } from "./router.js";
import type { OutboundMessage } from "./types.js";

// ─── Helpers ─────────────────────────────────────────────

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "broker-integ-"));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

async function waitFor(fn: () => boolean, timeoutMs = 2000, intervalMs = 10): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fn()) {
    if (Date.now() > deadline) {
      throw new Error("waitFor timed out");
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

// ─── Integration: client ↔ server ↔ DB ──────────────────

describe("broker integration — client ↔ server ↔ DB", () => {
  let dir: string;
  let db: BrokerDB;
  let server: BrokerSocketServer;
  let client: BrokerClient;

  beforeEach(async () => {
    dir = tmpDir();
    db = new BrokerDB(path.join(dir, "test.db"));
    db.initialize();
    db.setAllowedUsers(null);

    server = new BrokerSocketServer(db, { type: "tcp", host: "127.0.0.1", port: 0 });
    await server.start();

    const info = server.getConnectInfo();
    if (info.type !== "tcp") throw new Error("Expected TCP connect info");

    client = new BrokerClient({ host: info.host, port: info.port });
    await client.connect();
  });

  afterEach(async () => {
    client.close();
    await server.stop();
    db.close();
    cleanup(dir);
  });

  it("persists lane metadata through follower RPC", async () => {
    const reg = await client.register("pm-agent", "🧭");

    const lane = await client.upsertLane({
      laneId: "issue-688",
      name: "Issue #688 PM lane",
      issueNumber: 688,
      ownerAgentId: reg.agentId,
      pmMode: true,
      state: "active",
      summary: "Maintainer-consented PM coordination.",
    });
    const participant = await client.setLaneParticipant({
      laneId: lane.laneId,
      agentId: reg.agentId,
      role: "pm",
      status: "coordinating",
    });

    expect(participant.agentId).toBe(reg.agentId);
    expect(participant.role).toBe("pm");
    await expect(client.listLanes({ ownerAgentId: reg.agentId })).resolves.toEqual([
      expect.objectContaining({
        laneId: "issue-688",
        ownerAgentId: reg.agentId,
        pmMode: true,
        participants: [expect.objectContaining({ agentId: reg.agentId, role: "pm" })],
      }),
    ]);
  });

  it("rejects invalid lane metadata values through follower RPC", async () => {
    await client.register("pm-agent", "🧭");

    await expect(
      client.upsertLane({ laneId: "issue-invalid", state: "bogus" as never }),
    ).rejects.toThrow("Invalid Pinet lane state");
    await client.upsertLane({ laneId: "issue-invalid" });
    await expect(
      client.setLaneParticipant({
        laneId: "issue-invalid",
        agentId: "pm-agent",
        role: "helper" as never,
      }),
    ).rejects.toThrow("Invalid Pinet lane role");
  });

  it("filters one lane through follower RPC without changing list filters", async () => {
    await client.register("lane-reader", "🧭");
    await client.upsertLane({ laneId: "wanted", state: "done" });
    await client.upsertLane({ laneId: "other", state: "active" });
    expect(await client.listLanes({ laneId: "wanted", includeDone: true })).toEqual([
      expect.objectContaining({ laneId: "wanted" }),
    ]);
    expect(await client.listLanes({ laneId: "missing", includeDone: true })).toEqual([]);
    expect(await client.listLanes({ laneId: "wanted" })).toEqual([]);
    expect(await client.listLanes({ laneId: "wanted", state: "active" })).toEqual([]);
  });

  it("keeps a reply to a scheduled wake-up in the owner's thread without delivering it", async () => {
    const owner = await client.register("woken-worker", "W");
    db.registerAgent("other", "Other", "O", 2);
    db.scheduleWakeup(owner.agentId, "check the build", "2026-01-01T00:00:00Z");
    const { threadId } = db.deliverDueScheduledWakeups()[0].message;
    expect(db.readInbox(owner.agentId).messages).toHaveLength(1);

    await client.sendMessage({ threadId, body: "build is green" });

    expect(db.getMessagesForThread(threadId).map(({ sender, body }) => [sender, body])).toEqual([
      ["scheduler", "check the build"],
      [owner.agentId, "build is green"],
    ]);
    expect(db.readInbox(owner.agentId).messages).toEqual([]);
    expect(db.readInbox("other").messages).toEqual([]);
    db.createThread("wakeup:other", "agent", "", "other");
    await expect(
      client.sendMessage({ threadId: "wakeup:other", body: "not mine" }),
    ).rejects.toThrow("belongs to another agent");
  });

  it("continues an A2A thread by inferred recipient without leaking to other parties", async () => {
    const sender = await client.register("replying-worker", "R");
    db.registerAgent("peer", "Peer", "P", 2);
    db.registerAgent("outsider", "Outsider", "O", 3);
    const threadId = `a2a:peer:${sender.agentId}`;
    db.createThread(threadId, "agent", "", "peer");
    await client.sendAgentMessage("", "inferred reply", { threadId });
    await client.sendAgentMessage("peer", "explicit reply", { threadId });
    expect(
      db.readInbox("peer").messages.map(({ message }) => [message.threadId, message.body]),
    ).toEqual([
      [threadId, "inferred reply"],
      [threadId, "explicit reply"],
    ]);
    await expect(client.sendAgentMessage("outsider", "wrong target", { threadId })).rejects.toThrow(
      "other party",
    );
    db.createThread("a2a:peer:outsider", "agent", "", "peer");
    await expect(
      client.sendAgentMessage("", "not a member", { threadId: "a2a:peer:outsider" }),
    ).rejects.toThrow("involving the sender");
    await expect(
      client.sendAgentMessage("", "missing thread", { threadId: `a2a:${sender.agentId}:outsider` }),
    ).rejects.toThrow("existing A2A thread");
    expect(db.readInbox("outsider").messages).toEqual([]);
  });

  it("scopes port lease follower RPCs to the registered agent", async () => {
    const reg1 = await client.register("lease-owner", "🔌");

    const info = server.getConnectInfo();
    if (info.type !== "tcp") throw new Error("Expected TCP");
    const client2 = new BrokerClient({ host: info.host, port: info.port });
    await client2.connect();
    const reg2 = await client2.register("lease-neighbor", "🧯");

    try {
      const lease = await client.acquirePortLease({
        purpose: "preview",
        ttlMs: 600_000,
        port: 52030,
        ownerAgentId: "spoofed-owner",
      });

      expect(lease.ownerAgentId).toBe(reg1.agentId);
      await expect(client2.listPortLeases({ includeInactive: true })).resolves.toEqual([]);
      await expect(client2.listPortLeases({ ownerAgentId: reg1.agentId })).resolves.toEqual([]);
      await expect(client2.getPortLease(lease.id)).resolves.toBeNull();
      await expect(
        client2.renewPortLease({
          leaseId: lease.id,
          ttlMs: 600_000,
          ownerAgentId: reg1.agentId,
        }),
      ).rejects.toThrow(/No active port lease/);
      await expect(
        client2.releasePortLease({ leaseId: lease.id, ownerAgentId: reg1.agentId }),
      ).rejects.toThrow(/No active port lease/);

      await (
        client2 as unknown as {
          request: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
        }
      ).request("portLease.expire", { nowIso: new Date(Date.now() + 86_400_000).toISOString() });
      expect(db.getPortLease(lease.id)?.status).toBe("active");

      const renewed = await client.renewPortLease({ leaseId: lease.id, ttlMs: 600_000 });
      expect(renewed.ownerAgentId).toBe(reg1.agentId);
      expect(reg2.agentId).not.toBe(reg1.agentId);
      await expect(client.releasePortLease({ leaseId: lease.id })).resolves.toMatchObject({
        status: "released",
        ownerAgentId: reg1.agentId,
      });
    } finally {
      client2.close();
    }
  });

  it("register → send → pollInbox → ack (full path)", async () => {
    // Register two agents
    const reg1 = await client.register("sender-agent", "📤");
    expect(reg1.agentId).toBeDefined();

    const info = server.getConnectInfo();
    if (info.type !== "tcp") throw new Error("Expected TCP");
    const client2 = new BrokerClient({ host: info.host, port: info.port });
    await client2.connect();
    const reg2 = await client2.register("receiver-agent", "📥");
    expect(reg2.agentId).toBeDefined();

    // Send a message
    await client.send("thread-1", "Hello from integration test");

    // Verify message stored in DB
    const thread = db.getThread("thread-1");
    expect(thread).not.toBeNull();
    expect(thread!.threadId).toBe("thread-1");

    // Poll inbox of receiver
    const inbox = await client2.pollInbox();
    expect(inbox.length).toBe(1);
    expect(inbox[0].message.body).toBe("Hello from integration test");
    expect(inbox[0].message.threadId).toBe("thread-1");
    expect(inbox[0].inboxId).toBeGreaterThan(0);

    // Ack the message
    await client2.ackMessages([inbox[0].inboxId]);

    // Poll again — should be empty
    const inbox2 = await client2.pollInbox();
    expect(inbox2.length).toBe(0);

    client2.close();
  });

  it("inbox.read returns unread context and marks it read independently from delivery ack", async () => {
    const reg1 = await client.register("sender-agent", "📤");
    expect(reg1.agentId).toBeDefined();

    const info = server.getConnectInfo();
    if (info.type !== "tcp") throw new Error("Expected TCP");
    const client2 = new BrokerClient({ host: info.host, port: info.port });
    await client2.connect();
    await client2.register("receiver-agent", "📥");

    await client.send("thread-read", "First unread message");
    await client.send("thread-read", "Second unread message");

    const read = await client2.readInbox({ threadId: "thread-read", limit: 10 });
    expect(read.unreadCountBefore).toBe(2);
    expect(read.messages.map((item) => item.message.body)).toEqual([
      "First unread message",
      "Second unread message",
    ]);
    expect(read.markedReadIds).toHaveLength(2);
    expect(read.unreadCountAfter).toBe(0);

    const unreadAgain = await client2.readInbox({ threadId: "thread-read" });
    expect(unreadAgain.messages).toEqual([]);
    expect(unreadAgain.unreadCountBefore).toBe(0);

    const stillUndelivered = await client2.pollInbox();
    expect(stillUndelivered).toHaveLength(2);
    await client2.ackMessages(stillUndelivered.map((item) => item.inboxId));
    expect(await client2.pollInbox()).toEqual([]);

    client2.close();
  });

  it("inbox.read still returns unread context after delivery ack", async () => {
    const reg1 = await client.register("sender-agent", "📤");
    expect(reg1.agentId).toBeDefined();

    const info = server.getConnectInfo();
    if (info.type !== "tcp") throw new Error("Expected TCP");
    const client2 = new BrokerClient({ host: info.host, port: info.port });
    await client2.connect();
    await client2.register("receiver-agent", "📥");

    await client.send("thread-ack-read", "Unread until read");

    const pending = await client2.pollInbox();
    expect(pending).toHaveLength(1);
    await client2.ackMessages([pending[0].inboxId]);
    expect(await client2.pollInbox()).toEqual([]);

    const unread = await client2.readInbox({ threadId: "thread-ack-read", unreadOnly: true });
    expect(unread.unreadCountBefore).toBe(1);
    expect(unread.messages.map((item) => item.message.body)).toEqual(["Unread until read"]);
    expect(unread.markedReadIds).toHaveLength(1);
    expect(unread.unreadCountAfter).toBe(0);

    const unreadAgain = await client2.readInbox({ threadId: "thread-ack-read", unreadOnly: true });
    expect(unreadAgain.messages).toEqual([]);
    expect(unreadAgain.unreadCountBefore).toBe(0);

    client2.close();
  });

  it("inbox.read denies cross-agent thread reads while preserving broker self-read visibility", async () => {
    const brokerReg = await client.register("broker-agent", "🐊");

    const info = server.getConnectInfo();
    if (info.type !== "tcp") throw new Error("Expected TCP");
    const workerA = new BrokerClient({ host: info.host, port: info.port });
    const workerB = new BrokerClient({ host: info.host, port: info.port });
    await workerA.connect();
    await workerB.connect();

    try {
      const workerAReg = await workerA.register("worker-a", "🅰️");
      const workerBReg = await workerB.register("worker-b", "🅱️");

      await client.sendAgentMessage(workerBReg.agentId, "private task for worker B");
      const workerBThread = `a2a:${brokerReg.agentId}:${workerBReg.agentId}`;

      const crossRead = await workerA.readInbox({
        threadId: workerBThread,
        unreadOnly: false,
        markRead: true,
      });
      expect(crossRead.messages).toEqual([]);
      expect(crossRead.markedReadIds).toEqual([]);
      expect(crossRead.unreadCountBefore).toBe(0);
      expect(crossRead.unreadCountAfter).toBe(0);

      const workerBOwnRead = await workerB.readInbox({ threadId: workerBThread, markRead: false });
      expect(workerBOwnRead.messages.map((item) => item.message.body)).toEqual([
        "private task for worker B",
      ]);
      expect(workerBOwnRead.unreadCountBefore).toBe(1);
      expect(workerBOwnRead.unreadCountAfter).toBe(1);

      await workerA.sendAgentMessage(brokerReg.agentId, "status for broker only");
      const brokerThread = `a2a:${workerAReg.agentId}:${brokerReg.agentId}`;

      const workerBProbe = await workerB.readInbox({
        threadId: brokerThread,
        unreadOnly: false,
        markRead: true,
      });
      expect(workerBProbe.messages).toEqual([]);
      expect(workerBProbe.markedReadIds).toEqual([]);

      const brokerRead = await client.readInbox({ threadId: brokerThread, markRead: false });
      expect(brokerRead.messages.map((item) => item.message.body)).toEqual([
        "status for broker only",
      ]);
    } finally {
      workerA.close();
      workerB.close();
    }
  });

  it("sender does not receive own messages", async () => {
    await client.register("solo-agent", "🤖");
    await client.send("thread-solo", "Talking to myself");

    const inbox = await client.pollInbox();
    expect(inbox.length).toBe(0);
  });

  it("threads.list returns threads owned by agent", async () => {
    await client.register("thread-owner", "🏠");

    await client.send("t-alpha", "First message");
    await client.send("t-beta", "Second message");

    const threads = await client.listThreads();
    expect(threads.length).toBe(2);
    const ids = threads.map((t) => t.threadId).sort();
    expect(ids).toEqual(["t-alpha", "t-beta"]);
  });

  it("register stores the follower's actual PID, not the broker's", async () => {
    const reg = await client.register("pid-agent", "🔢");

    const agents = db.getAgents();
    const agent = agents.find((a) => a.id === reg.agentId);
    expect(agent).toBeDefined();
    // Client and server run in the same process during tests, so PIDs match.
    // The key assertion: the stored PID equals process.pid (what the client sent),
    // not some hardcoded or different value.
    expect(agent!.pid).toBe(process.pid);
  });

  it("lets the broker assign a unique name when the caller leaves the request blank", async () => {
    server.setAgentRegistrationResolver(({ metadata }) => ({
      name: "Shared Horizon",
      emoji: "🧭",
      metadata,
    }));

    const first = await client.register("", "", undefined, "host:session:/tmp/blank-1");
    expect(first.name).toBe("Shared Horizon");
    expect(first.emoji).toBe("🧭");

    const info = server.getConnectInfo();
    if (info.type !== "tcp") throw new Error("Expected TCP");
    const client2 = new BrokerClient({ host: info.host, port: info.port });
    await client2.connect();

    const second = await client2.register("", "", undefined, "host:session:/tmp/blank-2");
    expect(second.name).toBe("Shared Horizon 2");
    expect(second.emoji).toBe("🧭");

    client2.close();
  });

  it("rejects duplicate explicitly requested agent names with a clear retry path", async () => {
    server.setAgentRegistrationResolver(({ metadata }) => ({
      name: "broker-default",
      emoji: "🧭",
      metadata,
    }));

    const first = await client.register(
      "Reserved Crane",
      "🦩",
      undefined,
      "host:session:/tmp/name-1",
    );
    expect(first.name).toBe("Reserved Crane");
    expect(first.emoji).toBe("🦩");

    const info = server.getConnectInfo();
    if (info.type !== "tcp") throw new Error("Expected TCP");
    const client2 = new BrokerClient({ host: info.host, port: info.port });
    await client2.connect();

    let conflictError: unknown;
    try {
      await client2.register("Reserved Crane", "🪿", undefined, "host:session:/tmp/name-2");
    } catch (error) {
      conflictError = error;
    }

    expect(conflictError).toBeInstanceOf(Error);
    const rpcConflictError = conflictError as Error & { data?: unknown };
    expect(rpcConflictError.message).toBe(
      'Agent name "Reserved Crane" is already reserved. Retry with a different name or leave the name empty so the broker can assign one.',
    );
    expect(rpcConflictError.data).toEqual(
      expect.objectContaining({
        code: "AGENT_NAME_CONFLICT",
        requestedName: "Reserved Crane",
        retryable: true,
      }),
    );
    expect(rpcConflictError.data as Record<string, unknown>).not.toHaveProperty("ownerAgentId");
    expect(rpcConflictError.data as Record<string, unknown>).not.toHaveProperty("ownerStableId");

    client2.close();
  });

  it("agents.list returns connected agents with outbound counts without exposing raw stableIds", async () => {
    await client.register("agent-alpha", "🅰️", undefined, "host:session:/tmp/alpha");

    const info = server.getConnectInfo();
    if (info.type !== "tcp") throw new Error("Expected TCP");
    const client2 = new BrokerClient({ host: info.host, port: info.port });
    await client2.connect();
    await client2.register("agent-beta", "🅱️", undefined, "host:session:/tmp/beta");

    const messageId = await client.sendAgentMessage("agent-beta", "handover ready");
    expect(messageId).toBeGreaterThan(0);

    const agents = await client.listAgents();
    expect(agents.length).toBe(2);
    const names = agents.map((a) => a.name).sort();
    expect(names).toEqual(["agent-alpha", "agent-beta"]);
    expect(agents.every((agent) => !("stableId" in agent))).toBe(true);
    expect(agents.find((agent) => agent.name === "agent-alpha")?.session?.ref).toMatch(/^session:/);
    expect(JSON.stringify(agents)).not.toContain("/tmp/alpha");
    expect(agents.find((agent) => agent.name === "agent-alpha")?.outboundCount).toBe(1);
    expect(agents.find((agent) => agent.name === "agent-alpha")?.pendingInboxCount).toBe(0);
    expect(agents.find((agent) => agent.name === "agent-beta")?.outboundCount).toBe(0);
    expect(agents.find((agent) => agent.name === "agent-beta")?.pendingInboxCount).toBe(1);

    client2.close();
  });

  it("searches live and historical worker sessions by display name and thread", async () => {
    const stableId = "test-host:session:/Users/alice/.pi/agent/sessions/frozen-hazel-whale.jsonl";
    const brokerReg = await client.register("session-broker", "🛰️", { role: "broker" });
    const info = server.getConnectInfo();
    if (info.type !== "tcp") throw new Error("Expected TCP");
    const worker = new BrokerClient({ host: info.host, port: info.port });
    await worker.connect();
    const reg = await worker.register(
      "Frozen Hazel Whale",
      "🐋",
      {
        repo: "extensions",
        repoRoot: "/Users/alice/projects/extensions",
        cwd: "/Users/alice/projects/extensions/.worktrees/frozen",
        branch: "candidate-review",
        tmuxSession: "pinet-frozen-hazel-whale",
        brokerManaged: true,
        launchSource: "broker-tmux",
      },
      stableId,
    );
    expect(reg.metadata).toMatchObject({
      runtimeKind: "tmux",
      runtimeLocator: "pinet-frozen-hazel-whale",
      tmuxSession: "pinet-frozen-hazel-whale",
    });
    const threadId = `a2a:${brokerReg.agentId}:${reg.agentId}`;
    await worker.claimThread(threadId);

    let byName = await client.searchAgentSessions({ agentName: "Frozen Hazel Whale" });
    expect(byName).toHaveLength(1);
    expect(byName[0]).toMatchObject({
      agentId: reg.agentId,
      agentName: "Frozen Hazel Whale",
      stableId,
      repo: "extensions",
      branch: "candidate-review",
      runtimeKind: "tmux",
      runtimeLocator: "pinet-frozen-hazel-whale",
      tmuxSession: "pinet-frozen-hazel-whale",
      brokerManaged: true,
    });
    expect(byName[0].relatedThreadIds).toContain(threadId);
    expect(
      await client.searchAgentSessions({ runtimeLocator: "pinet-frozen-hazel-whale" }),
    ).toHaveLength(1);

    worker.close();
    await waitFor(() => Boolean(db.getAgentById(reg.agentId)?.disconnectedAt), 1000);

    const unregisteredInspector = new BrokerClient({ host: info.host, port: info.port });
    await unregisteredInspector.connect();
    await expect(
      unregisteredInspector.searchAgentSessions({ agentName: "Frozen Hazel Whale" }),
    ).rejects.toThrow("Not registered");
    unregisteredInspector.close();

    const workerInspector = new BrokerClient({ host: info.host, port: info.port });
    await workerInspector.connect();
    await workerInspector.register("worker-inspector", "👀", { role: "worker" });
    await expect(
      workerInspector.searchAgentSessions({ agentName: "Frozen Hazel Whale" }),
    ).rejects.toThrow("agent.sessions.search requires a broker agent");
    workerInspector.close();

    const inspector = new BrokerClient({ host: info.host, port: info.port });
    await inspector.connect();
    await inspector.register("session-inspector", "🔎", { role: "broker" });

    byName = await inspector.searchAgentSessions({ agentName: "Frozen Hazel Whale" });
    expect(byName).toHaveLength(1);
    expect(byName[0].disconnectedAt).toBeTruthy();
    expect(byName[0].stableId).toBe(stableId);

    const byThread = await inspector.searchAgentSessions({ threadId });
    expect(byThread.map((session) => session.agentId)).toContain(reg.agentId);

    inspector.close();
  });

  it("invokes status change callbacks when a client explicitly marks itself free", async () => {
    const changes: Array<{ agentId: string; status: "working" | "idle" }> = [];
    server.onAgentStatusChange((agentId, status) => {
      changes.push({ agentId, status });
    });

    const reg = await client.register("free-agent", "🆓");

    await client.updateStatus("working");
    await client.updateStatus("idle");

    expect(changes).toEqual([
      { agentId: reg.agentId, status: "working" },
      { agentId: reg.agentId, status: "idle" },
    ]);
    expect(db.getAgentById(reg.agentId)?.status).toBe("idle");
  });

  it("schedule.create persists a wake-up and delivers it once due", async () => {
    const reg = await client.register("worker-agent", "⏰");

    const wakeup = await client.scheduleWakeup(
      "2026-04-02T14:05:00.000Z",
      "Check whether PR #62 merged",
    );

    expect(wakeup.id).toBeGreaterThan(0);
    expect(db.listScheduledWakeups(reg.agentId)).toHaveLength(1);

    const earlyDeliveries = db.deliverDueScheduledWakeups("2026-04-02T14:04:59.000Z");
    expect(earlyDeliveries).toHaveLength(0);

    const deliveries = db.deliverDueScheduledWakeups("2026-04-02T14:05:00.000Z");
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0].wakeup.id).toBe(wakeup.id);
    expect(deliveries[0].message.body).toBe("Check whether PR #62 merged");

    const inbox = await client.pollInbox();
    expect(inbox).toHaveLength(1);
    expect(inbox[0].message.body).toBe("Check whether PR #62 merged");
    expect((inbox[0].message.metadata as Record<string, unknown>).scheduledWakeup).toBe(true);

    await client.ackMessages([inbox[0].inboxId]);
    expect(db.listScheduledWakeups(reg.agentId)).toHaveLength(0);
  });

  it("maintenance assigns unrouted backlog into a follower inbox", async () => {
    const info = server.getConnectInfo();
    if (info.type !== "tcp") throw new Error("Expected TCP");

    const brokerReg = await client.register("broker-agent", "🛰️", { role: "broker" });

    const client2 = new BrokerClient({ host: info.host, port: info.port });
    await client2.connect();
    await client2.register("worker-agent", "🛠️");

    db.queueUnroutedMessage(
      {
        source: "slack",
        threadId: "t-backlog",
        channel: "C-BACKLOG",
        userId: "U1",
        text: "please help",
        timestamp: "200.1",
      },
      "no_route",
    );

    const result = runBrokerMaintenancePass(db, {
      brokerAgentId: brokerReg.agentId,
      staleAfterMs: 15_000,
      now: Date.parse("2026-04-01T00:00:10.000Z"),
    });

    expect(result.assignedBacklogCount).toBe(1);

    const inbox = await client2.pollInbox();
    expect(inbox).toHaveLength(1);
    expect(inbox[0].message.threadId).toBe("t-backlog");
    expect(inbox[0].message.body).toBe("please help");
    expect(db.getThread("t-backlog")?.ownerAgent).not.toBeNull();

    client2.close();
  });

  it("rejects live stableId takeover and still allows resume after the holder disconnects", async () => {
    const stableId = "host:session:/tmp/resume-live";
    const reg1 = await client.register("resume-agent", "🔁", undefined, stableId);
    await client.claimThread("t-resume-live");

    const info = server.getConnectInfo();
    if (info.type !== "tcp") throw new Error("Expected TCP");
    const client2 = new BrokerClient({ host: info.host, port: info.port });
    await client2.connect();

    await expect(client2.register("takeover-agent", "🪤", undefined, stableId)).rejects.toThrow(
      `Agent stableId "${stableId}" is already active on another live connection. Wait for that agent to disconnect before retrying.`,
    );
    expect(db.getAgents()).toHaveLength(1);
    expect(db.getThread("t-resume-live")?.ownerAgent).toBe(reg1.agentId);

    client.close();
    await waitFor(() => db.getAgents().length === 0, 1000);

    const reg2 = await client2.register("different-name", "❌", undefined, stableId);
    expect(reg2.agentId).toBe(reg1.agentId);
    expect(reg2.name).toBe("different-name");
    expect(reg2.emoji).toBe("❌");

    const threads = await client2.listThreads();
    expect(threads.map((thread) => thread.threadId)).toContain("t-resume-live");

    client2.close();
  });

  it("reconnect with same stableId refreshes identity while preserving thread ownership", async () => {
    const reg1 = await client.register("resume-agent", "🔁", undefined, "host:session:/tmp/resume");
    await client.claimThread("t-resume");
    client.close();

    await waitFor(() => db.getAgents().length === 0, 1000);
    expect(db.getThread("t-resume")?.ownerAgent).toBe(reg1.agentId);

    const info = server.getConnectInfo();
    if (info.type !== "tcp") throw new Error("Expected TCP");
    const client2 = new BrokerClient({ host: info.host, port: info.port });
    await client2.connect();

    const reg2 = await client2.register(
      "different-name",
      "❌",
      undefined,
      "host:session:/tmp/resume",
    );

    expect(reg2.agentId).toBe(reg1.agentId);
    expect(reg2.name).toBe("different-name");
    expect(reg2.emoji).toBe("❌");

    const threads = await client2.listThreads();
    expect(threads.map((thread) => thread.threadId)).toContain("t-resume");

    client2.close();
  });

  it("explicit unregister releases ownership so follow-up replies are not routed to the dead owner", async () => {
    const reg = await client.register("owner-agent", "🧵");
    await client.claimThread("t-unregister-followup");
    await client.close({ unregister: true });

    expect(db.getAgents()).toHaveLength(0);
    expect(db.getThread("t-unregister-followup")?.ownerAgent).toBeNull();

    const router = new MessageRouter(db);
    const decision = router.route({
      source: "slack",
      threadId: "t-unregister-followup",
      channel: "C123",
      userId: "U1",
      text: "follow-up after unregister",
      timestamp: "124",
    });

    expect(decision).toEqual({ action: "unrouted" });
    expect(db.getInbox(reg.agentId)).toHaveLength(0);
  });

  it("heartbeat metadata refreshes the broker's agent row", async () => {
    const reg = await client.register("metadata-agent", "🌿", { branch: "main" });

    await client.heartbeat({ branch: "feature/live", workdirDirty: true });

    expect(db.getAgentById(reg.agentId)?.metadata).toEqual({
      branch: "feature/live",
      workdirDirty: true,
    });
  });

  it("maintenance pruning disconnects stale agents and releases claims", async () => {
    const reg = await client.register("stale-agent", "💤");
    await client.claimThread("t-stale");

    const result = runBrokerMaintenancePass(db, {
      staleAfterMs: 0,
      now: Date.parse("2026-04-01T00:00:10.000Z"),
    });

    expect(result.reapedAgentIds).toContain(reg.agentId);
    expect(db.getThread("t-stale")?.ownerAgent).toBeNull();
    expect(db.getAgentById(reg.agentId)).not.toBeNull();
    expect(db.getAgents()).toEqual([]);
  });

  it("stale pruning disconnects silent agents and releases claims", async () => {
    client.close();
    await server.stop();

    server = new BrokerSocketServer(
      db,
      { type: "tcp", host: "127.0.0.1", port: 0 },
      {
        heartbeatTimeoutMs: 50,
        pruneIntervalMs: 10,
      },
    );
    await server.start();

    const info = server.getConnectInfo();
    if (info.type !== "tcp") throw new Error("Expected TCP");
    client = new BrokerClient({ host: info.host, port: info.port });
    await client.connect();

    const reg = await client.register("stale-agent", "💤");
    await client.claimThread("t-stale");

    await waitFor(() => db.getAgents().length === 0, 1000);
    expect(db.getThread("t-stale")?.ownerAgent).toBeNull();
    expect(db.getAgentById(reg.agentId)).not.toBeNull();
  });

  it("agent.message delivers to target by name", async () => {
    // Register sender
    await client.register("sender-agent", "📤");

    // Connect and register receiver
    const info = server.getConnectInfo();
    if (info.type !== "tcp") throw new Error("Expected TCP");
    const client2 = new BrokerClient({ host: info.host, port: info.port });
    await client2.connect();
    await client2.register("receiver-agent", "📥");

    // Send agent message by name
    const messageId = await client.sendAgentMessage("receiver-agent", "Hello from agent");
    expect(messageId).toBeGreaterThan(0);

    // Receiver should see the message in inbox
    const inbox = await client2.pollInbox();
    expect(inbox.length).toBe(1);
    expect(inbox[0].message.body).toBe("Hello from agent");
    expect(inbox[0].message.source).toBe("agent");
    expect(inbox[0].message.metadata).toBeTruthy();
    expect((inbox[0].message.metadata as Record<string, unknown>).senderAgent).toBe("sender-agent");
    expect((inbox[0].message.metadata as Record<string, unknown>).a2a).toBe(true);

    // Sender should NOT see the message
    const senderInbox = await client.pollInbox();
    expect(senderInbox.length).toBe(0);

    client2.close();
  });

  it("agent.message allows parent-child supervision but rejects unrelated supervised-child routing", async () => {
    const parentReg = await client.register("parent-agent", "🧭");

    const info = server.getConnectInfo();
    if (info.type !== "tcp") throw new Error("Expected TCP");
    const childClient = new BrokerClient({ host: info.host, port: info.port });
    await childClient.connect();
    const childReg = await childClient.register("child-agent", "🌱", {
      parentAgentId: parentReg.agentId,
    });

    const unrelatedClient = new BrokerClient({ host: info.host, port: info.port });
    await unrelatedClient.connect();
    await unrelatedClient.register("unrelated-agent", "🪨");

    await expect(client.sendAgentMessage(childReg.agentId, "parent ping")).resolves.toBeGreaterThan(
      0,
    );
    await expect(
      childClient.sendAgentMessage(parentReg.agentId, "child pong"),
    ).resolves.toBeGreaterThan(0);
    await expect(
      unrelatedClient.sendAgentMessage(childReg.agentId, "side ping", {
        emergency: true,
        targetScope: "subtree",
      }),
    ).rejects.toThrow("cannot message supervised agent");

    childClient.close();
    unrelatedClient.close();
  });

  it("agent.message resolves target by ID", async () => {
    await client.register("alpha", "🅰️");

    const info = server.getConnectInfo();
    if (info.type !== "tcp") throw new Error("Expected TCP");
    const client2 = new BrokerClient({ host: info.host, port: info.port });
    await client2.connect();
    const reg2 = await client2.register("beta", "🅱️");

    // Send by ID instead of name
    const messageId = await client.sendAgentMessage(reg2.agentId, "Hello by ID");
    expect(messageId).toBeGreaterThan(0);

    const inbox = await client2.pollInbox();
    expect(inbox.length).toBe(1);
    expect(inbox[0].message.body).toBe("Hello by ID");

    client2.close();
  });

  it("agent.message preserves control metadata for the target", async () => {
    await client.register("sender-agent", "📤");

    const info = server.getConnectInfo();
    if (info.type !== "tcp") throw new Error("Expected TCP");
    const client2 = new BrokerClient({ host: info.host, port: info.port });
    await client2.connect();
    await client2.register("receiver-agent", "📥");

    await client.sendAgentMessage("receiver-agent", "/reload", {
      kind: "pinet_control",
      command: "reload",
    });

    const inbox = await client2.pollInbox();
    expect(inbox).toHaveLength(1);
    expect(inbox[0].message.body).toBe("/reload");
    expect(inbox[0].message.metadata).toMatchObject({
      kind: "pinet_control",
      command: "reload",
      a2a: true,
      senderAgent: "sender-agent",
    });

    client2.close();
  });

  it("agent.broadcast rejects connected clients, even with spoofed broker metadata", async () => {
    await client.register("spoofed-broker", "🎭", {
      capabilities: { repo: "extensions", role: "broker", tags: ["repo:extensions"] },
    });

    const info = server.getConnectInfo();
    if (info.type !== "tcp") throw new Error("Expected TCP");

    const client2 = new BrokerClient({ host: info.host, port: info.port });
    await client2.connect();
    await client2.register("worker-target", "🎯", {
      capabilities: { repo: "extensions", role: "worker", tags: ["repo:extensions"] },
    });

    await expect(client.sendAgentBroadcast("#extensions", "No fan-out")).rejects.toThrow(
      "Broadcast channels are broker-only and cannot be sent by connected clients.",
    );
    expect(await client2.pollInbox()).toHaveLength(0);
    expect(await client.pollInbox()).toHaveLength(0);

    client2.close();
  });

  it("requeued a2a work stays bound to the intended recipient after unregister", async () => {
    const sender = await client.register(
      "sender-agent",
      "📤",
      undefined,
      "host:session:/tmp/sender",
    );

    const info = server.getConnectInfo();
    if (info.type !== "tcp") throw new Error("Expected TCP");
    const client2 = new BrokerClient({ host: info.host, port: info.port });
    await client2.connect();
    const receiverStableId = "host:session:/tmp/receiver";
    const reg2 = await client2.register("receiver-agent", "📥", undefined, receiverStableId);

    const messageId = await client.sendAgentMessage("receiver-agent", "Hold for receiver only");
    expect(messageId).toBeGreaterThan(0);
    await waitFor(() => db.getInbox(reg2.agentId).length === 1);

    await client2.close({ unregister: true });

    let result = runBrokerMaintenancePass(db, {
      staleAfterMs: 15_000,
      now: Date.parse("2026-04-01T00:00:10.000Z"),
    });

    expect(result.assignedBacklogCount).toBe(0);
    expect(result.pendingBacklogCount).toBe(1);
    expect(db.getPendingBacklog()[0].preferredAgentId).toBe(reg2.agentId);
    expect(await client.pollInbox()).toHaveLength(0);

    const client3 = new BrokerClient({ host: info.host, port: info.port });
    await client3.connect();
    const reg3 = await client3.register("receiver-agent", "📥", undefined, receiverStableId);
    expect(reg3.agentId).toBe(reg2.agentId);

    result = runBrokerMaintenancePass(db, {
      staleAfterMs: 15_000,
      now: Date.parse("2026-04-01T00:00:20.000Z"),
    });

    expect(result.assignedBacklogCount).toBe(1);
    const inbox = await client3.pollInbox();
    expect(inbox).toHaveLength(1);
    expect(inbox[0].message.body).toBe("Hold for receiver only");
    expect(inbox[0].message.threadId).toBe(`a2a:${sender.agentId}:${reg2.agentId}`);
    await client3.ackMessages([inbox[0].inboxId]);

    result = runBrokerMaintenancePass(db, {
      staleAfterMs: 15_000,
      now: Date.parse("2026-04-01T00:00:30.000Z"),
    });

    expect(result.assignedBacklogCount).toBe(0);
    expect(result.pendingBacklogCount).toBe(0);
    expect(db.getPendingBacklog()).toHaveLength(0);
    expect(db.getBacklogCount("dropped")).toBe(0);
    expect(await client3.pollInbox()).toHaveLength(0);
    expect(await client.pollInbox()).toHaveLength(0);

    await client3.close({ unregister: true });
    expect(db.purgeDisconnectedAgents(0)).toContain(reg2.agentId);

    result = runBrokerMaintenancePass(db, {
      staleAfterMs: 15_000,
      now: Date.parse("2026-04-01T00:00:40.000Z"),
    });

    expect(result.assignedBacklogCount).toBe(0);
    expect(result.pendingBacklogCount).toBe(0);
    expect(db.getPendingBacklog()).toHaveLength(0);
    expect(db.getBacklogCount("dropped")).toBe(0);
    expect(await client.pollInbox()).toHaveLength(0);

    await client3.close();
  });

  it("agent.message returns error for unknown target", async () => {
    await client.register("lonely-agent", "😢");
    await expect(client.sendAgentMessage("ghost-agent", "Hello?")).rejects.toThrow(
      "Agent not found: ghost-agent",
    );
  });

  it("onAgentMessage callback fires when a message targets an agent", async () => {
    await client.register("sender-worker", "📤");

    // Register a second client as the target
    const info = server.getConnectInfo();
    if (info.type !== "tcp") throw new Error("Expected TCP");
    const client2 = new BrokerClient({ host: info.host, port: info.port });
    await client2.connect();
    const reg2 = await client2.register("target-agent", "🎯");

    // Set up the callback
    const received: { targetId: string; body: string; meta: Record<string, unknown> }[] = [];
    server.onAgentMessage((targetId, msg, meta) => {
      received.push({ targetId, body: msg.body, meta });
    });

    // Worker sends a message to the target
    await client.sendAgentMessage("target-agent", "Hello broker!");

    // Callback should have fired with the target agent's ID
    expect(received).toHaveLength(1);
    expect(received[0].targetId).toBe(reg2.agentId);
    expect(received[0].body).toBe("Hello broker!");
    expect(received[0].meta.senderAgent).toBe("sender-worker");
    expect(received[0].meta.a2a).toBe(true);

    client2.close();
  });

  it("onAgentMessage callback not called for unrelated targets", async () => {
    await client.register("worker-a", "🅰️");

    const info = server.getConnectInfo();
    if (info.type !== "tcp") throw new Error("Expected TCP");
    const client2 = new BrokerClient({ host: info.host, port: info.port });
    await client2.connect();
    await client2.register("worker-b", "🅱️");

    // Callback that only fires for a specific agent
    const brokerId = "fake-broker-id";
    const received: string[] = [];
    server.onAgentMessage((targetId, msg) => {
      if (targetId === brokerId) received.push(msg.body);
    });

    // Message goes to worker-b, not fake-broker-id
    await client.sendAgentMessage("worker-b", "Not for broker");
    expect(received).toHaveLength(0);

    client2.close();
  });

  it("markDeliveredByMessageId marks DB inbox rows as delivered", async () => {
    const reg = await client.register("sender", "📤");

    // Register target directly in DB (simulating broker agent)
    const brokerAgent = db.registerAgent("broker-self", "Broker", "🤖", process.pid, {});

    // Insert a message targeting the broker
    const threadId = `a2a:${reg.agentId}:${brokerAgent.id}`;
    db.createThread(threadId, "agent", "", reg.agentId);
    const msg = db.insertMessage(threadId, "agent", "inbound", reg.agentId, "Test", [
      brokerAgent.id,
    ]);

    // Inbox should have an undelivered entry
    const before = db.getInbox(brokerAgent.id);
    expect(before).toHaveLength(1);
    expect(before[0].entry.delivered).toBe(false);

    // Mark delivered by message ID
    db.markDeliveredByMessageId(msg.id, brokerAgent.id);

    // Inbox should now be empty (delivered = 1)
    const after = db.getInbox(brokerAgent.id);
    expect(after).toHaveLength(0);
  });

  it("adapter.capability returns error when the adapter does not expose the capability", async () => {
    await client.register("capability-tester", "🔌");
    await expect(
      client.invokeAdapterCapability("slack", "api.call", {
        method: "chat.postMessage",
        params: { channel: "C1" },
      }),
    ).rejects.toThrow("Adapter slack does not implement capability api.call");
  });

  it("dispatches adapter.capability through the registered transport adapter", async () => {
    server.setOutboundMessageAdapters([
      {
        name: "slack",
        send: async () => undefined,
        invokeCapability: async ({ capability, params }) => ({
          result: { ok: true, capability, echo: params },
        }),
      },
    ]);

    await client.register("capability-agent", "🔌");

    const result = await client.invokeAdapterCapability("slack", "api.call", {
      method: "conversations.history",
      params: { channel: "C123" },
    });
    expect(result.ok).toBe(true);
    expect(result.capability).toBe("api.call");
    expect(
      ((result.echo as Record<string, unknown>).params as Record<string, unknown>).channel,
    ).toBe("C123");
  });

  it("keeps slackProxy as a compatibility wrapper over adapter.capability", async () => {
    server.setOutboundMessageAdapters([
      {
        name: "slack",
        send: async () => undefined,
        invokeCapability: async ({ capability, params }) => ({
          result: { ok: true, capability, echo: params },
        }),
      },
    ]);

    await client.register("proxy-agent", "🔌");

    const result = await client.slackProxy("conversations.history", { channel: "C123" });
    expect(result.ok).toBe(true);
    expect(result.capability).toBe("api.call");
    expect((result.echo as Record<string, unknown>).method).toBe("conversations.history");
  });

  it("accepts legacy slack.proxy RPCs as a server-side Slack adapter alias", async () => {
    server.setOutboundMessageAdapters([
      {
        name: "slack",
        send: async () => undefined,
        invokeCapability: async ({ capability, params }) => ({
          result: { ok: true, capability, echo: params },
        }),
      },
    ]);

    await client.register("legacy-proxy-agent", "🔌");
    const rpcClient = client as unknown as {
      request: (
        method: string,
        params: Record<string, unknown>,
      ) => Promise<Record<string, unknown>>;
    };

    const result = await rpcClient.request("slack.proxy", {
      method: "conversations.history",
      params: { channel: "C123" },
    });

    expect(result.ok).toBe(true);
    expect(result.capability).toBe("api.call");
    expect((result.echo as Record<string, unknown>).method).toBe("conversations.history");
    expect(
      ((result.echo as Record<string, unknown>).params as Record<string, unknown>).channel,
    ).toBe("C123");
  });

  it("message.send posts under the sender's registered identity (#1102)", async () => {
    const delivered: Array<{ agentName?: string; agentEmoji?: string }> = [];
    server.setOutboundMessageAdapters([
      {
        name: "slack",
        send: async (msg) => {
          delivered.push({ agentName: msg.agentName, agentEmoji: msg.agentEmoji });
        },
      },
    ]);
    await client.register("Quiet Ivory Goose", "🪿");

    await client.sendMessage({
      threadId: "200.300",
      body: "hello",
      source: "slack",
      channel: "C123",
      agentName: "Thomas Mustier",
      agentEmoji: "👤",
    });

    expect(delivered).toEqual([{ agentName: "Quiet Ivory Goose", agentEmoji: "🪿" }]);
  });

  it("limits Slack display overrides on forwarded calls to the caller's own identity (#1102)", async () => {
    server.setOutboundMessageAdapters([
      {
        name: "slack",
        send: async () => undefined,
        invokeCapability: async ({ params }) => ({ result: { ok: true, echo: params } }),
      },
    ]);
    await client.register("Quiet Ivory Goose", "🪿");
    const forwardedBody = async (body: Record<string, string>) => {
      const result = await client.invokeAdapterCapability("slack", "api.call", {
        method: "chat.postMessage",
        params: body,
      });
      return (result.echo as { params: Record<string, string> }).params;
    };

    expect(
      await forwardedBody({
        channel: "C123",
        text: "hi",
        username: "Thomas Mustier",
        icon_url: "https://example.com/t.png",
      }),
    ).toEqual({
      channel: "C123",
      text: "hi",
      username: "Quiet Ivory Goose",
      icon_emoji: ":goose:",
    });
    // Calls without an override are forwarded unchanged.
    expect(await forwardedBody({ channel: "C123", text: "plain" })).toEqual({
      channel: "C123",
      text: "plain",
    });
  });

  it("message.send delivers through the registered transport adapter", async () => {
    const send = async (_msg: {
      threadId: string;
      channel: string;
      text: string;
      agentName?: string;
      agentEmoji?: string;
      agentOwnerToken?: string;
      metadata?: Record<string, unknown>;
    }) => undefined;
    const adapter = { name: "imessage", send };
    server.setOutboundMessageAdapters([adapter]);

    const reg = await client.register("imessage-sender", "💬");
    const result = await client.sendMessage({
      threadId: "imessage:chat:alice",
      body: "hello from broker",
      source: "imessage",
      channel: "chat:alice",
      agentName: "iSender",
    });

    expect(result).toMatchObject({
      adapter: "imessage",
      threadId: "imessage:chat:alice",
      channel: "chat:alice",
      source: "imessage",
    });

    const thread = db.getThread("imessage:chat:alice");
    expect(thread).not.toBeNull();
    expect(thread).toMatchObject({
      source: "imessage",
      channel: "chat:alice",
      ownerAgent: reg.agentId,
    });
  });

  it("message.send forwards normalized content and blocks to the transport adapter", async () => {
    let delivered: unknown;
    server.setOutboundMessageAdapters([
      {
        name: "slack",
        send: async (msg) => {
          delivered = msg;
        },
      },
    ]);
    await client.register("transport-agent", "📦");
    const blocks = [
      {
        type: "section",
        text: { type: "mrkdwn", text: "*Legacy blocks*" },
      },
    ] satisfies ReadonlyArray<Record<string, unknown>>;

    await client.sendMessage({
      threadId: "100.200",
      body: "fallback text",
      source: "slack",
      channel: "C123",
      content: {
        text: "canonical fallback",
        markdown: "**canonical fallback**",
        slackBlocks: [],
      },
      blocks,
    });

    expect(delivered).toMatchObject({
      threadId: "100.200",
      channel: "C123",
      text: "canonical fallback",
      content: { text: "canonical fallback", markdown: "**canonical fallback**" },
      blocks,
    });
  });

  it("message.send rejects non-object content payloads", async () => {
    server.setOutboundMessageAdapters([{ name: "slack", send: async () => undefined }]);
    await client.register("transport-agent", "📦");

    const rpcClient = client as unknown as {
      request: (method: string, params: Record<string, unknown>) => Promise<unknown>;
    };

    await expect(
      rpcClient.request("message.send", {
        threadId: "100.201",
        body: "fallback text",
        source: "slack",
        channel: "C123",
        content: "oops",
      }),
    ).rejects.toThrow("content must be an object");
  });

  it("message.send rejects content payloads without canonical text", async () => {
    server.setOutboundMessageAdapters([{ name: "slack", send: async () => undefined }]);
    await client.register("transport-agent", "📦");

    const rpcClient = client as unknown as {
      request: (method: string, params: Record<string, unknown>) => Promise<unknown>;
    };

    await expect(
      rpcClient.request("message.send", {
        threadId: "100.202",
        body: "fallback text",
        source: "slack",
        channel: "C123",
        content: { markdown: "**fallback text**" },
      }),
    ).rejects.toThrow("content.text is required when content is provided");
  });

  it("thread.claim claims ownership for the calling agent", async () => {
    await client.register("claimer-agent", "🏷️");

    const result = await client.claimThread("t-claim-rpc");
    expect(result.claimed).toBe(true);

    const thread = db.getThread("t-claim-rpc");
    expect(thread).not.toBeNull();
    expect(thread!.ownerAgent).toBeDefined();
  });

  it("thread.claim rejects when another agent already owns", async () => {
    const reg1 = await client.register("first-agent", "1️⃣");

    // First agent claims
    const first = await client.claimThread("t-contested");
    expect(first.claimed).toBe(true);

    // Second agent tries to claim the same thread
    const info = server.getConnectInfo();
    if (info.type !== "tcp") throw new Error("Expected TCP");
    const client2 = new BrokerClient({ host: info.host, port: info.port });
    await client2.connect();
    await client2.register("second-agent", "2️⃣");

    const second = await client2.claimThread("t-contested");
    expect(second.claimed).toBe(false);

    // Original owner unchanged
    const thread = db.getThread("t-contested");
    expect(thread!.ownerAgent).toBe(reg1.agentId);

    client2.close();
  });

  it("thread.claim with channel stores channel on new thread", async () => {
    await client.register("ch-claimer", "📺");

    await client.claimThread("t-with-channel", "C-TEST-123");

    const thread = db.getThread("t-with-channel");
    expect(thread).not.toBeNull();
    expect(thread!.channel).toBe("C-TEST-123");
    expect(thread!.source).toBe("slack");
  });

  it("thread.claim without source or channel keeps the neutral broker default", async () => {
    await client.register("neutral-claimer", "🧱");

    await client.claimThread("t-source-less-neutral");

    const thread = db.getThread("t-source-less-neutral");
    expect(thread).not.toBeNull();
    expect(thread!.source).toBe("external");
    expect(thread!.channel).toBe("");
  });

  it("thread.claim with only a channel remains Slack-sendable via message.send", async () => {
    const sentMessages: OutboundMessage[] = [];
    server.setOutboundMessageAdapters([
      {
        name: "slack",
        send: async (message) => {
          sentMessages.push(message);
        },
      },
    ]);
    await client.register("legacy-slack-claimer", "📺");

    await client.claimThread("t-channel-only-send", "C-LEGACY");
    const result = await client.sendMessage({
      threadId: "t-channel-only-send",
      body: "still Slack-sendable",
    });

    expect(result).toEqual(
      expect.objectContaining({
        adapter: "slack",
        threadId: "t-channel-only-send",
        channel: "C-LEGACY",
        source: "slack",
      }),
    );
    expect(sentMessages).toEqual([
      expect.objectContaining({
        threadId: "t-channel-only-send",
        channel: "C-LEGACY",
        text: "still Slack-sendable",
      }),
    ]);
  });

  it("thread.claim with only a channel repairs neutralized Slack-channel rows", async () => {
    const sentMessages: OutboundMessage[] = [];
    server.setOutboundMessageAdapters([
      {
        name: "slack",
        send: async (message) => {
          sentMessages.push(message);
        },
      },
    ]);
    await client.register("legacy-repair-claimer", "🧱");
    db.createThread("t-neutralized-slack-channel", "external", "C-NEUTRALIZED", null);

    await client.claimThread("t-neutralized-slack-channel", "C-NEUTRALIZED");
    const thread = db.getThread("t-neutralized-slack-channel");
    expect(thread).toEqual(
      expect.objectContaining({
        source: "slack",
        channel: "C-NEUTRALIZED",
      }),
    );

    const result = await client.sendMessage({
      threadId: "t-neutralized-slack-channel",
      body: "repaired and sendable",
    });

    expect(result).toEqual(
      expect.objectContaining({
        adapter: "slack",
        threadId: "t-neutralized-slack-channel",
        channel: "C-NEUTRALIZED",
        source: "slack",
      }),
    );
    expect(sentMessages).toEqual([
      expect.objectContaining({
        threadId: "t-neutralized-slack-channel",
        channel: "C-NEUTRALIZED",
        text: "repaired and sendable",
      }),
    ]);
  });

  it("thread.claim with source stores source on a new thread", async () => {
    await client.register("imessage-claimer", "💬");

    await client.claimThread("t-imessage", "chat:alice", "imessage");

    const thread = db.getThread("t-imessage");
    expect(thread).not.toBeNull();
    expect(thread!.source).toBe("imessage");
    expect(thread!.channel).toBe("chat:alice");
  });

  it("resolveThread returns the broker channel for an existing thread", async () => {
    await client.register("resolver-agent", "🧭");
    db.createThread("t-resolve", "slack", "C-THREAD-1", null);

    await expect(client.resolveThread("t-resolve")).resolves.toBe("C-THREAD-1");
  });

  it("resolveThread returns null for unknown threads", async () => {
    await client.register("resolver-agent", "🧭");

    await expect(client.resolveThread("missing-thread")).resolves.toBeNull();
  });

  it("adapter.capability effects auto-claim thread for calling agent", async () => {
    client.close();
    await server.stop();

    server = new BrokerSocketServer(db, { type: "tcp", host: "127.0.0.1", port: 0 });
    server.setOutboundMessageAdapters([
      {
        name: "slack",
        send: async () => undefined,
        invokeCapability: async ({ params }) => {
          const body = params.params as Record<string, unknown>;
          return {
            result: {
              ok: true,
              ts: "new-msg-ts",
              channel: body.channel,
              message: { ts: "new-msg-ts", text: body.text },
            },
            effects: {
              claimThread: { threadId: "new-msg-ts", channel: body.channel as string },
            },
          };
        },
      },
    ]);
    await server.start();

    const info = server.getConnectInfo();
    if (info.type !== "tcp") throw new Error("Expected TCP");
    client = new BrokerClient({ host: info.host, port: info.port });
    await client.connect();

    const reg = await client.register("auto-claimer", "🤖");

    // Post a new message (no thread_ts) — the response ts becomes the thread
    await client.slackProxy("chat.postMessage", {
      channel: "C-AUTO",
      text: "starting a thread",
    });

    const thread = db.getThread("new-msg-ts");
    expect(thread).not.toBeNull();
    expect(thread!.ownerAgent).toBe(reg.agentId);
    expect(thread!.channel).toBe("C-AUTO");
  });

  it("adapter.capability effects claim the existing thread", async () => {
    client.close();
    await server.stop();

    server = new BrokerSocketServer(db, { type: "tcp", host: "127.0.0.1", port: 0 });
    server.setOutboundMessageAdapters([
      {
        name: "slack",
        send: async () => undefined,
        invokeCapability: async ({ params }) => {
          const body = params.params as Record<string, unknown>;
          return {
            result: {
              ok: true,
              ts: "reply-ts",
              channel: body.channel,
              message: { ts: "reply-ts", text: body.text },
            },
            effects: {
              claimThread: { threadId: "existing-thread-ts", channel: body.channel as string },
            },
          };
        },
      },
    ]);
    await server.start();

    const info = server.getConnectInfo();
    if (info.type !== "tcp") throw new Error("Expected TCP");
    client = new BrokerClient({ host: info.host, port: info.port });
    await client.connect();

    const reg = await client.register("thread-replier", "💬");

    // Reply to an existing thread
    await client.slackProxy("chat.postMessage", {
      channel: "C-REPLY",
      text: "replying here",
      thread_ts: "existing-thread-ts",
    });

    // Should claim the parent thread, not the reply ts
    const thread = db.getThread("existing-thread-ts");
    expect(thread).not.toBeNull();
    expect(thread!.ownerAgent).toBe(reg.agentId);
    expect(thread!.channel).toBe("C-REPLY");

    // The reply ts itself should NOT create a separate thread
    expect(db.getThread("reply-ts")).toBeNull();
  });

  it("adapter.capability calls without claim effects do not claim threads", async () => {
    client.close();
    await server.stop();

    server = new BrokerSocketServer(db, { type: "tcp", host: "127.0.0.1", port: 0 });
    server.setOutboundMessageAdapters([
      {
        name: "slack",
        send: async () => undefined,
        invokeCapability: async ({ params }) => ({
          result: { ok: true, method: params.method, ts: "some-ts" },
        }),
      },
    ]);
    await server.start();

    const info = server.getConnectInfo();
    if (info.type !== "tcp") throw new Error("Expected TCP");
    client = new BrokerClient({ host: info.host, port: info.port });
    await client.connect();

    await client.register("readonly-agent", "👀");

    await client.slackProxy("conversations.history", { channel: "C1" });

    // No thread should be created
    expect(db.getThread("some-ts")).toBeNull();
  });

  it("refuses slackProxy chat.postMessage to a thread owned by a different agent (#855)", async () => {
    client.close();
    await server.stop();

    const invokeCapability = vi.fn(async ({ params }: { params: Record<string, unknown> }) => {
      const body = params.params as Record<string, unknown>;
      return {
        result: {
          ok: true,
          ts: "unauthorized-reply-ts",
          channel: body.channel,
          message: { ts: "unauthorized-reply-ts", text: body.text },
        },
        effects: {
          claimThread: {
            threadId: "protected-thread-ts",
            channel: body.channel as string,
          },
        },
      };
    });

    server = new BrokerSocketServer(db, { type: "tcp", host: "127.0.0.1", port: 0 });
    server.setOutboundMessageAdapters([
      {
        name: "slack",
        send: async () => undefined,
        invokeCapability,
      },
    ]);
    await server.start();

    const info = server.getConnectInfo();
    if (info.type !== "tcp") throw new Error("Expected TCP");

    // Pre-seed the thread as owned by a different agent.
    db.registerAgent("legit-owner", "Legit Owner", "🛡️", process.pid);
    db.createThread({
      threadId: "protected-thread-ts",
      source: "slack",
      channel: "C-PROTECTED",
      ownerAgent: "legit-owner",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    client = new BrokerClient({ host: info.host, port: info.port });
    await client.connect();
    await client.register("would-be-hijacker", "🥷");

    await expect(
      client.slackProxy("chat.postMessage", {
        channel: "C-PROTECTED",
        text: "trying to hijack",
        thread_ts: "protected-thread-ts",
      }),
    ).rejects.toThrow(/already owned by another agent/i);

    // Adapter must NOT have been called: refusal happens before hitting Slack.
    expect(invokeCapability).not.toHaveBeenCalled();

    // Ownership must be unchanged after the refused call.
    const thread = db.getThread("protected-thread-ts");
    expect(thread?.ownerAgent).toBe("legit-owner");
  });

  it("refuses cross-owner top-level posts and session calls in a code channel (#1102)", async () => {
    client.close();
    await server.stop();

    const invokeCapability = vi.fn(async () => ({ result: { ok: true } }));
    server = new BrokerSocketServer(db, { type: "tcp", host: "127.0.0.1", port: 0 });
    server.setOutboundMessageAdapters([
      { name: "slack", send: async () => undefined, invokeCapability },
    ]);
    await server.start();
    const info = server.getConnectInfo();
    if (info.type !== "tcp") throw new Error("Expected TCP");

    // A code channel session is a thread keyed by its channel ID.
    db.registerAgent("code-owner", "Code Owner", "🛡️", process.pid);
    db.createThread({
      threadId: "C-CODE",
      source: "slack",
      channel: "C-CODE",
      ownerAgent: "code-owner",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    client = new BrokerClient({ host: info.host, port: info.port });
    await client.connect();
    await client.register("would-be-hijacker", "🥷");

    await expect(
      client.slackProxy("chat.postMessage", { channel: "C-CODE", text: "top-level hijack" }),
    ).rejects.toThrow(/owned by another agent/i);
    await expect(
      client.slackProxy("agents.conversations.archive", { channel_id: "C-CODE" }),
    ).rejects.toThrow(/owned by another agent/i);
    await expect(
      client.slackProxy("agents.conversations.setCanvasContent", {
        channel: "C-CODE",
        canvas_id: "F1",
        content: "# hijack",
      }),
    ).rejects.toThrow(/owned by another agent/i);
    await expect(
      client.slackProxy("agents.conversations.setCanvasContent", {
        channel: "C-CODE",
        channel_id: "C-DECOY",
        canvas_id: "F1",
        content: "# hijack",
      }),
    ).rejects.toThrow(/owned by another agent/i);
    await expect(
      client.slackProxy("agents.conversations.setCanvasContent", {
        channel: "C-CODE",
        thread_ts: "1.1",
        canvas_id: "F1",
        content: "# hijack",
      }),
    ).rejects.toThrow(/owned by another agent/i);
    expect(invokeCapability).not.toHaveBeenCalled();

    // Ordinary channels without a session owner are unaffected.
    await client.slackProxy("chat.postMessage", { channel: "C-PLAIN", text: "hello" });
    expect(invokeCapability).toHaveBeenCalledTimes(1);
  });

  it("allows slackProxy chat.postMessage when caller is the current thread owner (#855)", async () => {
    client.close();
    await server.stop();

    const invokeCapability = vi.fn(async ({ params }: { params: Record<string, unknown> }) => {
      const body = params.params as Record<string, unknown>;
      return {
        result: {
          ok: true,
          ts: "owner-reply-ts",
          channel: body.channel,
          message: { ts: "owner-reply-ts", text: body.text },
        },
        effects: {
          claimThread: { threadId: "owned-thread-ts", channel: body.channel as string },
        },
      };
    });

    server = new BrokerSocketServer(db, { type: "tcp", host: "127.0.0.1", port: 0 });
    server.setOutboundMessageAdapters([
      {
        name: "slack",
        send: async () => undefined,
        invokeCapability,
      },
    ]);
    await server.start();

    const info = server.getConnectInfo();
    if (info.type !== "tcp") throw new Error("Expected TCP");

    client = new BrokerClient({ host: info.host, port: info.port });
    await client.connect();
    const reg = await client.register("real-owner", "✅");

    db.createThread({
      threadId: "owned-thread-ts",
      source: "slack",
      channel: "C-OWNED",
      ownerAgent: reg.agentId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    await client.slackProxy("chat.postMessage", {
      channel: "C-OWNED",
      text: "legit reply",
      thread_ts: "owned-thread-ts",
    });

    expect(invokeCapability).toHaveBeenCalledOnce();
    const thread = db.getThread("owned-thread-ts");
    expect(thread?.ownerAgent).toBe(reg.agentId);
  });

  it("refuses adapter.capability from an unregistered caller (#855)", async () => {
    client.close();
    await server.stop();

    const invokeCapability = vi.fn(async () => ({
      result: { ok: true },
    }));

    server = new BrokerSocketServer(db, { type: "tcp", host: "127.0.0.1", port: 0 });
    server.setOutboundMessageAdapters([
      {
        name: "slack",
        send: async () => undefined,
        invokeCapability,
      },
    ]);
    await server.start();

    const info = server.getConnectInfo();
    if (info.type !== "tcp") throw new Error("Expected TCP");

    // Pre-seed an owned thread that the unregistered caller must not touch.
    db.registerAgent("legit-owner-2", "Legit Owner 2", "🛡️", process.pid);
    db.createThread({
      threadId: "pre-existing-thread",
      source: "slack",
      channel: "C-EXISTING",
      ownerAgent: "legit-owner-2",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    client = new BrokerClient({ host: info.host, port: info.port });
    await client.connect();
    // Deliberately DO NOT call client.register(...).

    await expect(
      client.slackProxy("chat.postMessage", {
        channel: "C-EXISTING",
        text: "unregistered hijack attempt",
        thread_ts: "pre-existing-thread",
      }),
    ).rejects.toThrow(/not registered/i);

    await expect(
      client.invokeAdapterCapability("slack", "api.call", {
        method: "chat.postMessage",
        params: { channel: "C-EXISTING", text: "nope", thread_ts: "pre-existing-thread" },
      }),
    ).rejects.toThrow(/not registered/i);

    expect(invokeCapability).not.toHaveBeenCalled();
    expect(db.getThread("pre-existing-thread")?.ownerAgent).toBe("legit-owner-2");
  });
});

// ─── Integration: router with real DB ────────────────────

describe("broker integration — router with real DB", () => {
  let dir: string;
  let db: BrokerDB;

  beforeEach(() => {
    dir = tmpDir();
    db = new BrokerDB(path.join(dir, "router-test.db"));
    db.initialize();
  });

  afterEach(() => {
    db.close();
    cleanup(dir);
  });

  it("routes inbound message to thread owner", () => {
    db.setAllowedUsers(null);
    const router = new MessageRouter(db);

    db.registerAgent("agent-1", "Agent One", "1️⃣", process.pid);
    db.createThread({
      threadId: "t-owned",
      source: "slack",
      channel: "C123",
      ownerAgent: "agent-1",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const decision = router.route({
      source: "slack",
      threadId: "t-owned",
      channel: "C123",
      userId: "U1",
      text: "hello",
      timestamp: "123",
    });

    expect(decision).toEqual({ action: "deliver", agentId: "agent-1" });
  });

  it("routes by agent mention when no thread owner", () => {
    db.setAllowedUsers(null);
    const router = new MessageRouter(db);

    db.registerAgent("code-bot", "CodeBot", "🤖", process.pid);

    const decision = router.route({
      source: "slack",
      threadId: "t-new",
      channel: "C123",
      userId: "U1",
      text: "hey CodeBot, review this PR",
      timestamp: "456",
    });

    expect(decision).toEqual({ action: "deliver", agentId: "code-bot" });
    expect(db.getThread("t-new")?.ownerAgent).toBe("code-bot");
  });

  it("binds an existing unclaimed thread when a human directly addresses an agent", () => {
    db.setAllowedUsers(null);
    const router = new MessageRouter(db);

    db.registerAgent("code-bot", "CodeBot", "🤖", process.pid);
    db.createThread({
      threadId: "t-known",
      source: "slack",
      channel: "C123",
      ownerAgent: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const firstDecision = router.route({
      source: "slack",
      threadId: "t-known",
      channel: "C123",
      userId: "U1",
      text: "CodeBot can you pick this up?",
      timestamp: "456",
    });

    expect(firstDecision).toEqual({ action: "deliver", agentId: "code-bot" });
    expect(db.getThread("t-known")?.ownerAgent).toBe("code-bot");

    const followUpDecision = router.route({
      source: "slack",
      threadId: "t-known",
      channel: "C123",
      userId: "U1",
      text: "following up without another mention",
      timestamp: "457",
    });

    expect(followUpDecision).toEqual({ action: "deliver", agentId: "code-bot" });
  });

  it("returns unrouted for unknown thread with no matching agent", () => {
    db.setAllowedUsers(null);
    const router = new MessageRouter(db);

    const decision = router.route({
      source: "slack",
      threadId: "t-unknown",
      channel: "C123",
      userId: "U1",
      text: "just a random message",
      timestamp: "789",
    });

    expect(decision).toEqual({ action: "unrouted" });
  });

  it("claimThread assigns ownership via DB", () => {
    const router = new MessageRouter(db);

    db.registerAgent("claimer", "Claimer", "🏷️", process.pid);

    const claimed = router.claimThread("t-unclaimed", "claimer");
    expect(claimed).toBe(true);

    const thread = db.getThread("t-unclaimed");
    expect(thread).not.toBeNull();
    expect(thread!.ownerAgent).toBe("claimer");

    // Second agent cannot claim same thread
    db.registerAgent("latecomer", "Latecomer", "🐢", process.pid);
    const claimed2 = router.claimThread("t-unclaimed", "latecomer");
    expect(claimed2).toBe(false);
  });

  it("queueMessage via interface stores and delivers", () => {
    db.registerAgent("target", "Target", "🎯", process.pid);
    db.createThread("t-queue", "slack", "C1", null);

    db.queueMessage("target", {
      source: "slack",
      threadId: "t-queue",
      channel: "C1",
      userId: "U1",
      userName: "Alice",
      text: "Hello via interface",
      timestamp: "100.200",
    });

    const inbox = db.getInbox("target");
    expect(inbox).toHaveLength(1);
    expect(inbox[0].message.body).toBe("Hello via interface");
    expect(inbox[0].message.sender).toBe("U1");

    // Metadata should contain the extra fields
    const meta = inbox[0].message.metadata as Record<string, unknown>;
    expect(meta.userName).toBe("Alice");
    expect(meta.channel).toBe("C1");
    expect(meta.userId).toBe("U1");
  });

  it("updateThread changes ownership", () => {
    db.registerAgent("a1", "Agent1", "🔵", process.pid);
    db.registerAgent("a2", "Agent2", "🔴", process.pid);
    db.createThread("t-transfer", "slack", "C1", "a1");

    const before = db.getThread("t-transfer");
    expect(before!.ownerAgent).toBe("a1");

    db.updateThread("t-transfer", { ownerAgent: "a2" });

    const after = db.getThread("t-transfer");
    expect(after!.ownerAgent).toBe("a2");
  });

  it("createThread allows null ownerAgent", () => {
    const thread = db.createThread("t-null-owner", "slack", "C1", null);
    expect(thread.ownerAgent).toBeNull();

    const fetched = db.getThread("t-null-owner");
    expect(fetched).not.toBeNull();
    expect(fetched!.ownerAgent).toBeNull();
  });

  it("getAllowedUsers defaults to deny-all and supports explicit allow-all", () => {
    expect(db.getAllowedUsers()).toEqual(new Set());

    db.setAllowedUsers(["U123", "U456"]);
    expect(db.getAllowedUsers()).toEqual(new Set(["U123", "U456"]));

    db.setAllowedUsers(null);
    expect(db.getAllowedUsers()).toBeNull();
  });

  it("getChannelAssignment returns null (unconfigured)", () => {
    expect(db.getChannelAssignment("C123")).toBeNull();
  });

  it("updateThread upserts missing-source threads with a neutral source", () => {
    // Thread does not exist yet — updateThread should create it without assuming Slack.
    db.updateThread("t-upsert", { ownerAgent: "agent-1", channel: "C-UPSERT" });

    const thread = db.getThread("t-upsert");
    expect(thread).not.toBeNull();
    expect(thread!.ownerAgent).toBe("agent-1");
    expect(thread!.channel).toBe("C-UPSERT");
    expect(thread!.source).toBe("external");
  });

  it("updateThread upsert defaults source to external and channel to empty", () => {
    db.updateThread("t-upsert-defaults", { ownerAgent: "agent-2" });

    const thread = db.getThread("t-upsert-defaults");
    expect(thread).not.toBeNull();
    expect(thread!.source).toBe("external");
    expect(thread!.channel).toBe("");
    expect(thread!.ownerAgent).toBe("agent-2");
  });

  it("updateThread preserves explicit Slack compatibility upserts", () => {
    db.updateThread("t-upsert-slack", {
      ownerAgent: "agent-slack",
      source: "slack",
      channel: "C-SLACK",
    });

    const thread = db.getThread("t-upsert-slack");
    expect(thread).not.toBeNull();
    expect(thread!.source).toBe("slack");
    expect(thread!.channel).toBe("C-SLACK");
    expect(thread!.ownerAgent).toBe("agent-slack");
  });

  it("updateThread still works normally for existing threads", () => {
    db.createThread("t-existing", "slack", "C1", "agent-x");

    db.updateThread("t-existing", { ownerAgent: "agent-y" });

    const thread = db.getThread("t-existing");
    expect(thread!.ownerAgent).toBe("agent-y");
    // channel should be unchanged
    expect(thread!.channel).toBe("C1");
  });
});

// ─── Observability (#103) ────────────────────────────────────

describe("idle_since and last_activity tracking", () => {
  let dir: string;
  let db: BrokerDB;

  beforeEach(() => {
    dir = tmpDir();
    db = new BrokerDB(path.join(dir, "obs.db"));
    db.initialize();
  });

  afterEach(() => {
    db.close();
    cleanup(dir);
  });

  it("sets idle_since on registration", () => {
    const agent = db.registerAgent("a-1", "Obs Agent", "🐺", 1);
    expect(agent.status).toBe("idle");
    expect(agent.idleSince).toBeTruthy();
  });

  it("clears idle_since and sets last_activity when transitioning to working", () => {
    db.registerAgent("a-1", "Obs Agent", "🐺", 1);

    db.updateAgentStatus("a-1", "working");
    const working = db.getAgentById("a-1");
    expect(working!.idleSince).toBeNull();
    expect(working!.lastActivity).toBeTruthy();
  });

  it("sets idle_since when transitioning to idle", () => {
    db.registerAgent("a-1", "Obs Agent", "🐺", 1);
    db.updateAgentStatus("a-1", "working");

    db.updateAgentStatus("a-1", "idle");
    const idle = db.getAgentById("a-1");
    expect(idle!.idleSince).toBeTruthy();
    // last_activity should be preserved from when it was working
    expect(idle!.lastActivity).toBeTruthy();
  });

  it("does not overwrite idle_since on repeated idle status updates", () => {
    db.registerAgent("a-1", "Obs Agent", "🐺", 1);

    const first = db.getAgentById("a-1");
    const firstIdleSince = first!.idleSince;

    // Small delay to ensure timestamps differ
    db.updateAgentStatus("a-1", "idle");
    const second = db.getAgentById("a-1");
    expect(second!.idleSince).toBe(firstIdleSince);
  });

  it("touchAgentActivity updates last_activity", () => {
    db.registerAgent("a-1", "Obs Agent", "🐺", 1);
    db.updateAgentStatus("a-1", "working");
    const before = db.getAgentById("a-1");

    db.touchAgentActivity("a-1");
    const after = db.getAgentById("a-1");
    expect(Date.parse(after!.lastActivity!)).toBeGreaterThanOrEqual(
      Date.parse(before!.lastActivity!),
    );
  });
});

describe("ralph_cycles recording", () => {
  let dir: string;
  let db: BrokerDB;

  beforeEach(() => {
    dir = tmpDir();
    db = new BrokerDB(path.join(dir, "cycles.db"));
    db.initialize();
  });

  afterEach(() => {
    db.close();
    cleanup(dir);
  });

  it("records and retrieves ralph cycles", () => {
    const id = db.recordRalphCycle({
      startedAt: "2026-04-01T00:00:00.000Z",
      completedAt: "2026-04-01T00:00:01.000Z",
      durationMs: 1000,
      ghostAgentIds: ["ghost-1"],
      nudgeAgentIds: ["idle-1"],
      idleDrainAgentIds: ["ready-1"],
      stuckAgentIds: [],
      anomalies: ["ghost agents detected: ghost-1"],
      anomalySignature: "ghost agents detected: ghost-1",
      followUpDelivered: true,
      agentCount: 3,
      backlogCount: 2,
    });

    expect(id).toBeGreaterThan(0);

    const cycles = db.getRecentRalphCycles(10);
    expect(cycles).toHaveLength(1);
    expect(cycles[0].ghostAgentIds).toEqual(["ghost-1"]);
    expect(cycles[0].nudgeAgentIds).toEqual(["idle-1"]);
    expect(cycles[0].stuckAgentIds).toEqual([]);
    expect(cycles[0].followUpDelivered).toBe(true);
    expect(cycles[0].durationMs).toBe(1000);
    expect(cycles[0].agentCount).toBe(3);
    expect(cycles[0].backlogCount).toBe(2);
  });

  it("returns cycles in reverse chronological order", () => {
    db.recordRalphCycle({
      startedAt: "2026-04-01T00:00:00.000Z",
      completedAt: "2026-04-01T00:00:01.000Z",
      durationMs: 1000,
      ghostAgentIds: [],
      nudgeAgentIds: [],
      idleDrainAgentIds: [],
      stuckAgentIds: [],
      anomalies: [],
      anomalySignature: "",
      followUpDelivered: false,
      agentCount: 1,
      backlogCount: 0,
    });

    db.recordRalphCycle({
      startedAt: "2026-04-01T00:01:00.000Z",
      completedAt: "2026-04-01T00:01:01.000Z",
      durationMs: 1000,
      ghostAgentIds: ["ghost-2"],
      nudgeAgentIds: [],
      idleDrainAgentIds: [],
      stuckAgentIds: ["stuck-1"],
      anomalies: ["anomaly"],
      anomalySignature: "anomaly",
      followUpDelivered: true,
      agentCount: 2,
      backlogCount: 1,
    });

    const cycles = db.getRecentRalphCycles(10);
    expect(cycles).toHaveLength(2);
    // Most recent first
    expect(cycles[0].startedAt).toBe("2026-04-01T00:01:00.000Z");
    expect(cycles[0].stuckAgentIds).toEqual(["stuck-1"]);
    expect(cycles[1].startedAt).toBe("2026-04-01T00:00:00.000Z");
  });

  it("respects limit parameter", () => {
    for (let i = 0; i < 5; i++) {
      db.recordRalphCycle({
        startedAt: `2026-04-01T00:0${i}:00.000Z`,
        completedAt: `2026-04-01T00:0${i}:01.000Z`,
        durationMs: 1000,
        ghostAgentIds: [],
        nudgeAgentIds: [],
        idleDrainAgentIds: [],
        stuckAgentIds: [],
        anomalies: [],
        anomalySignature: "",
        followUpDelivered: false,
        agentCount: 1,
        backlogCount: 0,
      });
    }

    expect(db.getRecentRalphCycles(3)).toHaveLength(3);
  });
});

describe("broker integration — mesh auth", () => {
  let dir: string;
  let db: BrokerDB;
  let server: BrokerSocketServer;

  beforeEach(async () => {
    dir = tmpDir();
    db = new BrokerDB(path.join(dir, "auth.db"));
    db.initialize();
    server = new BrokerSocketServer(
      db,
      { type: "tcp", host: "127.0.0.1", port: 0 },
      {
        meshSecret: "shared-secret",
        authTimeoutMs: 100,
      },
    );
    await server.start();
  });

  afterEach(async () => {
    await server.stop();
    db.close();
    cleanup(dir);
  });

  it("accepts clients that present the correct mesh secret", async () => {
    const info = server.getConnectInfo();
    if (info.type !== "tcp") throw new Error("Expected TCP");

    const client = new BrokerClient({
      host: info.host,
      port: info.port,
      meshSecret: "shared-secret",
    });
    await client.connect();

    const reg = await client.register("trusted-agent", "🔐");
    expect(reg.agentId).toBeDefined();

    client.close();
  });

  it("rejects clients that do not authenticate before calling broker methods", async () => {
    const info = server.getConnectInfo();
    if (info.type !== "tcp") throw new Error("Expected TCP");

    const client = new BrokerClient({ host: info.host, port: info.port });
    await client.connect();

    await expect(client.register("intruder", "🚫")).rejects.toThrow(
      "Authentication required before calling broker methods.",
    );
    await waitFor(() => !client.isConnected());
  });

  it("rejects clients that present the wrong mesh secret", async () => {
    const info = server.getConnectInfo();
    if (info.type !== "tcp") throw new Error("Expected TCP");

    const client = new BrokerClient({
      host: info.host,
      port: info.port,
      meshSecret: "wrong-secret",
    });

    await expect(client.connect()).rejects.toThrow("Invalid mesh secret.");
    expect(client.isConnected()).toBe(false);
  });
});
