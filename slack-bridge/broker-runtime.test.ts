import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BrokerControlPlaneDashboardSnapshot } from "./broker/control-plane-dashboard.js";
import {
  createBrokerRuntime,
  resolveConfiguredBrokerSkinTheme,
  type BrokerRuntimeDeps,
} from "./broker-runtime.js";
import type { SlackActivityLogger } from "./activity-log.js";
import type { MessageAdapter } from "./broker/types.js";
import * as brokerModule from "./broker/index.js";
import { BrokerClient } from "./broker/client.js";
import { SlackAdapter } from "./broker/adapters/slack.js";

function createDeps(overrides: Partial<BrokerRuntimeDeps> = {}): BrokerRuntimeDeps {
  return {
    getSettings: () => ({}),
    getAllowedUsers: () => null,
    getBrokerStableId: () => "broker-stable-id",
    setBrokerStableId: vi.fn(),
    getActiveSkinTheme: () => null,
    setActiveSkinTheme: vi.fn(),
    setAgentOwnerToken: vi.fn(),
    getAgentMetadata: vi.fn(async () => ({})),
    applyLocalAgentIdentity: vi.fn(),
    buildSkinMetadata: vi.fn((metadata) => metadata ?? {}),
    getMeshRoleFromMetadata: vi.fn(
      () => "broker" as ReturnType<BrokerRuntimeDeps["getMeshRoleFromMetadata"]>,
    ) as BrokerRuntimeDeps["getMeshRoleFromMetadata"],
    handleInboundMessage: vi.fn(),
    pushInboxMessages: vi.fn(),
    updateBadge: vi.fn(),
    maybeDrainInboxIfIdle: vi.fn(() => false),
    deliverSteeringMessage: vi.fn(() => true),
    handleSlackStop: vi.fn(),
    requestRemoteControl: vi.fn(() => ({
      accepted: true,
      shouldStartNow: false,
      status: "queued" as const,
      scheduledCommand: "reload" as const,
      ackDisposition: "immediate" as const,
      currentCommand: null,
      queuedCommand: null,
    })),
    deferControlAck: vi.fn(),
    runRemoteControl: vi.fn(),
    formatError: (error: unknown) => String(error),
    deliveryState: {
      pendingInboxIds: new Set<number>(),
    },
    onMaintenanceResult: vi.fn(),
    onMaintenanceError: vi.fn(),
    onScheduledWakeupError: vi.fn(),
    onAgentStatusChange: vi.fn(),
    onAdminShutdownRequested: vi.fn(async () => {}),
    createActivityLogger: vi.fn(
      () =>
        ({
          clearPending: vi.fn(),
          getRecentEntries: vi.fn(() => []),
          log: vi.fn(),
        }) as unknown as SlackActivityLogger,
    ),
    formatTrackedAgent: vi.fn((agentId: string) => agentId),
    summarizeTrackedAssignmentStatus: vi.fn(() => ({
      summary: "assigned",
      tone: "info" as const,
    })),
    sendMaintenanceMessage: vi.fn(),
    trySendFollowUp: vi.fn(),
    refreshHomeTabs: vi.fn(async () => undefined),
    buildControlPlaneDashboardSnapshot: vi.fn(
      (input) => input as unknown as BrokerControlPlaneDashboardSnapshot,
    ),
    buildCurrentDashboardSnapshot: vi.fn(async () => null),
    createAdapterBindings: [],
    ...overrides,
  };
}

