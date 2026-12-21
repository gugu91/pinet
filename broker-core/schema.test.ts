import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { classifyPinetMail } from "./mail-classification.js";
import { BrokerDB, CURRENT_BROKER_SCHEMA_VERSION } from "./schema.js";

function createDb(): { db: BrokerDB; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "broker-core-schema-"));
  const db = new BrokerDB(path.join(dir, "broker.db"));
  db.initialize();
  return { db, dir };
}

function createLegacyV11Db(dbPath: string): void {
  const sqlite = new DatabaseSync(dbPath);
  try {
    sqlite.exec(`
      CREATE TABLE agents (
        id TEXT PRIMARY KEY NOT NULL,
        stable_id TEXT,
        name TEXT NOT NULL,
        emoji TEXT NOT NULL,
        pid INTEGER NOT NULL,
        connected_at TEXT NOT NULL,
        last_seen TEXT NOT NULL,
        last_heartbeat TEXT,
        metadata TEXT,
        status TEXT NOT NULL DEFAULT 'idle',
        disconnected_at TEXT,
        resumable_until TEXT,
        idle_since TEXT,
        last_activity TEXT
      );
      CREATE TABLE threads (
        thread_id TEXT PRIMARY KEY NOT NULL,
        source TEXT NOT NULL,
        channel TEXT NOT NULL,
        owner_agent TEXT,
        owner_binding TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id TEXT NOT NULL,
        source TEXT NOT NULL,
        direction TEXT NOT NULL CHECK(direction IN ('inbound', 'outbound')),
        sender TEXT NOT NULL,
        body TEXT NOT NULL,
        metadata TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE inbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id TEXT NOT NULL,
        message_id INTEGER NOT NULL,
        delivered INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE task_assignments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id TEXT NOT NULL,
        issue_number INTEGER NOT NULL,
        branch TEXT,
        pr_number INTEGER,
        status TEXT NOT NULL DEFAULT 'assigned',
        thread_id TEXT NOT NULL,
        source_message_id INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(issue_number)
      );
      PRAGMA user_version = 11;
    `);
  } finally {
    sqlite.close();
  }
}

function createLegacyV12Db(dbPath: string): void {
  const sqlite = new DatabaseSync(dbPath);
  try {
    sqlite.exec(`
      CREATE TABLE agents (
        id TEXT PRIMARY KEY NOT NULL,
        stable_id TEXT,
        name TEXT NOT NULL,
        emoji TEXT NOT NULL,
        pid INTEGER NOT NULL,
        connected_at TEXT NOT NULL,
        last_seen TEXT NOT NULL,
        last_heartbeat TEXT,
        metadata TEXT,
        status TEXT NOT NULL DEFAULT 'idle',
        disconnected_at TEXT,
        resumable_until TEXT,
        idle_since TEXT,
        last_activity TEXT
      );
      CREATE TABLE threads (
        thread_id TEXT PRIMARY KEY NOT NULL,
        source TEXT NOT NULL,
        channel TEXT NOT NULL,
        owner_agent TEXT,
        owner_binding TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id TEXT NOT NULL,
        source TEXT NOT NULL,
        direction TEXT NOT NULL CHECK(direction IN ('inbound', 'outbound')),
        sender TEXT NOT NULL,
        body TEXT NOT NULL,
        metadata TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE inbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id TEXT NOT NULL,
        message_id INTEGER NOT NULL,
        delivered INTEGER NOT NULL DEFAULT 0,
        read_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE task_assignments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL UNIQUE,
        thread_id TEXT NOT NULL,
        source_message_id INTEGER,
        assigned_agent_id TEXT,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE unrouted_backlog (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        message_id INTEGER NOT NULL UNIQUE,
        reason TEXT NOT NULL,
        status TEXT NOT NULL,
        preferred_agent_id TEXT,
        assigned_agent_id TEXT,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        last_attempt_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      PRAGMA user_version = 12;
    `);
  } finally {
    sqlite.close();
  }
}