describe("broker-runtime", () => {
  it("resolves broker skin strictly from config with default fallback", () => {
    expect(resolveConfiguredBrokerSkinTheme({ skinTheme: "foundation" })).toBe("foundation");
    expect(resolveConfiguredBrokerSkinTheme({ skinTheme: "classic" })).toBe("default");
    expect(resolveConfiguredBrokerSkinTheme({})).toBe("default");
  });

  it("tears down a broker whose adapter connection is aborted", async () => {
    let rejectConnect!: (error: Error) => void;
    const adapter = {
      name: "hanging-adapter",
      connect: vi.fn(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectConnect = reject;
          }),
      ),
      disconnect: vi.fn(async () => undefined),
      onInbound: vi.fn(),
      send: vi.fn(async () => undefined),
    } satisfies MessageAdapter;
    const adapters: MessageAdapter[] = [];
    const db = {
      setAllowedUsers: vi.fn(),
      getSetting: vi.fn(() => null),
      getAllAgents: vi.fn(() => []),
      setSetting: vi.fn(),
      registerAgent: vi.fn(() => ({
        id: "broker-self",
        name: "Cobalt Olive Crane",
        emoji: "🪶",
      })),
      unregisterAgent: vi.fn(),
      releaseThreadClaims: vi.fn(() => 0),
      recoverPendingTargetedBacklog: vi.fn(() => 0),
      getPendingInboxCount: vi.fn(() => 0),
      getInbox: vi.fn(() => []),
    };
    const stop = vi.fn(async () => undefined);
    const startBroker = vi.spyOn(brokerModule, "startBroker").mockResolvedValue({
      db,
      server: {
        setAgentRegistrationResolver: vi.fn(),
        onAgentMessage: vi.fn(),
        onAgentStatusChange: vi.fn(),
        setAdminShutdownHandler: vi.fn(),
      },
      lock: { isLeader: () => true, release: vi.fn() },
      adapters,
      addAdapter: (nextAdapter: MessageAdapter) => {
        adapters.push(nextAdapter);
      },
      removeAdapters: vi.fn(async () => undefined),
      stop,
    } as never);
    const runtime = createBrokerRuntime(
      createDeps({
        createAdapterBindings: [() => ({ adapter })],
      }),
    );
    const ctx = {
      sessionManager: {
        getLeafId: () => "broker-startup-leaf",
      },
      ui: { notify: vi.fn() },
    } as never as ExtensionContext;
    const controller = new AbortController();

    try {
      const connecting = runtime.connect(ctx, controller.signal);
      await vi.waitFor(() => {
        expect(adapter.connect).toHaveBeenCalledOnce();
      });
      controller.abort();
      await vi.waitFor(() => {
        expect(adapter.disconnect).toHaveBeenCalledOnce();
      });
      rejectConnect(new Error("adapter startup failed"));

      await expect(connecting).rejects.toThrow("adapter startup failed");
      expect(db.unregisterAgent).toHaveBeenCalledWith("broker-self");
      expect(stop).toHaveBeenCalledOnce();
      expect(runtime.isConnected()).toBe(false);
    } finally {
      startBroker.mockRestore();
    }
  });

  it("ignores control commands from worker-key agents but obeys trusted followers", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pinet-broker-control-"));
    const socketPath = path.join(root, "broker.sock");
    const meshSecret = "test-mesh-secret";
    const realStartBroker = brokerModule.startBroker;
    const startBroker = vi.spyOn(brokerModule, "startBroker").mockImplementation(() =>
      realStartBroker({
        dbPath: path.join(root, "broker.db"),
        socketPath,
        lockPath: path.join(root, "broker.lock"),
        meshSecret,
      }),
    );
    const deps = createDeps();
    const runtime = createBrokerRuntime(deps);
    const notify = vi.fn();
    const ctx = {
      sessionManager: { getLeafId: () => "broker-self" },
      ui: { notify },
    } as never as ExtensionContext;
    const clients: BrokerClient[] = [];
    const connect = async (options: { meshSecret: string } | { workerKey: string }) => {
      const client = new BrokerClient({ path: socketPath, ...options });
      clients.push(client);
      await client.connect();
      return client;
    };

    try {
      await runtime.connect(ctx);
      const admin = await connect({ meshSecret });
      const { key } = await admin.issueWorkerKey({ hostId: "studio", workerId: "w1" });
      const worker = await connect({ workerKey: key });
      await worker.register("", "", {}, "studio:worker:w1");
      await worker.sendAgentMessage("broker-self", "/exit");
      await worker.sendAgentMessage("broker-self", "status update", {
        kind: "pinet_control",
        command: "reload",
      });
      expect(deps.requestRemoteControl).not.toHaveBeenCalled();
      expect(notify).toHaveBeenCalledWith("Ignored exit from a worker-key agent.", "warning");

      const trusted = await connect({ meshSecret });
      await trusted.register("", "", {}, "local:session:/tmp/trusted.jsonl");
      await trusted.sendAgentMessage("broker-self", "/exit");
      expect(deps.requestRemoteControl).toHaveBeenCalledWith("exit", ctx);
    } finally {
      for (const client of clients) client.close();
      await runtime.disconnect();
      startBroker.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("ends a Slack session left working when its worker goes away mid-run (#1102)", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pinet-broker-orphan-"));
    const socketPath = path.join(root, "broker.sock");
    const meshSecret = "test-mesh-secret";
    const realStartBroker = brokerModule.startBroker;
    let brokerDb: Awaited<ReturnType<typeof brokerModule.startBroker>>["db"] | null = null;
    const startBroker = vi.spyOn(brokerModule, "startBroker").mockImplementation(async () => {
      const broker = await realStartBroker({
        dbPath: path.join(root, "broker.db"),
        socketPath,
        lockPath: path.join(root, "broker.lock"),
        meshSecret,
      });
      brokerDb = broker.db;
      return broker;
    });
    const slack = new SlackAdapter({ botToken: "xoxb-test", appToken: "xapp-test" });
    slack.connect = vi.fn(async () => undefined);
    slack.disconnect = vi.fn(async () => undefined);
    const endAgentSessions = vi.spyOn(slack, "endAgentSessions").mockResolvedValue();
    const runtime = createBrokerRuntime(
      createDeps({ createAdapterBindings: [() => ({ adapter: slack })] }),
    );
    const ctx = {
      sessionManager: { getLeafId: () => "broker-self" },
      ui: { notify: vi.fn() },
    } as never as ExtensionContext;
    const clients: BrokerClient[] = [];

    try {
      await runtime.connect(ctx);
      const worker = new BrokerClient({ path: socketPath, meshSecret });
      const other = new BrokerClient({ path: socketPath, meshSecret });
      clients.push(worker, other);
      await worker.connect();
      await other.connect();
      const { agentId } = await worker.register("Goose", "🪿", {}, "local:session:/tmp/goose");
      await other.register("Other", "🦊", {}, "local:session:/tmp/other");
      await worker.claimThread("100.1", "D1", "slack");

      // The worker's process dies mid-run and its resumable window lapses.
      worker.close();
      await vi.waitFor(() => expect(brokerDb!.getAgentById(agentId)?.disconnectedAt).toBeTruthy());
      brokerDb!.disconnectAgent(agentId, 0);
      await other.updateStatus("idle"); // runs broker maintenance now

      await vi.waitFor(() =>
        expect(endAgentSessions).toHaveBeenCalledWith([{ channel: "D1", threadTs: "100.1" }]),
      );
    } finally {
      for (const client of clients) client.close();
      await runtime.disconnect();
      startBroker.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("ends a Slack session left working when its worker crashes and restarts at once (#1102)", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pinet-broker-restart-"));
    const socketPath = path.join(root, "broker.sock");
    const meshSecret = "test-mesh-secret";
    const realStartBroker = brokerModule.startBroker;
    const startBroker = vi.spyOn(brokerModule, "startBroker").mockImplementation(() =>
      realStartBroker({
        dbPath: path.join(root, "broker.db"),
        socketPath,
        lockPath: path.join(root, "broker.lock"),
        meshSecret,
      }),
    );
    const slack = new SlackAdapter({ botToken: "xoxb-test", appToken: "xapp-test" });
    slack.connect = vi.fn(async () => undefined);
    slack.disconnect = vi.fn(async () => undefined);
    const endAgentSessions = vi.spyOn(slack, "endAgentSessions").mockResolvedValue();
    const runtime = createBrokerRuntime(
      createDeps({ createAdapterBindings: [() => ({ adapter: slack })] }),
    );
    const ctx = {
      sessionManager: { getLeafId: () => "broker-self" },
      ui: { notify: vi.fn() },
    } as never as ExtensionContext;
    const clients: BrokerClient[] = [];
    const realPid = process.pid;
    const registerAs = async (pid: number) => {
      Object.defineProperty(process, "pid", { value: pid, configurable: true });
      const client = new BrokerClient({ path: socketPath, meshSecret });
      clients.push(client);
      await client.connect();
      return client.register("Goose", "🪿", {}, "local:session:/tmp/goose");
    };

    try {
      await runtime.connect(ctx);
      const first = await registerAs(4101);
      await clients[0]!.claimThread("100.1", "D1", "slack");
      clients[0]!.close(); // crash mid-run

      // A transient reconnect from the same process keeps its run's sessions.
      await vi.waitFor(async () => expect((await registerAs(4101)).agentId).toBe(first.agentId));
      expect(endAgentSessions).not.toHaveBeenCalled();
      clients[1]!.close();

      // The same identity from a new process: the old run is gone.
      await vi.waitFor(async () => expect((await registerAs(4202)).agentId).toBe(first.agentId));
      await vi.waitFor(() =>
        expect(endAgentSessions).toHaveBeenCalledWith([{ channel: "D1", threadTs: "100.1" }]),
      );
    } finally {
      Object.defineProperty(process, "pid", { value: realPid, configurable: true });
      for (const client of clients) client.close();
      await runtime.disconnect();
      startBroker.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("acts on a Slack Stop for the broker's own thread and never queues it (#1102)", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pinet-broker-stop-"));
    const realStartBroker = brokerModule.startBroker;
    let brokerDb: Awaited<ReturnType<typeof brokerModule.startBroker>>["db"] | null = null;
    const startBroker = vi.spyOn(brokerModule, "startBroker").mockImplementation(async () => {
      const broker = await realStartBroker({
        dbPath: path.join(root, "broker.db"),
        socketPath: path.join(root, "broker.sock"),
        lockPath: path.join(root, "broker.lock"),
        meshSecret: "test-mesh-secret",
      });
      brokerDb = broker.db;
      return broker;
    });
    const deps = createDeps();
    const runtime = createBrokerRuntime(deps);
    const ctx = {
      sessionManager: { getLeafId: () => "broker-self" },
      ui: { notify: vi.fn() },
    } as never as ExtensionContext;
    const message = (text: string, metadata: Record<string, string | boolean>, ts: string) => ({
      source: "slack",
      threadId: "100.1",
      channel: "D1",
      userId: "U1",
      text,
      timestamp: ts,
      metadata: { channel: "D1", ...metadata },
    });

    try {
      await runtime.connect(ctx);
      const db = brokerDb!;
      db.queueMessage("broker-self", message("earlier request", {}, "100.11"));
      db.queueMessage(
        "broker-self",
        message(
          "pinet:control",
          {
            type: "pinet:control",
            action: "interrupt",
            kind: "pinet_control",
            command: "interrupt",
            slackAgentSessionStopped: true,
          },
          "100.12",
        ),
      );
      await runtime.disconnect(); // restart: the broker syncs its inbox from the DB
      await runtime.connect(ctx);

      expect(deps.handleSlackStop).toHaveBeenCalledWith({ threadTs: "100.1", channel: "D1" }, ctx);
      expect(deps.requestRemoteControl).not.toHaveBeenCalled();
      expect(deps.pushInboxMessages).not.toHaveBeenCalled();
      expect(brokerDb!.getPendingInboxCount("broker-self")).toBe(0);
    } finally {
      await runtime.disconnect();
      startBroker.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("clears transient Home tab observability state on disconnect", async () => {
    const runtime = createBrokerRuntime(createDeps());

    runtime.setLastHomeTabSnapshot({
      roster: [],
    } as unknown as BrokerControlPlaneDashboardSnapshot);
    runtime.setLastHomeTabRefreshAt("2026-04-14T18:01:00.000Z");
    runtime.setLastHomeTabError("home tab failed once");

    await runtime.disconnect();

    expect(runtime.getHomeTabViewerIds()).toEqual([]);
    expect(runtime.getLastHomeTabSnapshot()).toBeNull();
    expect(runtime.getLastHomeTabRefreshAt()).toBeNull();
    expect(runtime.getLastHomeTabError()).toBeNull();
  });
});