describe("BrokerDB message sync identity", () => {
  const cleanupDirs: string[] = [];

  afterEach(() => {
    for (const dir of cleanupDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("migrates v11 databases before creating indexes for newer columns", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "broker-core-schema-"));
    cleanupDirs.push(dir);
    const dbPath = path.join(dir, "broker.db");
    createLegacyV11Db(dbPath);

    const legacy = new DatabaseSync(dbPath);
    try {
      legacy
        .prepare(
          `INSERT INTO threads (thread_id, source, channel, owner_agent, owner_binding, created_at, updated_at)
           VALUES (?, 'slack', ?, NULL, NULL, ?, ?)`,
        )
        .run("123.456", "C123", "2026-04-25T00:00:00.000Z", "2026-04-25T00:00:00.000Z");
      legacy
        .prepare(
          `INSERT INTO messages (thread_id, source, direction, sender, body, metadata, created_at)
           VALUES (?, 'slack', 'inbound', 'U1', 'legacy Slack message', ?, ?)`,
        )
        .run(
          "123.456",
          JSON.stringify({ channel: "C123", timestamp: "123.456" }),
          "2026-04-25T00:00:01.000Z",
        );
      legacy
        .prepare(
          "INSERT INTO inbox (agent_id, message_id, delivered, created_at) VALUES ('agent-1', 1, 0, ?)",
        )
        .run("2026-04-25T00:00:02.000Z");
    } finally {
      legacy.close();
    }

    const db = new BrokerDB(dbPath);
    try {
      db.initialize();
      expect(db.getInbox("agent-1")[0]).toMatchObject({
        entry: { readAt: null },
        message: { externalId: "C123:123.456" },
      });
    } finally {
      db.close();
    }

    const inspect = new DatabaseSync(dbPath);
    try {
      const version = inspect.prepare("PRAGMA user_version").get() as { user_version: number };
      const messageColumns = new Set(
        (inspect.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>).map(
          (row) => row.name,
        ),
      );
      const inboxColumns = new Set(
        (inspect.prepare("PRAGMA table_info(inbox)").all() as Array<{ name: string }>).map(
          (row) => row.name,
        ),
      );
      const threadColumns = new Set(
        (inspect.prepare("PRAGMA table_info(threads)").all() as Array<{ name: string }>).map(
          (row) => row.name,
        ),
      );

      expect(version.user_version).toBe(CURRENT_BROKER_SCHEMA_VERSION);
      expect(messageColumns.has("external_id")).toBe(true);
      expect(messageColumns.has("external_ts")).toBe(true);
      expect(inboxColumns.has("read_at")).toBe(true);
      expect(threadColumns.has("metadata")).toBe(true);
    } finally {
      inspect.close();
    }
  });

  it("migrates v12 message rows before creating sync identity indexes", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "broker-core-schema-"));
    cleanupDirs.push(dir);
    const dbPath = path.join(dir, "broker.db");
    createLegacyV12Db(dbPath);

    const legacy = new DatabaseSync(dbPath);
    try {
      legacy
        .prepare(
          `INSERT INTO threads (thread_id, source, channel, owner_agent, owner_binding, created_at, updated_at)
           VALUES (?, 'slack', ?, NULL, NULL, ?, ?)`,
        )
        .run("123.456", "C123", "2026-04-25T00:00:00.000Z", "2026-04-25T00:00:00.000Z");
      legacy
        .prepare(
          `INSERT INTO messages (thread_id, source, direction, sender, body, metadata, created_at)
           VALUES (?, 'slack', 'inbound', 'U1', 'legacy Slack message', ?, ?)`,
        )
        .run(
          "123.456",
          JSON.stringify({ channel: "C123", timestamp: "123.456" }),
          "2026-04-25T00:00:01.000Z",
        );
      legacy
        .prepare(
          "INSERT INTO inbox (agent_id, message_id, delivered, read_at, created_at) VALUES ('agent-1', 1, 0, NULL, ?)",
        )
        .run("2026-04-25T00:00:02.000Z");
      legacy
        .prepare(
          "INSERT INTO inbox (agent_id, message_id, delivered, read_at, created_at) VALUES ('agent-1', 1, 0, NULL, ?)",
        )
        .run("2026-04-25T00:00:03.000Z");
    } finally {
      legacy.close();
    }

    const db = new BrokerDB(dbPath);
    try {
      db.initialize();
      const migrated = db.insertMessage(
        "123.456",
        "slack",
        "inbound",
        "U1",
        "replayed Slack message",
        ["agent-1", "agent-2"],
        { channel: "C123", timestamp: "123.456" },
      );

      expect(migrated.id).toBe(1);
      expect(migrated.externalId).toBe("C123:123.456");
      expect(db.getInbox("agent-1")).toHaveLength(1);
      expect(db.getInbox("agent-2")).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("consolidates legacy duplicate Slack rows onto one replay identity", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "broker-core-schema-"));
    cleanupDirs.push(dir);
    const dbPath = path.join(dir, "broker.db");
    createLegacyV12Db(dbPath);

    const legacy = new DatabaseSync(dbPath);
    try {
      legacy
        .prepare(
          `INSERT INTO threads (thread_id, source, channel, owner_agent, owner_binding, created_at, updated_at)
           VALUES (?, 'slack', ?, NULL, NULL, ?, ?)`,
        )
        .run("123.456", "C123", "2026-04-25T00:00:00.000Z", "2026-04-25T00:00:00.000Z");
      for (const body of ["legacy Slack message", "duplicate legacy Slack message"]) {
        legacy
          .prepare(
            `INSERT INTO messages (thread_id, source, direction, sender, body, metadata, created_at)
             VALUES (?, 'slack', 'inbound', 'U1', ?, ?, ?)`,
          )
          .run(
            "123.456",
            body,
            JSON.stringify({ channel: "C123", timestamp: "123.456" }),
            "2026-04-25T00:00:01.000Z",
          );
      }
      legacy
        .prepare(
          "INSERT INTO inbox (agent_id, message_id, delivered, read_at, created_at) VALUES ('agent-1', 2, 1, ?, ?)",
        )
        .run("2026-04-25T00:00:02.500Z", "2026-04-25T00:00:02.000Z");
      legacy
        .prepare(
          `INSERT INTO task_assignments (task_id, thread_id, source_message_id, assigned_agent_id, status, created_at, updated_at)
           VALUES ('task-1', '123.456', 2, 'agent-1', 'assigned', ?, ?)`,
        )
        .run("2026-04-25T00:00:03.000Z", "2026-04-25T00:00:03.000Z");
      legacy
        .prepare(
          `INSERT INTO unrouted_backlog (thread_id, channel, message_id, reason, status, attempt_count, created_at, updated_at)
           VALUES ('123.456', 'C123', 1, 'unmatched', 'pending', 1, ?, ?)`,
        )
        .run("2026-04-25T00:00:04.000Z", "2026-04-25T00:00:04.000Z");
      legacy
        .prepare(
          `INSERT INTO unrouted_backlog (thread_id, channel, message_id, reason, status, assigned_agent_id, attempt_count, last_attempt_at, created_at, updated_at)
           VALUES ('123.456', 'C123', 2, 'assigned', 'assigned', 'agent-1', 3, ?, ?, ?)`,
        )
        .run("2026-04-25T00:00:05.000Z", "2026-04-25T00:00:03.500Z", "2026-04-25T00:00:05.000Z");
    } finally {
      legacy.close();
    }

    const db = new BrokerDB(dbPath);
    try {
      db.initialize();
      const replay = db.insertMessage(
        "123.456",
        "slack",
        "inbound",
        "U1",
        "replayed Slack message",
        ["agent-1", "agent-2"],
        { channel: "C123", timestamp: "123.456" },
      );

      expect(replay.id).toBe(1);
      expect(replay.externalId).toBe("C123:123.456");
      expect(db.getInbox("agent-1")).toHaveLength(0);
      expect(db.getInbox("agent-2")).toHaveLength(1);
    } finally {
      db.close();
    }

    const inspect = new DatabaseSync(dbPath);
    try {
      const backlog = inspect
        .prepare("SELECT * FROM unrouted_backlog WHERE message_id = 1")
        .get() as
        | {
            status: string;
            assigned_agent_id: string | null;
            attempt_count: number;
            last_attempt_at: string | null;
          }
        | undefined;
      const duplicateBacklog = inspect
        .prepare("SELECT * FROM unrouted_backlog WHERE message_id = 2")
        .get();
      const inbox = inspect
        .prepare("SELECT read_at FROM inbox WHERE agent_id = 'agent-1' AND message_id = 1")
        .get() as { read_at: string | null } | undefined;

      expect(backlog).toMatchObject({
        status: "assigned",
        assigned_agent_id: "agent-1",
        attempt_count: 3,
        last_attempt_at: "2026-04-25T00:00:05.000Z",
      });
      expect(duplicateBacklog).toBeUndefined();
      expect(inbox?.read_at).toBe("2026-04-25T00:00:02.500Z");
    } finally {
      inspect.close();
    }
  });

  it("persists thread metadata", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    try {
      db.createThread({
        threadId: "thread-metadata",
        source: "slack",
        channel: "C123",
        ownerAgent: null,
        metadata: { slackThreadContext: { channelId: "C_TEAM", teamId: "T1" } },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      expect(db.getThread("thread-metadata")?.metadata).toEqual({
        slackThreadContext: { channelId: "C_TEAM", teamId: "T1" },
      });

      db.updateThread("thread-metadata", { metadata: { migrated: true } });
      expect(db.getThread("thread-metadata")?.metadata).toEqual({ migrated: true });
    } finally {
      db.close();
    }
  });

  it("uses a neutral fallback source when upserting or claiming missing-source threads", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    try {
      db.updateThread("metadata-only", { metadata: { migrated: true } });
      expect(db.getThread("metadata-only")).toMatchObject({
        source: "external",
        channel: "",
        ownerAgent: null,
        metadata: { migrated: true },
      });

      expect(db.claimThread("missing-claim", "agent-neutral")).toBe(true);
      expect(db.getThread("missing-claim")).toMatchObject({
        source: "external",
        channel: "",
        ownerAgent: "agent-neutral",
      });

      expect(db.claimThread("slack-claim", "agent-slack", "slack", "C123")).toBe(true);
      expect(db.getThread("slack-claim")).toMatchObject({
        source: "slack",
        channel: "C123",
        ownerAgent: "agent-slack",
      });
    } finally {
      db.close();
    }
  });

  it("persists PM lane metadata and participants across reopen", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    const dbPath = path.join(dir, "broker.db");

    try {
      db.upsertPinetLane({
        laneId: "issue-detached",
        issueNumber: 123,
        ownerAgentId: "worker-human",
        state: "detached",
        summary: "Human supervised lane.",
      });
      db.upsertPinetLane({
        laneId: "issue-688",
        name: "Issue #688 PM lane",
        task: "Coordinate follower delegation metadata",
        issueNumber: 688,
        threadId: "a2a:broker:pm",
        ownerAgentId: "worker-pm",
        implementationLeadAgentId: "worker-lead",
        pmMode: true,
        state: "active",
        summary: "PM mode enabled after maintainer consent.",
        metadata: { consent: "maintainer", source: "broker-thread" },
      });
      db.setPinetLaneParticipant({
        laneId: "issue-688",
        agentId: "worker-pm",
        role: "pm",
        status: "coordinating",
        summary: "Owns status, blockers, and second-pass review.",
      });
      db.setPinetLaneParticipant({
        laneId: "issue-688",
        agentId: "worker-lead",
        role: "lead",
        status: "implementing",
        metadata: { worktree: ".worktrees/fix-lane-metadata-688" },
      });

      const [lane] = db.listPinetLanes();
      expect(db.listPinetLanes().map((entry) => entry.laneId)).not.toContain("issue-detached");
      expect(db.listPinetLanes({ state: "detached" })[0]).toMatchObject({
        laneId: "issue-detached",
        state: "detached",
      });
      expect(lane).toMatchObject({
        laneId: "issue-688",
        ownerAgentId: "worker-pm",
        implementationLeadAgentId: "worker-lead",
        pmMode: true,
        state: "active",
        issueNumber: 688,
        metadata: { consent: "maintainer", source: "broker-thread" },
      });
      expect(lane.participants).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ agentId: "worker-pm", role: "pm" }),
          expect.objectContaining({ agentId: "worker-lead", role: "lead" }),
        ]),
      );
    } finally {
      db.close();
    }

    const reopened = new BrokerDB(dbPath);
    try {
      reopened.initialize();
      expect(reopened.listPinetLanes({ ownerAgentId: "worker-pm" })[0]).toMatchObject({
        laneId: "issue-688",
        pmMode: true,
        participants: expect.arrayContaining([
          expect.objectContaining({ agentId: "worker-pm", role: "pm" }),
        ]),
      });
    } finally {
      reopened.close();
    }
  });

  it("clears nullable lane and participant fields explicitly", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);

    try {
      db.upsertPinetLane({
        laneId: "issue-clear",
        issueNumber: 688,
        prNumber: 689,
        threadId: "a2a:broker:pm",
        ownerAgentId: "worker-pm",
        implementationLeadAgentId: "worker-lead",
        summary: "stale summary",
        metadata: { stale: true },
      });
      db.setPinetLaneParticipant({
        laneId: "issue-clear",
        agentId: "worker-pm",
        role: "pm",
        status: "coordinating",
        summary: "stale participant summary",
        metadata: { stale: true },
      });

      const cleared = db.upsertPinetLane({
        laneId: "issue-clear",
        prNumber: null,
        threadId: null,
        ownerAgentId: null,
        implementationLeadAgentId: null,
        summary: null,
        metadata: null,
      });
      const clearedParticipant = db.setPinetLaneParticipant({
        laneId: "issue-clear",
        agentId: "worker-pm",
        role: "observer",
        status: null,
        summary: null,
        metadata: null,
      });

      expect(cleared).toMatchObject({
        issueNumber: 688,
        prNumber: null,
        threadId: null,
        ownerAgentId: null,
        implementationLeadAgentId: null,
        summary: null,
        metadata: null,
      });
      expect(clearedParticipant).toMatchObject({
        role: "observer",
        status: null,
        summary: null,
        metadata: null,
      });
    } finally {
      db.close();
    }
  });

  it("rejects invalid lane states and participant roles on writes", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);

    try {
      expect(() =>
        db.upsertPinetLane({
          laneId: "issue-invalid",
          state: "bogus" as never,
        }),
      ).toThrow("Invalid Pinet lane state");
      db.upsertPinetLane({ laneId: "issue-invalid" });
      expect(() =>
        db.setPinetLaneParticipant({
          laneId: "issue-invalid",
          agentId: "worker-1",
          role: "helper" as never,
        }),
      ).toThrow("Invalid Pinet lane role");
    } finally {
      db.close();
    }
  });

  it("deduplicates Slack messages by channel timestamp while preserving inbox recipients", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    try {
      db.createThread("123.456", "slack", "C123", null);

      const first = db.insertMessage(
        "123.456",
        "slack",
        "inbound",
        "U1",
        "hello from Slack",
        ["agent-1"],
        { channel: "C123", timestamp: "123.456", eventId: "Ev1" },
      );
      const replay = db.insertMessage(
        "123.456",
        "slack",
        "inbound",
        "U1",
        "hello from Slack replay",
        ["agent-1", "agent-2"],
        { channel: "C123", timestamp: "123.456", eventId: "Ev1-replay" },
      );

      expect(replay.id).toBe(first.id);
      expect(first.externalId).toBe("C123:123.456");
      expect(first.externalTs).toBe("123.456");
      expect(db.getInbox("agent-1")).toHaveLength(1);
      expect(db.getInbox("agent-2")).toHaveLength(1);
      expect(db.getInbox("agent-2")[0].message.id).toBe(first.id);
    } finally {
      db.close();
    }
  });

  it("deduplicates non-Slack transport messages by neutral transport identity", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    try {
      db.createThread("chat:alice", "imessage", "chat:alice", null);

      const first = db.insertMessage(
        "chat:alice",
        "imessage",
        "inbound",
        "+15551234567",
        "hello from iMessage",
        ["agent-1"],
        { transportChannelId: "chat:alice", transportTimestamp: "msg-1" },
      );
      const replay = db.insertMessage(
        "chat:alice",
        "imessage",
        "inbound",
        "+15551234567",
        "hello from iMessage replay",
        ["agent-1", "agent-2"],
        { transportChannelId: "chat:alice", transportTimestamp: "msg-1" },
      );

      expect(replay.id).toBe(first.id);
      expect(first.externalId).toBe("chat:alice:msg-1");
      expect(first.externalTs).toBe("msg-1");
      expect(db.getInbox("agent-1")).toHaveLength(1);
      expect(db.getInbox("agent-2")).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("scopes timestamp-only transport identities by thread", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    try {
      db.createThread("chat:alice", "imessage", "chat:alice", null);
      db.createThread("chat:bob", "imessage", "chat:bob", null);

      const alice = db.insertMessage(
        "chat:alice",
        "imessage",
        "inbound",
        "+15551234567",
        "hello from Alice",
        ["agent-1"],
        { timestamp: "msg-1" },
      );
      const bob = db.insertMessage(
        "chat:bob",
        "imessage",
        "inbound",
        "+15557654321",
        "hello from Bob",
        ["agent-2"],
        { timestamp: "msg-1" },
      );

      expect(bob.id).not.toBe(alice.id);
      expect(alice.externalId).toBe("chat:alice:msg-1");
      expect(bob.externalId).toBe("chat:bob:msg-1");
      expect(db.getInbox("agent-1")).toHaveLength(1);
      expect(db.getInbox("agent-2")).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("stamps queued unrouted Slack backlog mail with an explicit class", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);

    try {
      const backlog = db.queueUnroutedMessage({
        source: "slack",
        threadId: "123.456",
        channel: "C123",
        userId: "U1",
        userName: "User One",
        text: "Please handle issue #608 and report blockers immediately.",
        timestamp: "123.456",
      });
      db.assignBacklogEntry(backlog.id, "agent-1");

      const read = db.readInbox("agent-1", { markRead: false });
      expect(read.messages[0].message.metadata).toMatchObject({
        channel: "C123",
        userId: "U1",
        timestamp: "123.456",
        pinetMailClass: "steering",
        threadAffinityOwnerAgentId: "agent-1",
      });
    } finally {
      db.close();
    }
  });

  it("does not reopen assigned backlog when a Slack message replay is queued unrouted", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);

    try {
      const message = {
        source: "slack",
        threadId: "123.456",
        channel: "C123",
        userId: "U1",
        userName: "User One",
        text: "hello",
        timestamp: "123.456",
        metadata: { channel: "C123", timestamp: "123.456" },
      };
      const backlog = db.queueUnroutedMessage(message);
      const assigned = db.assignBacklogEntry(backlog.id, "agent-1");
      expect(assigned).toMatchObject({ status: "assigned", assignedAgentId: "agent-1" });

      const replay = db.queueUnroutedMessage({ ...message, text: "hello replay" });

      expect(replay.id).toBe(backlog.id);
      expect(replay).toMatchObject({ status: "assigned", assignedAgentId: "agent-1" });
      expect(db.getPendingBacklog()).toHaveLength(0);
      expect(db.getThread("123.456")?.ownerAgent).toBe("agent-1");
    } finally {
      db.close();
    }
  });

  it("drops stale Slack backlog assignments when ownership changes before delivery", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);

    try {
      const backlog = db.queueUnroutedMessage({
        source: "slack",
        threadId: "123.456",
        channel: "C123",
        userId: "U1",
        userName: "User One",
        text: "hello from backlog",
        timestamp: "123.456",
        metadata: { channel: "C123", timestamp: "123.456" },
      });
      const assigned = db.assignBacklogEntry(backlog.id, "agent-1");
      expect(assigned).toMatchObject({ status: "assigned", assignedAgentId: "agent-1" });

      db.updateThread("123.456", { ownerAgent: "agent-2" });

      expect(db.getInbox("agent-1")).toHaveLength(0);
      const read = db.readInbox("agent-1", { markRead: false });
      expect(read.messages).toEqual([]);
      expect(read.unreadCountBefore).toBe(0);
      expect(read.unreadThreads).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("does not re-enqueue replayed Slack messages after delivery", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);

    try {
      const first = db.insertMessage("123.456", "slack", "inbound", "U1", "hello", ["agent-1"], {
        channel: "C123",
        timestamp: "123.456",
      });
      db.markDelivered([db.getInbox("agent-1")[0]!.entry.id]);

      const replay = db.insertMessage(
        "123.456",
        "slack",
        "inbound",
        "U1",
        "replayed hello",
        ["agent-1", "agent-2"],
        { channel: "C123", timestamp: "123.456" },
      );

      expect(replay.id).toBe(first.id);
      expect(db.getInbox("agent-1")).toHaveLength(0);
      expect(db.getInbox("agent-2")).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("skips stale persisted Slack inbox rows during worker replay", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    try {
      const staleTimestamp = String((Date.now() - 15 * 60 * 1000 - 1_000) / 1000);
      db.createThread("thread-stale", "slack", "C123", "agent-a");
      db.queueMessage("agent-a", {
        source: "slack",
        threadId: "thread-stale",
        channel: "C123",
        userId: "U1",
        text: "old Slack reply",
        timestamp: staleTimestamp,
      });

      expect(db.getInbox("agent-a")).toEqual([]);
      expect(db.getUnreadInboxCount("agent-a")).toBe(0);
      expect(db.readInbox("agent-a", { markRead: false }).messages).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("keeps fresh persisted Slack inbox rows during worker replay", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    try {
      const freshTimestamp = String((Date.now() - 14 * 60 * 1000) / 1000);
      db.createThread("thread-fresh", "slack", "C123", "agent-a");
      db.queueMessage("agent-a", {
        source: "slack",
        threadId: "thread-fresh",
        channel: "C123",
        userId: "U1",
        text: "fresh Slack reply",
        timestamp: freshTimestamp,
      });

      const inbox = db.getInbox("agent-a");
      expect(inbox).toHaveLength(1);
      expect(inbox[0].message.body).toBe("fresh Slack reply");
    } finally {
      db.close();
    }
  });

  it("drops stale persisted Slack backlog before reassignment", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    try {
      const staleTimestamp = String((Date.now() - 15 * 60 * 1000 - 1_000) / 1000);
      const backlog = db.queueUnroutedMessage({
        source: "slack",
        threadId: "thread-backlog-stale",
        channel: "C123",
        userId: "U1",
        userName: "User One",
        text: "old backlog Slack reply",
        timestamp: staleTimestamp,
      });

      expect(db.getPendingBacklog()).toEqual([]);
      expect(db.assignBacklogEntry(backlog.id, "agent-a")).toBeNull();
      expect(db.getBacklogCount("pending")).toBe(0);
      expect(db.getBacklogCount("dropped")).toBe(1);
    } finally {
      db.close();
    }
  });

  it("does not drop non-Slack persisted inbox rows with old timestamps", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    try {
      const staleTimestamp = String((Date.now() - 15 * 60 * 1000 - 1_000) / 1000);
      db.createThread("a2a:sender:agent-a", "agent", "", "agent-a");
      db.queueMessage("agent-a", {
        source: "agent",
        threadId: "a2a:sender:agent-a",
        channel: "",
        userId: "sender",
        text: "old A2A message",
        timestamp: staleTimestamp,
        metadata: { a2a: true },
      });

      const inbox = db.getInbox("agent-a");
      expect(inbox).toHaveLength(1);
      expect(inbox[0].message.body).toBe("old A2A message");
    } finally {
      db.close();
    }
  });

  it("does not requeue stale Slack inbox rows into backlog", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    try {
      const staleTimestamp = String((Date.now() - 15 * 60 * 1000 - 1_000) / 1000);
      db.createThread("thread-requeue-stale", "slack", "C123", "agent-a");
      db.queueMessage("agent-a", {
        source: "slack",
        threadId: "thread-requeue-stale",
        channel: "C123",
        userId: "U1",
        text: "old Slack reply before disconnect",
        timestamp: staleTimestamp,
      });

      expect(db.requeueUndeliveredMessages("agent-a")).toBe(0);
      expect(db.getPendingBacklog()).toEqual([]);
      expect(db.getUnreadInboxCount("agent-a")).toBe(0);
    } finally {
      db.close();
    }
  });

  it("stamps worker-routed Slack inbox mail with an explicit class", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    try {
      db.createThread("thread-a", "slack", "C123", "agent-a");
      db.queueMessage("agent-a", {
        source: "slack",
        threadId: "thread-a",
        channel: "C123",
        userId: "U1",
        text: "Task: handle issue #608. ACK/work/ask/report.",
        timestamp: "123.456",
      });

      const read = db.readInbox("agent-a", { markRead: false });
      expect(read.messages[0].message.metadata).toMatchObject({
        channel: "C123",
        userId: "U1",
        timestamp: "123.456",
        threadAffinityOwnerAgentId: "agent-a",
        pinetMailClass: "steering",
      });
    } finally {
      db.close();
    }
  });

  it("scopes explicit thread reads to the requesting agent's inbox rows", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    try {
      db.createThread("a2a:broker:agent-a", "agent", "", "broker");
      db.createThread("a2a:broker:agent-b", "agent", "", "broker");
      db.insertMessage("a2a:broker:agent-a", "agent", "inbound", "broker", "private for A", [
        "agent-a",
      ]);
      const privateForB = db.insertMessage(
        "a2a:broker:agent-b",
        "agent",
        "inbound",
        "broker",
        "private for B",
        ["agent-b"],
      );

      const crossRead = db.readInbox("agent-a", {
        threadId: "a2a:broker:agent-b",
        unreadOnly: false,
        markRead: true,
      });

      expect(crossRead.messages).toEqual([]);
      expect(crossRead.markedReadIds).toEqual([]);
      expect(crossRead.unreadCountBefore).toBe(1);
      expect(crossRead.unreadCountAfter).toBe(1);

      const ownerRead = db.readInbox("agent-b", {
        threadId: "a2a:broker:agent-b",
        markRead: false,
      });
      expect(ownerRead.messages).toHaveLength(1);
      expect(ownerRead.messages[0].message.id).toBe(privateForB.id);
      expect(ownerRead.messages[0].message.body).toBe("private for B");
      expect(ownerRead.unreadCountBefore).toBe(1);
    } finally {
      db.close();
    }
  });

  it("preserves explicit Slack mail class metadata when queueing inbound mail", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    try {
      db.createThread("thread-a", "slack", "C123", "agent-a");
      db.queueMessage("agent-a", {
        source: "slack",
        threadId: "thread-a",
        channel: "C123",
        userId: "U1",
        text: "Task: handle this now. ACK/work/ask/report.",
        timestamp: "123.456",
        metadata: { pinetMailClass: "maintenance_context" },
      });

      const read = db.readInbox("agent-a", { markRead: false });
      expect(read.messages[0].message.metadata).toMatchObject({
        pinetMailClass: "maintenance_context",
      });
      expect(
        classifyPinetMail({
          source: read.messages[0].message.source,
          threadId: read.messages[0].message.threadId,
          sender: read.messages[0].message.sender,
          body: read.messages[0].message.body,
          metadata: read.messages[0].message.metadata,
        }).class,
      ).toBe("maintenance_context");
    } finally {
      db.close();
    }
  });

  it("drops stale Slack inbox rows when thread ownership changed before delivery", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    try {
      db.createThread("thread-a", "slack", "C123", "agent-a");
      db.queueMessage("agent-a", {
        source: "slack",
        threadId: "thread-a",
        channel: "C123",
        userId: "U1",
        text: "new reply in thread A",
        timestamp: "123.456",
      });
      db.queueMessage("agent-b", {
        source: "slack",
        threadId: "thread-a",
        channel: "C123",
        userId: "U1",
        text: "new reply in thread A fanout",
        timestamp: "123.457",
      });

      expect(db.getInbox("agent-a")).toHaveLength(1);
      expect(db.getInbox("agent-b")).toHaveLength(0);
      expect(db.getUnreadInboxCount("agent-b")).toBe(0);
    } finally {
      db.close();
    }
  });

  it("stores delivered Slack inbox rows as unread durable mail without pending runtime delivery", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    try {
      db.createThread("thread-a", "slack", "C123", "broker");
      const first = db.queueDeliveredMessage("broker", {
        source: "slack",
        threadId: "thread-a",
        channel: "C123",
        userId: "U1",
        text: "durable self-handled Slack mail",
        timestamp: "123.456",
      });
      const replay = db.queueDeliveredMessage("broker", {
        source: "slack",
        threadId: "thread-a",
        channel: "C123",
        userId: "U1",
        text: "durable self-handled Slack mail replay",
        timestamp: "123.456",
      });

      expect(first.freshDelivery).toBe(true);
      expect(replay.freshDelivery).toBe(false);
      expect(replay.message.id).toBe(first.message.id);
      expect(db.getInbox("broker")).toHaveLength(0);
      expect(db.getUnreadInboxCount("broker")).toBe(1);

      const read = db.readInbox("broker", { markRead: false });
      expect(read.messages).toHaveLength(1);
      expect(read.messages[0].message.id).toBe(first.message.id);
      expect(read.messages[0].entry.delivered).toBe(true);
      expect(read.messages[0].message.metadata).toMatchObject({
        channel: "C123",
        userId: "U1",
        timestamp: "123.456",
        threadAffinityOwnerAgentId: "broker",
        pinetMailClass: "fwup",
      });
    } finally {
      db.close();
    }
  });

  it("transfers unread Slack inbox rows and affinity metadata with thread ownership", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    try {
      db.createThread("thread-a", "slack", "C123", "agent-a");
      db.queueMessage("agent-a", {
        source: "slack",
        threadId: "thread-a",
        channel: "C123",
        userId: "U1",
        text: "reply queued before transfer",
        timestamp: "123.789",
      });

      const transfer = db.transferThreadOwnership("thread-a", "agent-b");

      expect(transfer).toEqual({ reassignedInboxCount: 1, updatedMessageCount: 1 });
      expect(db.getThread("thread-a")).toMatchObject({
        ownerAgent: "agent-b",
        ownerBinding: "explicit",
      });
      expect(db.readInbox("agent-a", { markRead: false }).messages).toEqual([]);

      const read = db.readInbox("agent-b", { markRead: false });
      expect(read.messages).toHaveLength(1);
      expect(read.messages[0].message.body).toBe("reply queued before transfer");
      expect(read.messages[0].message.metadata).toMatchObject({
        threadAffinityOwnerAgentId: "agent-b",
      });
      expect(read.unreadCountBefore).toBe(1);
    } finally {
      db.close();
    }
  });

  it("stamps post-transfer Slack follow-ups with the new thread owner", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    try {
      db.createThread("thread-a", "slack", "C123", "agent-a");
      db.transferThreadOwnership("thread-a", "agent-b");

      db.queueMessage("agent-b", {
        source: "slack",
        threadId: "thread-a",
        channel: "C123",
        userId: "U1",
        text: "reply after transfer",
        timestamp: "124.000",
      });

      const read = db.readInbox("agent-b", { markRead: false });
      expect(read.messages).toHaveLength(1);
      expect(read.messages[0].message.body).toBe("reply after transfer");
      expect(read.messages[0].message.metadata).toMatchObject({
        threadAffinityOwnerAgentId: "agent-b",
      });
      expect(db.getPendingInboxCount("agent-b")).toBe(1);
    } finally {
      db.close();
    }
  });

  it("revalidates stale queued Slack rows on read when the owner changes", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    try {
      db.createThread("thread-a", "slack", "C123", "agent-a");
      db.queueMessage("agent-a", {
        source: "slack",
        threadId: "thread-a",
        channel: "C123",
        userId: "U1",
        text: "reply queued before retarget",
        timestamp: "123.789",
      });
      db.updateThread("thread-a", { ownerAgent: "agent-b" });

      expect(db.getPendingInboxCount("agent-a")).toBe(0);

      const read = db.readInbox("agent-a", { markRead: false });

      expect(read.messages).toEqual([]);
      expect(read.unreadCountBefore).toBe(0);
      expect(read.unreadThreads).toEqual([]);
      expect(db.getInbox("agent-a")).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it("applies thread-affinity pruning to non-Slack transport inbox rows", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    try {
      db.createThread("chat:alice", "imessage", "chat:alice", "agent-a");
      db.queueMessage("agent-a", {
        source: "imessage",
        threadId: "chat:alice",
        channel: "chat:alice",
        userId: "+15551234567",
        text: "new reply in chat",
        timestamp: "msg-1",
      });
      db.queueMessage("agent-b", {
        source: "imessage",
        threadId: "chat:alice",
        channel: "chat:alice",
        userId: "+15551234567",
        text: "new reply in chat fanout",
        timestamp: "msg-2",
      });

      expect(db.getInbox("agent-a")).toHaveLength(1);
      expect(db.getInbox("agent-b")).toHaveLength(0);
      expect(db.getUnreadInboxCount("agent-b")).toBe(0);
    } finally {
      db.close();
    }
  });

  it("does not apply Slack thread-affinity pruning to agent-to-agent inbox rows", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    try {
      db.createThread("a2a:one:two", "agent", "", "one");
      db.insertMessage("a2a:one:two", "agent", "inbound", "one", "same", ["two"]);

      expect(db.getInbox("two")).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("does not deduplicate messages without a transport identity", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    try {
      db.createThread("a2a:one:two", "agent", "", null);

      const first = db.insertMessage("a2a:one:two", "agent", "inbound", "one", "same", ["two"]);
      const second = db.insertMessage("a2a:one:two", "agent", "inbound", "one", "same", ["two"]);

      expect(second.id).not.toBe(first.id);
      expect(db.getInbox("two")).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  it("reclassifies the original Slack message with a neutral reaction steering reason", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    try {
      db.createThread("111.222", "slack", "C123", "agent-a");
      const original = db.insertMessage(
        "111.222",
        "slack",
        "inbound",
        "U_TARGET",
        "Please keep an eye on this later.",
        ["agent-a"],
        { channel: "C123", timestamp: "111.333", userId: "U_TARGET" },
      );

      db.queueMessage("agent-a", {
        source: "slack",
        threadId: "111.222",
        channel: "C123",
        userId: "U_REACTOR",
        userName: "Alice",
        text: "Reaction trigger from Slack: arrow-up",
        timestamp: "999.000",
        metadata: {
          reactionTrigger: true,
          reactionName: "arrow_up",
          reactionAction: "steer",
          reactorUserId: "U_REACTOR",
          reactorName: "Alice",
          reactionEventTs: "999.000",
          referencedSource: "slack",
          referencedChannel: "C123",
          referencedThreadTs: "111.222",
          referencedMessageTs: "111.333",
          referencedExternalId: "C123:111.333",
        },
      });

      const read = db.readInbox("agent-a", { markRead: false });
      const reclassified = read.messages.find((item) => item.message.id === original.id)?.message;
      expect(reclassified?.metadata).toMatchObject({
        pinet_mail_class: "steering",
        pinet_mail_class_reason: "reaction_steer",
      });
      expect(reclassified?.metadata?.pinet_mail_class_audit).toEqual([
        expect.objectContaining({
          class: "steering",
          reason: "reaction_steer",
          reactionName: "arrow_up",
          reactorUserId: "U_REACTOR",
          reactorName: "Alice",
          reactionEventTs: "999.000",
          referencedThreadId: "111.222",
          referencedMessageTs: "111.333",
        }),
      ]);
      expect(
        classifyPinetMail({
          source: reclassified?.source,
          threadId: reclassified?.threadId,
          sender: reclassified?.sender,
          body: reclassified?.body,
          metadata: reclassified?.metadata,
        }).class,
      ).toBe("steering");
    } finally {
      db.close();
    }
  });

  it("does not redeliver read referenced Slack mail when arrow-up would make it steering", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    try {
      db.createThread("111.222", "slack", "C123", "agent-a");
      const original = db.insertMessage(
        "111.222",
        "slack",
        "inbound",
        "U_TARGET",
        "This was already handled before escalation.",
        ["agent-a"],
        { channel: "C123", timestamp: "111.333", userId: "U_TARGET" },
      );
      const originalInboxId = db.getInbox("agent-a")[0]!.entry.id;
      db.markDelivered([originalInboxId], "agent-a");
      db.markRead([originalInboxId], "agent-a");
      expect(db.readInbox("agent-a", { markRead: false }).messages).toHaveLength(0);

      db.queueMessage("agent-a", {
        source: "slack",
        threadId: "111.222",
        channel: "C123",
        userId: "U_REACTOR",
        userName: "Alice",
        text: "Reaction trigger from Slack: arrow-up",
        timestamp: "999.000",
        metadata: {
          reactionTrigger: true,
          reactionName: "arrow_up",
          reactionAction: "steer",
          reactorUserId: "U_REACTOR",
          referencedSource: "slack",
          referencedExternalId: "C123:111.333",
        },
      });

      const read = db.readInbox("agent-a", { markRead: false });
      expect(read.messages.find((item) => item.message.id === original.id)).toBeUndefined();
      expect(db.getMessagesByIds([original.id])[0]?.metadata ?? {}).not.toHaveProperty(
        "pinet_mail_class",
      );
      expect(db.getPendingInboxCount("agent-a")).toBe(1);
    } finally {
      db.close();
    }
  });

  it("redelivers steering reactions only to the current owner after ownership changes", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    try {
      db.createThread("222.222", "slack", "C222", "agent-a");
      const original = db.insertMessage(
        "222.222",
        "slack",
        "inbound",
        "U_TARGET",
        "The current owner should get this after escalation.",
        ["agent-a"],
        { channel: "C222", timestamp: "222.333", userId: "U_TARGET" },
      );
      db.transferThreadOwnership("222.222", "agent-b");

      db.queueMessage("agent-b", {
        source: "slack",
        threadId: "222.222",
        channel: "C222",
        userId: "U_REACTOR",
        text: "Reaction trigger from Slack: arrow-up",
        timestamp: "999.222",
        metadata: {
          reactionTrigger: true,
          reactionName: "arrow_up",
          reactionAction: "steer",
          referencedSource: "slack",
          referencedExternalId: "C222:222.333",
        },
      });

      expect(
        db
          .readInbox("agent-a", { markRead: false })
          .messages.find((item) => item.message.id === original.id),
      ).toBeUndefined();
      expect(
        db
          .readInbox("agent-b", { markRead: false })
          .messages.find((item) => item.message.id === original.id)?.entry,
      ).toMatchObject({ delivered: false, readAt: null });
    } finally {
      db.close();
    }
  });

  it("uses reaction action rather than emoji name for steering redelivery", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    try {
      db.createThread("333.000", "slack", "C333", "agent-a");
      const original = db.insertMessage(
        "333.000",
        "slack",
        "inbound",
        "U_TARGET",
        "Escalate only for configured steer actions.",
        ["agent-a"],
        { channel: "C333", timestamp: "333.111", userId: "U_TARGET" },
      );
      const originalInboxId = db.getInbox("agent-a")[0]!.entry.id;
      db.markDelivered([originalInboxId], "agent-a");

      db.queueMessage("agent-a", {
        source: "slack",
        threadId: "333.000",
        channel: "C333",
        userId: "U_REACTOR",
        text: "Reaction trigger from Slack: custom steer",
        timestamp: "999.333",
        metadata: {
          reactionTrigger: true,
          reactionName: "eyes",
          reactionAction: "steer",
          referencedSource: "slack",
          referencedExternalId: "C333:333.111",
        },
      });

      expect(
        db
          .readInbox("agent-a", { markRead: false })
          .messages.find((item) => item.message.id === original.id)?.message.metadata,
      ).toMatchObject({ pinet_mail_class: "steering" });
    } finally {
      db.close();
    }
  });

  it("does not redeliver arrow-up reactions remapped away from steer", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    try {
      db.createThread("444.000", "slack", "C444", "agent-a");
      const original = db.insertMessage(
        "444.000",
        "slack",
        "inbound",
        "U_TARGET",
        "Do not escalate when arrow-up is remapped.",
        ["agent-a"],
        { channel: "C444", timestamp: "444.111", userId: "U_TARGET" },
      );
      const originalInboxId = db.getInbox("agent-a")[0]!.entry.id;
      db.markDelivered([originalInboxId], "agent-a");
      db.markRead([originalInboxId], "agent-a");

      db.queueMessage("agent-a", {
        source: "slack",
        threadId: "444.000",
        channel: "C444",
        userId: "U_REACTOR",
        text: "Reaction trigger from Slack: remapped arrow-up",
        timestamp: "999.444",
        metadata: {
          reactionTrigger: true,
          reactionName: "arrow_up",
          reactionAction: "review",
          referencedSource: "slack",
          referencedExternalId: "C444:444.111",
        },
      });

      const read = db.readInbox("agent-a", { markRead: false });
      expect(read.messages.find((item) => item.message.id === original.id)).toBeUndefined();
      expect(db.getMessagesByIds([original.id])[0]?.metadata ?? {}).not.toHaveProperty(
        "pinet_mail_class",
      );
    } finally {
      db.close();
    }
  });

  it("reclassifies delivered durable Slack mail from arrow-up reactions", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    try {
      db.createThread("222.000", "slack", "C999", "broker");
      const original = db.queueDeliveredMessage("broker", {
        source: "slack",
        threadId: "222.000",
        channel: "C999",
        userId: "U_TARGET",
        text: "Escalate this only if someone reacts upward.",
        timestamp: "222.111",
      });

      const reaction = db.queueDeliveredMessage("broker", {
        source: "slack",
        threadId: "222.000",
        channel: "C999",
        userId: "U_REACTOR",
        userName: "Alice",
        text: "Reaction trigger from Slack: arrow-up",
        timestamp: "999.111",
        metadata: {
          reactionTrigger: true,
          reactionName: "arrow_up",
          reactionAction: "steer",
          reactorUserId: "U_REACTOR",
          referencedSource: "slack",
          referencedExternalId: "C999:222.111",
        },
      });

      expect(reaction.freshDelivery).toBe(true);
      const read = db.readInbox("broker", { markRead: false });
      const reclassified = read.messages.find(
        (item) => item.message.id === original.message.id,
      )?.message;
      expect(reclassified?.metadata).toMatchObject({ pinet_mail_class: "steering" });
      expect(
        classifyPinetMail({
          source: reclassified?.source,
          threadId: reclassified?.threadId,
          sender: reclassified?.sender,
          body: reclassified?.body,
          metadata: reclassified?.metadata,
        }).class,
      ).toBe("steering");
    } finally {
      db.close();
    }
  });

  it("does not reclassify referenced Slack messages for non-arrow reaction mail", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    try {
      db.createThread("111.222", "slack", "C123", "agent-a");
      const original = db.insertMessage(
        "111.222",
        "slack",
        "inbound",
        "U_TARGET",
        "Ordinary follow-up context.",
        ["agent-a"],
        { channel: "C123", timestamp: "111.333", userId: "U_TARGET" },
      );

      db.queueMessage("agent-a", {
        source: "slack",
        threadId: "111.222",
        channel: "C123",
        userId: "U_REACTOR",
        userName: "Alice",
        text: "Reaction trigger from Slack: review",
        timestamp: "999.000",
        metadata: {
          reactionTrigger: true,
          reactionName: "eyes",
          reactionAction: "review",
          referencedSource: "slack",
          referencedExternalId: "C123:111.333",
        },
      });

      const read = db.readInbox("agent-a", { markRead: false });
      const unchanged = read.messages.find((item) => item.message.id === original.id)?.message;
      expect(unchanged?.metadata).not.toHaveProperty("pinet_mail_class");
      expect(
        classifyPinetMail({
          source: unchanged?.source,
          threadId: unchanged?.threadId,
          sender: unchanged?.sender,
          body: unchanged?.body,
          metadata: unchanged?.metadata,
        }).class,
      ).toBe("fwup");
    } finally {
      db.close();
    }
  });

  it("prioritizes steering mail for unread reads and thread summaries", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    try {
      db.createThread("thread-fwup", "agent", "", null);
      db.createThread("thread-steering", "agent", "", null);
      db.insertMessage(
        "thread-fwup",
        "agent",
        "inbound",
        "broker",
        "Ordinary status follow-up.",
        ["worker"],
        { pinet_mail_class: "fwup" },
      );
      const steering = db.insertMessage(
        "thread-steering",
        "agent",
        "inbound",
        "broker",
        "Escalated operator instruction.",
        ["worker"],
        { pinet_mail_class: "steering" },
      );
      db.insertMessage(
        "thread-steering",
        "agent",
        "inbound",
        "broker",
        "Context-only note.",
        ["worker"],
        { pinet_mail_class: "maintenance_context" },
      );

      const read = db.readInbox("worker", { limit: 1, markRead: false });
      expect(read.messages).toHaveLength(1);
      expect(read.messages[0].message.id).toBe(steering.id);
      expect(read.unreadThreads[0]).toMatchObject({
        threadId: "thread-steering",
        highestMailClass: "steering",
        mailClassCounts: { steering: 1, fwup: 0, maintenance_context: 1 },
      });
      expect(read.unreadThreads[1]).toMatchObject({
        threadId: "thread-fwup",
        highestMailClass: "fwup",
        mailClassCounts: { steering: 0, fwup: 1, maintenance_context: 0 },
      });
    } finally {
      db.close();
    }
  });

  it("migrates an existing v24 broker database to document schema v25", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    const dbPath = path.join(dir, "broker.db");
    db.createThread("existing-thread", "slack", "C123", "agent-1");
    db.close();

    const legacy = new DatabaseSync(dbPath);
    try {
      legacy.exec(`
        DROP TABLE document_subscriptions;
        DROP TABLE document_aliases;
        DROP TABLE documents;
        PRAGMA user_version = 24;
      `);
    } finally {
      legacy.close();
    }

    const upgraded = new BrokerDB(dbPath);
    try {
      upgraded.initialize();
      expect(upgraded.getThread("existing-thread")).toMatchObject({ ownerAgent: "agent-1" });
      expect(upgraded.getDocument("doc:missing")).toBeNull();
      upgraded.upsertDocument({
        documentId: "doc:git-file:migrated",
        kind: "git_file",
        title: "README.md",
        ownerAgent: "agent-1",
        ownerBinding: "explicit",
        metadata: null,
      });
      expect(upgraded.getDocument("doc:git-file:migrated")?.title).toBe("README.md");
    } finally {
      upgraded.close();
    }

    const versionDb = new DatabaseSync(dbPath);
    try {
      const version = versionDb.prepare("PRAGMA user_version").get() as {
        user_version?: number;
      };
      expect(version.user_version).toBe(CURRENT_BROKER_SCHEMA_VERSION);
    } finally {
      versionDb.close();
    }
  });

  it("adds the departed_at agent column when migrating a v25 broker database", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    const dbPath = path.join(dir, "broker.db");
    db.close();

    const legacy = new DatabaseSync(dbPath);
    try {
      legacy.exec(`
        ALTER TABLE agents DROP COLUMN departed_at;
        PRAGMA user_version = 25;
      `);
    } finally {
      legacy.close();
    }

    const upgraded = new BrokerDB(dbPath);
    try {
      upgraded.initialize();
      upgraded.registerAgent("leaver", "Leaver", "👋", 1);
      upgraded.unregisterAgent("leaver");
      expect(upgraded.getAgentById("leaver")?.departedAt).toEqual(expect.any(String));
    } finally {
      upgraded.close();
    }
  });

  it("marks pre-existing orphaned assignments as reported when migrating to v27", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    const dbPath = path.join(dir, "broker.db");
    db.registerAgent("live", "Live", "🟢", 1);
    db.recordTaskAssignment("live", 1, null, "a2a:live", null);
    db.recordTaskAssignment("long-gone", 2, null, "a2a:gone", null);
    db.close();

    const legacy = new DatabaseSync(dbPath);
    try {
      legacy.exec(`
        ALTER TABLE task_assignments DROP COLUMN orphan_reported_at;
        PRAGMA user_version = 26;
      `);
    } finally {
      legacy.close();
    }

    const upgraded = new BrokerDB(dbPath);
    try {
      upgraded.initialize();
      const byIssue = new Map(
        upgraded.listTaskAssignments().map((assignment) => [assignment.issueNumber, assignment]),
      );
      expect(byIssue.get(1)?.orphanReportedAt).toBeNull();
      expect(byIssue.get(2)?.orphanReportedAt).toEqual(expect.any(String));
      expect(upgraded.deleteOrphanedTaskAssignments()).toBe(1);
    } finally {
      upgraded.close();
    }
  });

  it("persists document ownership, aliases, and deduplicated subscriptions", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    const dbPath = path.join(dir, "broker.db");
    try {
      db.upsertDocument({
        documentId: "doc:git-file:test",
        kind: "git_file",
        title: "src/app.ts",
        ownerAgent: "owner",
        ownerBinding: "explicit",
        metadata: { path: "src/app.ts" },
      });
      db.bindDocumentAlias("nvim", "repo\\0worktree\\0src/app.ts", "doc:git-file:test");
      db.subscribeDocument("doc:git-file:test", "subscriber");
      db.subscribeDocument("doc:git-file:test", "owner");
      expect(db.getDocumentByAlias("nvim", "repo\\0worktree\\0src/app.ts")).toMatchObject({
        documentId: "doc:git-file:test",
        ownerAgent: "owner",
      });
      expect(db.getDocumentRecipients("doc:git-file:test")).toEqual(["owner", "subscriber"]);
      db.close();

      const restarted = new BrokerDB(dbPath);
      restarted.initialize();
      expect(restarted.getDocument("doc:git-file:test")?.metadata).toEqual({
        path: "src/app.ts",
      });
      expect(restarted.listDocumentSubscribers("doc:git-file:test")).toEqual([
        "owner",
        "subscriber",
      ]);
      restarted.unsubscribeDocument("doc:git-file:test", "owner");
      restarted.setDocumentOwner("doc:git-file:test", "new-owner");
      expect(restarted.getDocumentRecipients("doc:git-file:test")).toEqual([
        "new-owner",
        "subscriber",
      ]);
      restarted.close();
    } finally {
      db.close();
    }
  });

  it("acquires requested and allocated port leases with active uniqueness", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    try {
      const first = db.acquirePortLease({
        purpose: "preview",
        ttlMs: 600_000,
        port: 52000,
        ownerAgentId: "agent-1",
        pid: 123,
        metadata: { repo: "extensions" },
      });
      expect(first).toMatchObject({
        purpose: "preview",
        host: "127.0.0.1",
        port: 52000,
        ownerAgentId: "agent-1",
        pid: 123,
        status: "active",
        metadata: { repo: "extensions" },
      });
      expect(() =>
        db.acquirePortLease({ purpose: "conflict", ttlMs: 600_000, port: 52000 }),
      ).toThrow(/already has an active lease/);

      const second = db.acquirePortLease({
        purpose: "allocated",
        ttlMs: 600_000,
        minPort: 52000,
        maxPort: 52002,
      });
      expect(second.port).toBe(52001);
      expect(db.listPortLeases().map((lease) => lease.port)).toEqual([52000, 52001]);
    } finally {
      db.close();
    }
  });

  it("acquires an explicit requested port outside the default allocation range", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    try {
      const lease = db.acquirePortLease({ purpose: "vite", ttlMs: 600_000, port: 3000 });
      expect(lease).toMatchObject({ host: "127.0.0.1", port: 3000, status: "active" });
      expect(() =>
        db.acquirePortLease({
          purpose: "range-mismatch",
          ttlMs: 600_000,
          port: 3000,
          minPort: 52000,
          maxPort: 52010,
        }),
      ).toThrow(/port must be within minPort and maxPort/);
    } finally {
      db.close();
    }
  });

  it("renews, releases, and reuses port leases", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    try {
      const lease = db.acquirePortLease({
        purpose: "server",
        ttlMs: 1000,
        port: 52010,
        ownerAgentId: "agent-1",
      });
      const renewed = db.renewPortLease({
        leaseId: lease.id,
        ttlMs: 10_000,
        ownerAgentId: "agent-1",
      });
      expect(Date.parse(renewed.expiresAt)).toBeGreaterThan(Date.parse(lease.expiresAt));
      expect(() =>
        db.renewPortLease({ leaseId: lease.id, ttlMs: 10_000, ownerAgentId: "agent-2" }),
      ).toThrow(/No active port lease/);

      const released = db.releasePortLease({ leaseId: lease.id, ownerAgentId: "agent-1" });
      expect(released.status).toBe("released");
      expect(db.listPortLeases()).toEqual([]);

      const replacement = db.acquirePortLease({ purpose: "replacement", ttlMs: 1000, port: 52010 });
      expect(replacement.port).toBe(52010);
    } finally {
      db.close();
    }
  });

  it("expires stale port leases before allocation and through maintenance hooks", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    try {
      const lease = db.acquirePortLease({ purpose: "short", ttlMs: 1, port: 52020, pid: 456 });
      const expired = db.expirePortLeases(new Date(Date.parse(lease.expiresAt) + 1).toISOString());
      expect(expired).toHaveLength(1);
      expect(expired[0]).toMatchObject({ id: lease.id, status: "expired", pid: 456 });
      expect(db.getPortLease(lease.id)?.status).toBe("expired");
      expect(db.listPortLeases({ expiredOnly: true })[0].id).toBe(lease.id);

      const replacement = db.acquirePortLease({ purpose: "reuse", ttlMs: 1000, port: 52020 });
      expect(replacement.id).not.toBe(lease.id);
      expect(replacement.port).toBe(52020);
    } finally {
      db.close();
    }
  });

  it("keeps mail classification derivable from durable inbox records without changing read state", () => {
    const { db, dir } = createDb();
    cleanupDirs.push(dir);
    try {
      db.createThread("a2a:broker:worker", "agent", "", null);
      db.insertMessage(
        "a2a:broker:worker",
        "agent",
        "inbound",
        "broker",
        "Task: implement issue #606. Workflow: ACK/work/ask/report.",
        ["worker"],
        { a2a: true },
      );
      db.insertMessage(
        "a2a:broker:worker",
        "agent",
        "inbound",
        "broker",
        "Tests passed. Blockers: none.",
        ["worker"],
        { a2a: true },
      );
      db.insertMessage(
        "a2a:broker:worker",
        "agent",
        "inbound",
        "broker",
        "RALPH broker-only maintenance: ghost agents detected.",
        ["worker"],
        { kind: "broker_maintenance" },
      );

      const result = db.readInbox("worker", { markRead: false });
      expect(result.markedReadIds).toEqual([]);
      expect(result.unreadCountBefore).toBe(3);
      expect(result.unreadCountAfter).toBe(3);
      expect(result.messages.map((item) => item.entry.readAt)).toEqual([null, null, null]);
      expect(
        result.messages.map(
          (item) =>
            classifyPinetMail({
              source: item.message.source,
              threadId: item.message.threadId,
              sender: item.message.sender,
              body: item.message.body,
              metadata: item.message.metadata,
            }).class,
        ),
      ).toEqual(["steering", "fwup", "maintenance_context"]);
    } finally {
      db.close();
    }
  });
});
